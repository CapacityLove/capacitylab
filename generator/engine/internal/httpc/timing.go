package httpc

import (
	"io"
	"net/http"
	"net/http/httptrace"
	"sync"
	"time"
)

// Timing — разбивка времени запроса (design.md, «Разбивка времени запроса»). DNS и Connect
// ненулевые только у нового соединения; DNS из кеша — почти ноль.
type Timing struct {
	DNS     time.Duration
	Connect time.Duration
	TLS     time.Duration
	// TTFB — от отправки запроса до первого байта ответа.
	TTFB time.Duration
	// Download — чтение тела.
	Download time.Duration
	Total    time.Duration
	// Reused — запрос ушёл по уже открытому соединению.
	Reused bool
	// GotConn — запрос получил соединение: только такие HTTP-запросы (без потоков и WebSocket) входят в разбивку.
	GotConn bool
}

// recorder собирает разбивку: хуки httptrace у HTTP/2 зовутся из горутин транспорта, поэтому всё под
// мьютексом.
type recorder struct {
	mu      sync.Mutex
	t       Timing
	headers time.Time // WroteHeaders
	wrote   time.Time // WroteRequest
	first   time.Time // GotFirstResponseByte
}

// ttfb — от отправки запроса до первого байта. Колбэки httptrace идут из разных горутин: на
// переиспользованном соединении первый байт бывает замечен раньше, чем WroteRequest, — тогда
// отсчёт от записи заголовков, а без неё — от начала запроса.
func (r *recorder) ttfb(start time.Time) time.Duration {
	if r.first.IsZero() {
		return 0
	}
	from := start
	for _, at := range []time.Time{r.wrote, r.headers} {
		if !at.IsZero() && at.Before(r.first) {
			from = at
			break
		}
	}
	return r.first.Sub(from)
}

func (r *recorder) set(f func(*recorder)) {
	r.mu.Lock()
	f(r)
	r.mu.Unlock()
}

// Result — ответ шага: статус, заголовки и тело не длиннее лимита.
type Result struct {
	Response *http.Response
	Body     []byte // nil у DoDiscard
	// BytesIn — прочитано байт тела (не больше лимита).
	BytesIn int64
	// Truncated — тело длиннее лимита: прочитано limit байт, остальное брошено вместе с соединением.
	Truncated bool
	Timing    Timing
}

// Do отправляет запрос клиентом итерации, читает не больше bodyLimit байт тела и закрывает его.
func (l *Lease) Do(req *http.Request, bodyLimit int64) (*Result, error) {
	return l.do(req, func(res *Result, body io.Reader) (err error) {
		res.Body, res.Truncated, err = ReadBody(body, bodyLimit)
		res.BytesIn = int64(len(res.Body))
		return err
	})
}

// DoDiscard — Do для ответа, чьё тело не нужно: оно дочитано до того же лимита (время, байты и повторное
// использование соединения — как у Do), но в памяти не копится.
func (l *Lease) DoDiscard(req *http.Request, bodyLimit int64) (*Result, error) {
	return l.do(req, func(res *Result, body io.Reader) error {
		n, err := io.Copy(io.Discard, io.LimitReader(body, bodyLimit+1))
		res.BytesIn, res.Truncated = min(n, bodyLimit), n > bodyLimit
		return err
	})
}

// DNS, connect и TLS меряет Dialer при открытии соединения и отдаёт запросу, которому соединение
// досталось (GotConn); первый байт — httptrace.
func (l *Lease) do(req *http.Request, read func(*Result, io.Reader) error) (*Result, error) {
	res := &Result{}
	rec := &recorder{}
	trace := &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) {
			var dt dialTiming
			if !info.Reused {
				dt, _ = l.pool.dialer.takeTiming(info.Conn)
			}
			rec.set(func(r *recorder) {
				r.t.GotConn = true
				r.t.Reused = info.Reused
				r.t.DNS, r.t.Connect, r.t.TLS = dt.dns, dt.connect, dt.tls
			})
		},
		WroteHeaders:         func() { rec.set(func(r *recorder) { r.headers = time.Now() }) },
		WroteRequest:         func(httptrace.WroteRequestInfo) { rec.set(func(r *recorder) { r.wrote = time.Now() }) },
		GotFirstResponseByte: func() { rec.set(func(r *recorder) { r.first = time.Now() }) },
	}
	ctx := httptrace.WithClientTrace(req.Context(), trace)
	start := time.Now()
	resp, err := l.Client.Do(req.WithContext(ctx))
	if err != nil {
		rec.set(func(r *recorder) { r.t.TTFB, r.t.Total = r.ttfb(start), time.Since(start); res.Timing = r.t })
		return res, err
	}
	res.Response = resp
	bodyStart := time.Now()
	err = read(res, resp.Body)
	resp.Body.Close()
	rec.set(func(r *recorder) {
		r.t.TTFB = r.ttfb(start)
		r.t.Download = time.Since(bodyStart)
		r.t.Total = time.Since(start)
		res.Timing = r.t
	})
	return res, err
}

// ReadBody читает не больше limit байт. Тело длиннее лимита помечается Truncated и не дочитывается.
func ReadBody(r io.Reader, limit int64) ([]byte, bool, error) {
	b, err := io.ReadAll(io.LimitReader(r, limit+1))
	if int64(len(b)) > limit {
		return b[:limit], true, err
	}
	return b, false, err
}
