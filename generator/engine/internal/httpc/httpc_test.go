package httpc

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fakeResolver отвечает заранее заданными адресами и считает обращения.
type fakeResolver struct {
	answers map[string][]netip.Addr
	calls   atomic.Int64
}

func (r *fakeResolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	r.calls.Add(1)
	if a, ok := r.answers[host]; ok {
		return a, nil
	}
	return nil, &net.DNSError{Err: "not found", Name: host, IsNotFound: true}
}

func allowAll(netip.Addr) error { return nil }

func TestDefaultPolicy(t *testing.T) {
	forbidden := []string{"10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "192.168.1.1",
		"100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fc00::1", "fe80::1",
		"ff02::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1",
		"192.0.0.8", "198.18.0.1", "198.19.255.255", "100::1", "2001:db8::1",
		"64:ff9b::7f00:1", "64:ff9b::a00:1", "64:ff9b:1::808:808", "2002:7f00:1::1", "2002:a00:1::",
		"2001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "::7f00:1", "::a00:1"}
	for _, s := range forbidden {
		if DefaultPolicy(netip.MustParseAddr(s)) == nil {
			t.Errorf("%s должен быть запрещён", s)
		}
	}
	allowed := []string{"93.184.216.34", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "::ffff:8.8.8.8",
		"64:ff9b::808:808", "2002:808:808::1", "198.20.0.1", "2001:4860::8888"}
	for _, s := range allowed {
		if err := DefaultPolicy(netip.MustParseAddr(s)); err != nil {
			t.Errorf("%s должен быть разрешён: %v", s, err)
		}
	}
}

// Имя, разрешившееся в 10.0.0.1 (или с 10.0.0.1 среди адресов), не соединяется.
func TestPrivateAddressFromDNSNotDialed(t *testing.T) {
	res := &fakeResolver{answers: map[string][]netip.Addr{
		"evil.example":  {netip.MustParseAddr("10.0.0.1")},
		"mixed.example": {netip.MustParseAddr("93.184.216.34"), netip.MustParseAddr("10.0.0.1")},
	}}
	var dialed atomic.Int64
	p := NewPool(Options{Resolver: res, Policy: func(ip netip.Addr) error {
		dialed.Add(1) // считает проверки; соединение до проверки не открывается
		return DefaultPolicy(ip)
	}})
	for _, host := range []string{"evil.example", "mixed.example"} {
		l := p.Acquire()
		req, _ := http.NewRequest(http.MethodGet, "http://"+host+"/", nil)
		_, err := l.Do(req, 1024)
		l.Release()
		var fe *ForbiddenAddressError
		if !errors.As(err, &fe) || fe.IP != netip.MustParseAddr("10.0.0.1") {
			t.Fatalf("%s: ждали отказ по 10.0.0.1, получили %v", host, err)
		}
	}
	// Проверка только DNS-ответа или только Control: 1 обращение к правилу — значит, до Control не дошло.
	if n := dialed.Load(); n != 3 {
		t.Fatalf("правило вызвано %d раз, ждали 3 (по разу на адрес ответа, без connect)", n)
	}
	// Прямой вызов: даже без транспорта DialContext не возвращает соединения.
	if c, err := p.dialer.DialContext(context.Background(), "tcp", "evil.example:80"); err == nil {
		c.Close()
		t.Fatal("соединение с 10.0.0.1 открылось")
	}
}

func TestDNSCache(t *testing.T) {
	res := &fakeResolver{answers: map[string][]netip.Addr{"a.example": {netip.MustParseAddr("93.184.216.34")}}}
	d := newDialer(res, allowAll, 30*time.Second, time.Second, time.Second, nil)
	now := time.Unix(0, 0)
	d.now = func() time.Time { return now }
	for i := 0; i < 3; i++ {
		if _, err := d.lookup(context.Background(), "a.example"); err != nil {
			t.Fatal(err)
		}
	}
	if res.calls.Load() != 1 {
		t.Fatalf("кеш DNS: %d обращений вместо 1", res.calls.Load())
	}
	now = now.Add(31 * time.Second)
	d.lookup(context.Background(), "a.example")
	if res.calls.Load() != 2 {
		t.Fatalf("после TTL ждали новое обращение, было %d", res.calls.Load())
	}
}

func TestReadBodyLimit(t *testing.T) {
	b, trunc, err := ReadBody(strings.NewReader("0123456789"), 4)
	if err != nil || !trunc || string(b) != "0123" {
		t.Fatalf("got %q %v %v", b, trunc, err)
	}
	b, trunc, _ = ReadBody(strings.NewReader("0123"), 4)
	if trunc || string(b) != "0123" {
		t.Fatalf("got %q %v", b, trunc)
	}
}

// connCounter считает новые и закрытые соединения сервера.
type connCounter struct{ opened, closed atomic.Int64 }

func (c *connCounter) hook(_ net.Conn, s http.ConnState) {
	switch s {
	case http.StateNew:
		c.opened.Add(1)
	case http.StateClosed, http.StateHijacked:
		c.closed.Add(1)
	}
}

// gate держит первые n запросов, пока все n не окажутся в полёте одновременно.
type gate struct {
	n       int64
	arrived atomic.Int64
	open    chan struct{}
	once    sync.Once
}

func newGate(n int64) *gate { return &gate{n: n, open: make(chan struct{})} }

func (g *gate) wait() {
	if g.arrived.Add(1) == g.n {
		g.once.Do(func() { close(g.open) })
	}
	select {
	case <-g.open:
	case <-time.After(5 * time.Second):
	}
}

func startServer(t *testing.T, h2 bool, g *gate) (*httptest.Server, *connCounter, Options) {
	t.Helper()
	cc := &connCounter{}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if g != nil {
			g.wait()
		}
		w.Header().Set("x-proto", r.Proto)
		w.Write([]byte("ok"))
	}))
	srv.Config.ConnState = cc.hook
	opts := Options{Policy: allowAll, Resolver: &fakeResolver{}}
	if h2 {
		srv.EnableHTTP2 = true
		srv.StartTLS()
		opts.TLSConfig = srv.Client().Transport.(*http.Transport).TLSClientConfig
	} else {
		srv.Start()
	}
	t.Cleanup(srv.Close)
	return srv, cc, opts
}

