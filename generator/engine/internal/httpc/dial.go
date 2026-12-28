package httpc

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/netip"
	"sync"
	"syscall"
	"time"
)

// Resolver — источник ответов DNS. В продакшене net.DefaultResolver; тесты подставляют свой.
type Resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// dnsEntry — ответ DNS в кеше.
type dnsEntry struct {
	addrs   []netip.Addr
	expires time.Time
}

// dnsCall — запрос DNS в полёте: остальные итерации ждут его, а не спрашивают имя заново.
type dnsCall struct {
	done  chan struct{}
	addrs []netip.Addr
	err   error
}

// dialTiming — сколько стоило открыть соединение. Лежит у Dialer до первого GotConn на этом
// соединении: разбивку получает запрос, которому соединение досталось, а не тот, кто его заказал
// (у HTTP/1.1 транспорт отдаёт свежее соединение первому свободному запросу).
type dialTiming struct{ dns, connect, tls time.Duration }

// Dialer — общий для всех транспортов сценария: кеш DNS, проверка каждого IP из ответа и проверка
// IP ещё раз в net.Dialer.Control прямо перед connect.
type Dialer struct {
	resolver       Resolver
	policy         AddressPolicy
	ttl            time.Duration
	connectTimeout time.Duration
	tlsTimeout     time.Duration
	tlsConfig      *tls.Config
	now            func() time.Time
	net            net.Dialer
	// wrapConn — только для тестов: обёртка сырого соединения до TLS.
	wrapConn func(net.Conn) net.Conn

	mu       sync.Mutex
	cache    map[string]dnsEntry
	inflight map[string]*dnsCall

	// timings: соединение (*tls.Conn или сырое) → dialTiming до первого GotConn. Соединение,
	// закрытое до первого запроса, оставляет запись; таких единицы, утечка ничтожна.
	timings sync.Map
}

// newDialer собирает Dialer. ttl зажимается в [1 s, 60 s] (design.md, «DNS»).
func newDialer(resolver Resolver, policy AddressPolicy, ttl, connectTimeout, tlsTimeout time.Duration, tlsConfig *tls.Config) *Dialer {
	if ttl < time.Second {
		ttl = time.Second
	}
	if ttl > 60*time.Second {
		ttl = 60 * time.Second
	}
	d := &Dialer{
		resolver: resolver, policy: policy, ttl: ttl, connectTimeout: connectTimeout, tlsTimeout: tlsTimeout,
		tlsConfig: tlsConfig, now: time.Now, cache: map[string]dnsEntry{}, inflight: map[string]*dnsCall{},
	}
	d.net = net.Dialer{KeepAlive: 30 * time.Second, Control: d.control}
	return d
}

// control — последний рубеж: адрес сокета проверяется перед connect, что бы ни вернул DNS.
func (d *Dialer) control(_, address string, _ syscall.RawConn) error {
	ap, err := netip.ParseAddrPort(address)
	if err != nil {
		return err
	}
	return d.policy(ap.Addr())
}

// lookup отдаёт адреса имени из кеша или из резолвера, один запрос DNS на имя за раз. Пустой ответ —
// ошибка. Истёкшие записи удаляются при каждой записи в кеш.
func (d *Dialer) lookup(ctx context.Context, host string) ([]netip.Addr, error) {
	if ip, err := netip.ParseAddr(host); err == nil {
		return []netip.Addr{ip}, nil
	}
	d.mu.Lock()
	if e, ok := d.cache[host]; ok && d.now().Before(e.expires) {
		d.mu.Unlock()
		return e.addrs, nil
	}
	if c, ok := d.inflight[host]; ok {
		d.mu.Unlock()
		select {
		case <-c.done:
			return c.addrs, c.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	c := &dnsCall{done: make(chan struct{})}
	d.inflight[host] = c
	d.mu.Unlock()

	// Запрос DNS не зависит от отмены одной итерации: его ответа ждут и другие.
	lctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), d.connectTimeout)
	c.addrs, c.err = d.resolver.LookupNetIP(lctx, "ip", host)
	cancel()
	if c.err == nil && len(c.addrs) == 0 {
		c.err = &net.DNSError{Err: "no addresses", Name: host, IsNotFound: true}
	}

	d.mu.Lock()
	delete(d.inflight, host)
	now := d.now()
	for h, e := range d.cache {
		if !now.Before(e.expires) {
			delete(d.cache, h)
		}
	}
	if c.err == nil {
		d.cache[host] = dnsEntry{addrs: c.addrs, expires: now.Add(d.ttl)}
	}
	d.mu.Unlock()
	close(c.done)
	return c.addrs, c.err
}

