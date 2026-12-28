package httpc

import (
	"context"
	"crypto/tls"
	"net"
	"net/http"
	"slices"
	"sync"
	"time"
)

// Connections — режим connections у workflow.
type Connections string

const (
	// Shared — итерация возвращает транспорт в пул (соединения переиспользуются). По умолчанию.
	Shared Connections = "shared"
	// PerIteration — keep-alive только внутри итерации, в конце CloseIdleConnections().
	PerIteration Connections = "per-iteration"
)

// Options — настройки клиента сценария. Нулевые значения заменяются умолчаниями.
type Options struct {
	Connections Connections
	// Policy — запрет адресов; nil — DefaultPolicy.
	Policy AddressPolicy
	// Resolver — источник DNS; nil — net.DefaultResolver.
	Resolver Resolver
	// DNSTTL — срок ответа в кеше DNS, зажимается в [1 s, 60 s]. Стандартный резолвер Go не отдаёт
	// TTL записи, поэтому срок один на все имена; 0 — 30 s.
	DNSTTL time.Duration
	// ConnectTimeout — TCP connect; 0 — 10 s.
	ConnectTimeout time.Duration
	// TLSHandshakeTimeout — 0 — 10 s.
	TLSHandshakeTimeout time.Duration
	// RequestTimeout — весь запрос вместе с чтением тела (http.Client.Timeout); 0 — 60 s.
	RequestTimeout time.Duration
	// IdleTimeout — свободный транспорт пула при shared закрывается после стольких без дела; 0 — 30 s.
	IdleTimeout time.Duration
	// TLSConfig — база для TLS (ServerName и ALPN ставит Dialer); тесты кладут сюда свой корень.
	TLSConfig *tls.Config
	// NewRoundTripper — нижний транспорт вместо штатного *http.Transport (design.md, «Симуляция длинных прогонов
	// в псевдовремени»): in-memory цель тестов internal/simtarget, без сокетов ОС. В продакшене nil. Подменённый
	// транспорт обходит Dialer, а с ним запрет адресов, кеш DNS и разбивку DNS/connect/TLS.
	NewRoundTripper func() http.RoundTripper
	// DialSession — TCP для сессий WebSocket вместо Dialer (тесты: net.Pipe() в пузыре testing/synctest). В
	// продакшене nil.
	DialSession func(ctx context.Context, network, addr string) (net.Conn, error)
}

// Pool — пул транспортов одного сценария. Итерация берёт один транспорт на все свои хосты.
type Pool struct {
	opts   Options
	dialer *Dialer
	now    func() time.Time

	mu        sync.Mutex
	idle      []idleTransport
	idleHTTP1 []idleTransport
	h2Shared  http.RoundTripper
	closed    bool
}

type idleTransport struct {
	t     http.RoundTripper
	since time.Time
}

// NewPool собирает пул с общим Dialer и кешем DNS.
func NewPool(opts Options) *Pool {
	if opts.Connections == "" {
		opts.Connections = Shared
	}
	if opts.Policy == nil {
		opts.Policy = DefaultPolicy
	}
	if opts.Resolver == nil {
		opts.Resolver = net.DefaultResolver
	}
	if opts.DNSTTL == 0 {
		opts.DNSTTL = 30 * time.Second
	}
	if opts.ConnectTimeout == 0 {
		opts.ConnectTimeout = 10 * time.Second
	}
	if opts.TLSHandshakeTimeout == 0 {
		opts.TLSHandshakeTimeout = 10 * time.Second
	}
	if opts.RequestTimeout == 0 {
		opts.RequestTimeout = 60 * time.Second
	}
	if opts.IdleTimeout == 0 {
		opts.IdleTimeout = 30 * time.Second
	}
	return &Pool{
		opts:   opts,
		dialer: newDialer(opts.Resolver, opts.Policy, opts.DNSTTL, opts.ConnectTimeout, opts.TLSHandshakeTimeout, opts.TLSConfig),
		now:    time.Now,
	}
}

// newTransport — свой набор соединений. MaxConnsPerHost не ставится: в Go 1.22 вместе с HTTP/2 он
// падает с паникой connCount underflow (design.md, «Транспорт»).
func (p *Pool) newTransport() http.RoundTripper { return p.transport(p.dialer.DialTLSContext, true) }

// newHTTP1Transport — то же, но только HTTP/1.1: h2 не предлагает и рукопожатие TLS.
func (p *Pool) newHTTP1Transport() http.RoundTripper {
	return p.transport(p.dialer.DialTLSContextHTTP1, false)
}

func (p *Pool) transport(dialTLS func(context.Context, string, string) (net.Conn, error), http2 bool) http.RoundTripper {
	if p.opts.NewRoundTripper != nil {
		return p.opts.NewRoundTripper()
	}
	return &http.Transport{
		DialContext:         p.dialer.DialContext,
		DialTLSContext:      dialTLS,
		ForceAttemptHTTP2:   http2,
		MaxIdleConnsPerHost: 64,
		IdleConnTimeout:     90 * time.Second,
		DisableCompression:  true,
	}
}

func (p *Pool) h2SharedTransport() http.RoundTripper {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.h2Shared == nil {
		p.h2Shared = p.newTransport()
	}
	return p.h2Shared
}

// Lease — транспорт, взятый итерацией. Release зовётся ровно один раз в конце итерации.
type Lease struct {
	pool     *Pool
	released bool
	t        http.RoundTripper
	tHTTP1   http.RoundTripper
	Client   *http.Client
}