// runIterations гоняет iterations итераций в workers параллельных потоках, по запросу на итерацию.
func runIterations(t *testing.T, p *Pool, url string, workers, iterations int, wantProto int) {
	t.Helper()
	var next atomic.Int64
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for next.Add(1) <= int64(iterations) {
				l := p.Acquire()
				req, _ := http.NewRequest(http.MethodGet, url, nil)
				res, err := l.Do(req, 1024)
				l.Release()
				if err != nil {
					errs <- err
					return
				}
				if res.Response.ProtoMajor != wantProto || string(res.Body) != "ok" {
					errs <- errors.New("ответ " + res.Response.Proto + " " + string(res.Body))
					return
				}
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
}

func testShared(t *testing.T, h2 bool, proto int) {
	const workers = 8
	srv, cc, opts := startServer(t, h2, newGate(workers))
	p := NewPool(opts)
	defer p.Close()
	runIterations(t, p, srv.URL, workers, 200, proto)
	if got := cc.opened.Load(); got != workers {
		t.Fatalf("shared: %d новых соединений, ждали %d (итерации в полёте)", got, workers)
	}
}

func TestSharedHTTP1ConnectionsMatchInFlight(t *testing.T) { testShared(t, false, 1) }
func TestSharedHTTP2ConnectionsMatchInFlight(t *testing.T) { testShared(t, true, 2) }

func TestPerIterationNewConnectionEachAndNoneLeft(t *testing.T) {
	for _, h2 := range []bool{false, true} {
		srv, cc, opts := startServer(t, h2, nil)
		opts.Connections = PerIteration
		p := NewPool(opts)
		proto := 1
		if h2 {
			proto = 2
		}
		runIterations(t, p, srv.URL, 10, 100, proto)
		if got := cc.opened.Load(); got != 100 {
			t.Fatalf("h2=%v per-iteration: %d новых соединений, ждали 100", h2, got)
		}
		deadline := time.Now().Add(5 * time.Second)
		for cc.closed.Load() < 100 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if got := cc.closed.Load(); got != 100 {
			t.Fatalf("h2=%v per-iteration: после итераций живы %d соединений", h2, 100-got)
		}
	}
}

func TestTimingNewAndReused(t *testing.T) {
	srv, _, opts := startServer(t, true, nil)
	p := NewPool(opts)
	defer p.Close()
	l := p.Acquire()
	defer l.Release()
	for i, wantReused := range []bool{false, true} {
		req, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
		res, err := l.Do(req, 1024)
		if err != nil {
			t.Fatal(err)
		}
		tm := res.Timing
		if tm.Reused != wantReused {
			t.Fatalf("запрос %d: Reused=%v", i, tm.Reused)
		}
		if !wantReused && (tm.Connect <= 0 || tm.TLS <= 0) {
			t.Fatalf("новое соединение без connect/TLS: %+v", tm)
		}
		if tm.TTFB <= 0 || tm.Total < tm.TTFB {
			t.Fatalf("разбивка: %+v", tm)
		}
	}
}

// Первый байт, замеченный раньше WroteRequest (колбэки из разных горутин), не обнуляет TTFB.
func TestTTFBFirstByteBeforeWroteRequest(t *testing.T) {
	start := time.Now()
	r := &recorder{headers: start.Add(time.Millisecond), first: start.Add(3 * time.Millisecond), wrote: start.Add(4 * time.Millisecond)}
	if got := r.ttfb(start); got != 2*time.Millisecond {
		t.Fatalf("ttfb от заголовков: %v", got)
	}
	r = &recorder{first: start.Add(3 * time.Millisecond), wrote: start.Add(4 * time.Millisecond)}
	if got := r.ttfb(start); got != 3*time.Millisecond {
		t.Fatalf("ttfb от начала: %v", got)
	}
	r = &recorder{headers: start.Add(time.Millisecond), wrote: start.Add(2 * time.Millisecond), first: start.Add(5 * time.Millisecond)}
	if got := r.ttfb(start); got != 3*time.Millisecond {
		t.Fatalf("ttfb от WroteRequest: %v", got)
	}
}

// Control сам по себе не пускает к 127.0.0.1, даже в обход проверки ответа DNS.
func TestControlRefusesLoopback(t *testing.T) {
	srv, cc, _ := startServer(t, false, nil)
	d := newDialer(&fakeResolver{}, DefaultPolicy, time.Second, time.Second, time.Second, nil)
	c, err := d.net.DialContext(context.Background(), "tcp", srv.Listener.Addr().String())
	if err == nil {
		c.Close()
		t.Fatal("net.Dialer с Control соединился с 127.0.0.1")
	}
	var fe *ForbiddenAddressError
	if !errors.As(err, &fe) {
		t.Fatalf("ждали ForbiddenAddressError, получили %v", err)
	}
	time.Sleep(20 * time.Millisecond)
	if cc.opened.Load() != 0 {
		t.Fatal("сервер увидел соединение")
	}
}

func TestDNSSingleflightAndExpiry(t *testing.T) {
	release := make(chan struct{})
	res := &blockingResolver{release: release}
	d := newDialer(res, allowAll, time.Second, time.Second, time.Second, nil)
	now := time.Unix(0, 0)
	var nowMu sync.Mutex
	d.now = func() time.Time { nowMu.Lock(); defer nowMu.Unlock(); return now }
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := d.lookup(context.Background(), "a.example"); err != nil {
				t.Error(err)
			}
		}()
	}
	time.Sleep(50 * time.Millisecond)
	close(release)
	wg.Wait()
	if n := res.calls.Load(); n != 1 {
		t.Fatalf("20 одновременных lookup: %d запросов DNS вместо 1", n)
	}
	nowMu.Lock()
	now = now.Add(2 * time.Second)
	nowMu.Unlock()
	d.lookup(context.Background(), "b.example")
	d.mu.Lock()
	_, stale := d.cache["a.example"]
	d.mu.Unlock()
	if stale {
		t.Fatal("истёкшая запись a.example осталась в кеше")
	}
}