// dial открывает сырое соединение. Запрещённый IP в любом месте ответа DNS отказывает всему имени:
// имя, которое хоть одним адресом смотрит во внутреннюю сеть, не нагружается вовсе. На каждый адрес
// — своя доля таймаута connect (не меньше 1 s), чтобы мёртвый первый адрес не съел всё время.
func (d *Dialer) dial(ctx context.Context, network, address string) (net.Conn, dialTiming, error) {
	var dt dialTiming
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, dt, err
	}
	start := time.Now()
	addrs, err := d.lookup(ctx, host)
	dt.dns = time.Since(start)
	if err != nil {
		return nil, dt, err
	}
	for _, ip := range addrs {
		if err := d.policy(ip); err != nil {
			return nil, dt, err
		}
	}
	perAddr := d.connectTimeout / time.Duration(len(addrs))
	if perAddr < time.Second {
		perAddr = time.Second
	}
	start = time.Now()
	var errs []error
	for _, ip := range addrs {
		actx, cancel := context.WithTimeout(ctx, perAddr)
		conn, err := d.net.DialContext(actx, network, net.JoinHostPort(ip.Unmap().String(), port))
		cancel()
		if err == nil {
			dt.connect = time.Since(start)
			if d.wrapConn != nil {
				conn = d.wrapConn(conn)
			}
			return conn, dt, nil
		}
		errs = append(errs, err)
		if ctx.Err() != nil {
			break
		}
	}
	return nil, dt, errors.Join(errs...)
}

// DialContext — для http.Transport (http://).
func (d *Dialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	conn, dt, err := d.dial(ctx, network, address)
	if err != nil {
		return nil, err
	}
	d.timings.Store(conn, dt)
	return conn, nil
}

// DialTLSContext — для http.Transport (https://) с ALPN h2 + http/1.1. TLS-рукопожатие здесь, а не в транспорте,
// чтобы его время легло на соединение. Возвращается *tls.Conn: по нему транспорт узнаёт ALPN h2.
func (d *Dialer) DialTLSContext(ctx context.Context, network, address string) (net.Conn, error) {
	return d.dialTLS(ctx, network, address, []string{"h2", "http/1.1"})
}

// DialTLSContextHTTP1 — принудительный HTTP/1.1 (transport: http1): ALPN рекламирует только http/1.1.
func (d *Dialer) DialTLSContextHTTP1(ctx context.Context, network, address string) (net.Conn, error) {
	return d.dialTLS(ctx, network, address, []string{"http/1.1"})
}

func (d *Dialer) dialTLS(ctx context.Context, network, address string, nextProtos []string) (net.Conn, error) {
	raw, dt, err := d.dial(ctx, network, address)
	if err != nil {
		return nil, err
	}
	host, _, _ := net.SplitHostPort(address)
	conf := &tls.Config{}
	if d.tlsConfig != nil {
		conf = d.tlsConfig.Clone()
	}
	if conf.ServerName == "" {
		conf.ServerName = host
	}
	conf.NextProtos = nextProtos
	tc := tls.Client(raw, conf)
	hctx, cancel := context.WithTimeout(ctx, d.tlsTimeout)
	defer cancel()
	start := time.Now()
	if err := tc.HandshakeContext(hctx); err != nil {
		raw.Close()
		return nil, err
	}
	dt.tls = time.Since(start)
	d.timings.Store(net.Conn(tc), dt)
	return tc, nil
}

// takeTiming отдаёт разбивку открытия соединения ровно один раз — первому запросу на нём.
func (d *Dialer) takeTiming(conn net.Conn) (dialTiming, bool) {
	v, ok := d.timings.LoadAndDelete(conn)
	if !ok {
		return dialTiming{}, false
	}
	return v.(dialTiming), true
}