// popIdle забирает свежий транспорт из списка простоя, закрывая протухшие свыше IdleTimeout. Список идёт по
// времени возврата, протухшие — только в его начале. Весь список не перебирать: после заминки цели в нём тысячи
// транспортов, и цена каждой итерации росла бы с ним.
func (p *Pool) popIdle(list *[]idleTransport) http.RoundTripper {
	var t http.RoundTripper
	var stale []idleTransport
	p.mu.Lock()
	now := p.now()
	n := 0
	for n < len(*list) && now.Sub((*list)[n].since) > p.opts.IdleTimeout {
		n++
	}
	if n > 0 {
		stale = slices.Clone((*list)[:n])
		*list = slices.Delete(*list, 0, n)
	}
	if last := len(*list) - 1; last >= 0 {
		t = (*list)[last].t
		(*list)[last] = idleTransport{}
		*list = (*list)[:last]
	}
	p.mu.Unlock()
	for _, s := range stale {
		closeIdle(s.t)
	}
	return t
}

// Acquire отдаёт свободный транспорт пула или новый. Заодно закрывает транспорты, простоявшие
// дольше IdleTimeout.
func (p *Pool) Acquire() *Lease {
	t := p.popIdle(&p.idle)
	if t == nil {
		t = p.newTransport()
	}
	return &Lease{
		pool: p,
		t:    t,
		Client: &http.Client{
			Transport: t,
			Timeout:   p.opts.RequestTimeout,
			// Редиректы — дело интерпретатора workflow: клиент отдаёт ответ как есть.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
}

// Release завершает итерацию: при shared транспорт возвращается в пул, при per-iteration его
// свободные соединения закрываются сразу, чтобы сокеты не висели до idle-таймаута Go.
// После Close пула или при повторном вызове транспорт в пул не возвращается, а закрывается.
func (l *Lease) Release() {
	p := l.pool
	p.mu.Lock()
	repool := !l.released && !p.closed && p.opts.Connections == Shared
	l.released = true
	if repool {
		now := p.now()
		p.idle = append(p.idle, idleTransport{t: l.t, since: now})
		if l.tHTTP1 != nil {
			p.idleHTTP1 = append(p.idleHTTP1, idleTransport{t: l.tHTTP1, since: now})
		}
	}
	p.mu.Unlock()
	if !repool {
		closeIdle(l.t)
		if l.tHTTP1 != nil {
			closeIdle(l.tHTTP1)
		}
	}
}

// Close закрывает свободные соединения всех транспортов пула (конец сценария). Транспорты, взятые
// итерациями, закрываются на их Release.
func (p *Pool) Close() {
	p.mu.Lock()
	p.closed = true
	idle := p.idle
	idleHTTP1 := p.idleHTTP1
	h2 := p.h2Shared
	p.idle = nil
	p.idleHTTP1 = nil
	p.h2Shared = nil
	p.mu.Unlock()
	for _, it := range idle {
		closeIdle(it.t)
	}
	for _, it := range idleHTTP1 {
		closeIdle(it.t)
	}
	if h2 != nil {
		closeIdle(h2)
	}
}

// closeIdle закрывает свободные соединения транспорта, если он это умеет (как http.Client.CloseIdleConnections).
func closeIdle(t http.RoundTripper) {
	if c, ok := t.(interface{ CloseIdleConnections() }); ok {
		c.CloseIdleConnections()
	}
}

// SessionDial — TCP для сессии WebSocket: тот же запрет адресов и кеш DNS, что у запросов. Разбивка открытия
// сразу забирается: у сессии нет GotConn, и запись иначе осталась бы у Dialer навсегда.
func (p *Pool) SessionDial(ctx context.Context, network, addr string) (net.Conn, error) {
	if p.opts.DialSession != nil {
		return p.opts.DialSession(ctx, network, addr)
	}
	conn, err := p.dialer.DialContext(ctx, network, addr)
	if err == nil {
		p.dialer.takeTiming(conn)
	}
	return conn, err
}

// SessionTLS — TLS сессии WebSocket: база сценария, только HTTP/1.1 (апгрейд по h2 gorilla не умеет).
func (p *Pool) SessionTLS() *tls.Config {
	conf := &tls.Config{}
	if p.opts.TLSConfig != nil {
		conf = p.opts.TLSConfig.Clone()
	}
	conf.NextProtos = []string{"http/1.1"}
	return conf
}

func (l *Lease) http1Transport() http.RoundTripper {
	if l.tHTTP1 == nil {
		if l.tHTTP1 = l.pool.popIdle(&l.pool.idleHTTP1); l.tHTTP1 == nil {
			l.tHTTP1 = l.pool.newHTTP1Transport()
		}
	}
	return l.tHTTP1
}

// DoNoClientTimeout — запрос транспортом аренды без 60-секундного потолка Client.Timeout (срок задаёт контекст).
func (l *Lease) DoNoClientTimeout(req *http.Request) (*http.Response, error) {
	return l.StreamWithMode(req, "")
}

// StreamWithMode — запрос потока в заданном режиме транспорта: auto (по умолчанию), http1 (принудительный HTTP/1.1)
// или h2-multiplex (общий мультиплексируемый HTTP/2 транспорт сценария).
func (l *Lease) StreamWithMode(req *http.Request, mode string) (*http.Response, error) {
	c := *l.Client
	c.Timeout = 0
	switch mode {
	case "http1":
		c.Transport = l.http1Transport()
	case "h2-multiplex":
		c.Transport = l.pool.h2SharedTransport()
	}
	return c.Do(req)
}

// Pool — пул, из которого взята аренда (сессии WebSocket открываются его Dialer).
func (l *Lease) Pool() *Pool { return l.pool }