type blockingResolver struct {
	release chan struct{}
	calls   atomic.Int64
}

func (r *blockingResolver) LookupNetIP(context.Context, string, string) ([]netip.Addr, error) {
	r.calls.Add(1)
	<-r.release
	return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
}

// Разбивку открытия получает тот запрос, которому досталось соединение, и только он.
func TestDialTimingAttributedToConnOwner(t *testing.T) {
	d := newDialer(&fakeResolver{}, allowAll, time.Second, time.Second, time.Second, nil)
	a, b := &net.TCPConn{}, &net.TCPConn{}
	d.timings.Store(net.Conn(a), dialTiming{dns: 1, connect: 2, tls: 3})
	if _, ok := d.takeTiming(b); ok {
		t.Fatal("чужое соединение получило разбивку")
	}
	if dt, ok := d.takeTiming(a); !ok || dt.connect != 2 || dt.tls != 3 {
		t.Fatalf("got %+v %v", dt, ok)
	}
	if _, ok := d.takeTiming(a); ok {
		t.Fatal("разбивка отдана дважды")
	}
}

// countingConn считает закрытия соединений на стороне клиента.
type countingConn struct {
	net.Conn
	closed *atomic.Int64
	once   sync.Once
}

func (c *countingConn) Close() error {
	c.once.Do(func() { c.closed.Add(1) })
	return c.Conn.Close()
}

func TestPerIterationClosesClientSide(t *testing.T) {
	srv, _, opts := startServer(t, true, nil)
	opts.Connections = PerIteration
	p := NewPool(opts)
	var opened, closed atomic.Int64
	p.dialer.wrapConn = func(c net.Conn) net.Conn {
		opened.Add(1)
		return &countingConn{Conn: c, closed: &closed}
	}
	runIterations(t, p, srv.URL, 10, 100, 2)
	deadline := time.Now().Add(5 * time.Second)
	for closed.Load() < opened.Load() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if opened.Load() != 100 || closed.Load() != 100 {
		t.Fatalf("клиент: открыто %d, закрыто %d, ждали 100/100", opened.Load(), closed.Load())
	}
}

func waitClosed(t *testing.T, cc *connCounter, want int64) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for cc.closed.Load() < want && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := cc.closed.Load(); got != want {
		t.Fatalf("закрыто %d соединений, ждали %d", got, want)
	}
}

func TestCloseAndLateRelease(t *testing.T) {
	srv, cc, opts := startServer(t, false, nil)
	p := NewPool(opts)
	held := p.Acquire()
	req, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
	if _, err := held.Do(req, 1024); err != nil {
		t.Fatal(err)
	}
	runIterations(t, p, srv.URL, 1, 3, 1)
	p.Close()
	waitClosed(t, cc, 1) // свободный транспорт пула
	held.Release()       // взятый до Close — закрывается на Release
	held.Release()       // повторный Release ничего не ломает
	waitClosed(t, cc, 2)
	p.mu.Lock()
	n := len(p.idle)
	p.mu.Unlock()
	if n != 0 {
		t.Fatalf("после Close в пуле %d транспортов", n)
	}
}

func TestDoubleReleaseDoesNotRepool(t *testing.T) {
	p := NewPool(Options{Policy: allowAll})
	l := p.Acquire()
	l.Release()
	l.Release()
	if len(p.idle) != 1 {
		t.Fatalf("в пуле %d транспортов после двойного Release", len(p.idle))
	}
}

func TestIdleTransportExpires(t *testing.T) {
	srv, cc, opts := startServer(t, false, nil)
	p := NewPool(opts)
	defer p.Close()
	now := time.Unix(0, 0)
	p.now = func() time.Time { return now }
	runIterations(t, p, srv.URL, 1, 1, 1)
	now = now.Add(31 * time.Second)
	l := p.Acquire() // старый транспорт простоял > 30 s: закрыт, этот новый
	defer l.Release()
	waitClosed(t, cc, 1)
	req, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
	res, err := l.Do(req, 1024)
	if err != nil || res.Timing.Reused {
		t.Fatalf("после простоя ждали новое соединение: %v %+v", err, res)
	}
}

// Редиректам не следует ни один путь запроса, и поток SSE тоже: 302 отдаётся как есть, хост из Location
// не получает ни запроса, ни заголовков шага.
func TestRedirectIsNotFollowed(t *testing.T) {
	var stolen atomic.Int64
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { stolen.Add(1) }))
	defer other.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL+"/stolen", http.StatusFound)
	}))
	defer srv.Close()
	pool := NewPool(Options{Policy: allowLoopback})
	defer pool.Close()
	lease := pool.Acquire()
	defer lease.Release()
	stream := func(mode string) func(*http.Request) (*http.Response, error) {
		return func(req *http.Request) (*http.Response, error) { return lease.StreamWithMode(req, mode) }
	}
	for name, do := range map[string]func(*http.Request) (*http.Response, error){
		"request": lease.Client.Do, "stream command": lease.DoNoClientTimeout,
		"stream auto": stream(""), "stream http1": stream("http1"), "stream h2-multiplex": stream("h2-multiplex"),
	} {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/sse", nil)
		req.Header.Set("Authorization", "Bearer secret")
		resp, err := do(req)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusFound || stolen.Load() != 0 {
			t.Fatalf("%s: status %d, the redirect target got %d requests", name, resp.StatusCode, stolen.Load())
		}
	}
}

// closeCounter — транспорт, который считает CloseIdleConnections.
type closeCounter struct {
	http.RoundTripper
	closed int
}

func (c *closeCounter) CloseIdleConnections() { c.closed++ }

func TestAcquireDropsOnlyStaleTransports(t *testing.T) {
	var made []*closeCounter
	p := NewPool(Options{IdleTimeout: 30 * time.Second, NewRoundTripper: func() http.RoundTripper {
		made = append(made, &closeCounter{})
		return made[len(made)-1]
	}})
	now := time.Unix(0, 0)
	p.now = func() time.Time { return now }
	leases := []*Lease{p.Acquire(), p.Acquire(), p.Acquire(), p.Acquire()}
	// Транспорты 0 и 1 вернулись в 0 с, 2 — в 20 с, 3 — в 25 с; берём в 40 с.
	leases[0].Release()
	leases[1].Release()
	now = now.Add(20 * time.Second)
	leases[2].Release()
	now = now.Add(5 * time.Second)
	leases[3].Release()
	now = now.Add(15 * time.Second)
	if got := p.Acquire().t; got != http.RoundTripper(made[3]) {
		t.Fatal("взят не последний возвращённый транспорт")
	}
	for i, want := range []int{1, 1, 0, 0} {
		if made[i].closed != want {
			t.Fatalf("транспорт %d закрыт %d раз, ждали %d", i, made[i].closed, want)
		}
	}
	if got := p.Acquire().t; got != http.RoundTripper(made[2]) {
		t.Fatal("свежий транспорт потерян вместе с протухшими")
	}
	p.Acquire()
	if len(made) != 5 {
		t.Fatalf("пул пуст: ждали новый транспорт, создано %d", len(made))
	}
}
