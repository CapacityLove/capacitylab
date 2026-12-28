package telemetry

import (
	"crypto/tls"
	"crypto/x509"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"capacitylab.dev/engine/internal/simtarget"
)

// served — конфиг экспорта к своему обработчику (TLS, настоящий сокет).
func served(t *testing.T, h http.Handler) Config {
	t.Helper()
	srv := httptest.NewTLSServer(h)
	t.Cleanup(srv.Close)
	cfg := receiver(t, &simtarget.OTLP{})
	roots := x509.NewCertPool()
	roots.AddCert(srv.Certificate())
	cfg.Endpoint, cfg.TLS = srv.URL, &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}
	return cfg
}

func durationCount(recv *simtarget.OTLP) (n uint64) {
	for _, m := range recv.Metrics("http.client.request.duration") {
		for _, p := range m.GetExponentialHistogram().DataPoints {
			n += p.Count
		}
	}
	return n
}

// Приёмник отвечает медленнее интервала: отправка последней секунды висит в момент Close и не отменяется, окно
// остановки снимается и уходит — все запросы в метриках, потерь нет (живая проверка 20c теряла 9 точек с
// «context canceled»).
func TestCloseSendsLastSecond(t *testing.T) {
	recv := &simtarget.OTLP{}
	cfg := served(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(150 * time.Millisecond)
		recv.ServeHTTP(w, r)
	}))
	e := New(cfg)
	const n = 40
	for range n {
		e.Record(request(0xF0, time.Millisecond, 200, false))
		e.Second(10, 50, 0.1, 1)
		time.Sleep(10 * time.Millisecond)
	}
	stats := e.Close(3 * time.Second)
	if stats.LastError != "" || stats.Dropped.Points != 0 || stats.Dropped.Seconds != 0 || stats.Exported.Seconds == 0 {
		t.Fatalf("stats %+v", stats)
	}
	if got := durationCount(recv); got != n {
		t.Fatalf("request.duration count %d, want %d", got, n)
	}
}

// Приёмник молчит: окна снимаются каждую секунду и сверх очереди считаются отброшенными, так что потерянных секунд
// больше, чем попыток отправки; причина — таймаут, а не обрыв бюджетом в конце.
func TestSilentReceiverCountsEverySecond(t *testing.T) {
	var attempts atomic.Int64
	release := make(chan struct{})
	cfg := served(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts.Add(1)
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	t.Cleanup(func() { close(release) })
	cfg.Timeout = 200 * time.Millisecond
	e := New(cfg)
	windows := 0
	for range 30 { // ~30 окон по 50 ms
		e.Second(10, 50, 0.1, 1)
		time.Sleep(50 * time.Millisecond)
		windows++
	}
	stats := e.Close(300 * time.Millisecond)
	if stats.Exported.Seconds != 0 || stats.Exported.Points != 0 {
		t.Fatalf("stats %+v", stats)
	}
	// Окно — 4 точки самоконтроля; часть окон может слиться, но потерянных секунд больше половины и больше попыток.
	if stats.Dropped.Seconds < int64(windows/2) || stats.Dropped.Seconds <= attempts.Load() ||
		stats.Dropped.Points < 4*stats.Dropped.Seconds {
		t.Fatalf("dropped %+v, windows %d, attempts %d", stats.Dropped, windows, attempts.Load())
	}
	if !strings.Contains(stats.LastError, "timeout") || strings.Contains(stats.LastError, "context canceled") {
		t.Fatalf("last error %q", stats.LastError)
	}
}

// last_error называет причину: код HTTP, отказ соединения, TLS; значения заголовков скрыты.
func TestLastErrorSaysWhy(t *testing.T) {
	refused := func() Config {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		addr := l.Addr().String()
		l.Close()
		cfg := receiver(t, &simtarget.OTLP{})
		cfg.Endpoint = "https://" + addr
		return cfg
	}
	untrusted := func() Config {
		cfg := receiver(t, &simtarget.OTLP{})
		cfg.TLS = &tls.Config{RootCAs: x509.NewCertPool(), MinVersion: tls.VersionTLS12}
		return cfg
	}
	status := func(code int) func() Config {
		return func() Config { return receiver(t, &simtarget.OTLP{Status: code}) }
	}
	for _, c := range []struct {
		name string
		cfg  func() Config
		want string
	}{
		{"401", status(http.StatusUnauthorized), "HTTP 401 Unauthorized"},
		{"503", status(http.StatusServiceUnavailable), "HTTP 503 Service Unavailable"},
		{"refused", refused, "connection refused"},
		{"tls", untrusted, "TLS"},
	} {
		t.Run(c.name, func(t *testing.T) {
			e := New(c.cfg())
			e.Record(request(1, 10*time.Millisecond, 500, true))
			time.Sleep(150 * time.Millisecond)
			stats := e.Close(2 * time.Second)
			if !strings.Contains(stats.LastError, c.want) || strings.Contains(stats.LastError, secret) ||
				strings.Contains(stats.LastError, "context canceled") || stats.Dropped.Seconds == 0 {
				t.Fatalf("stats %+v", stats)
			}
		})
	}
}

// Приёмник span висит: Close укладывается в бюджет, а оборванная отправка BatchSpanProcessor после него счёт и
// ошибку не меняет — итог окончательный.
func TestCloseFinalWithHungTraces(t *testing.T) {
	recv := &simtarget.OTLP{}
	release := make(chan struct{})
	cfg := served(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/v1/traces") {
			select {
			case <-r.Context().Done():
				return
			case <-release:
			}
		}
		recv.ServeHTTP(w, r)
	}))
	t.Cleanup(func() { close(release) })
	cfg.Timeout = 600 * time.Millisecond // без обрыва таймаут отправки span сработал бы после Close и записал ошибку
	e := New(cfg)
	e.Record(request(1, 10*time.Millisecond, 500, true)) // ошибка — span уходит всегда
	start := time.Now()
	stats := e.Close(400 * time.Millisecond)
	if took := time.Since(start); took > time.Second {
		t.Fatalf("Close took %s with a 400ms budget", took)
	}
	if stats.Exported.Spans != 0 || stats.Dropped.Spans != 1 || stats.Exported.Points == 0 {
		t.Fatalf("stats %+v", stats)
	}
	out := e.spansOut.Load()
	e.mu.Lock()
	lastErr := e.lastErr
	e.mu.Unlock()
	time.Sleep(700 * time.Millisecond)
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.spansOut.Load() != out || e.lastErr != lastErr || lastErr != stats.LastError {
		t.Fatalf("counts moved after Close: spans %d → %d, error %q → %q", out, e.spansOut.Load(), lastErr, e.lastErr)
	}
}

// Очередь полна, когда прогон кончается: отброшено старейшее окно, а последняя секунда уходит.
func TestFullQueueKeepsLastSecond(t *testing.T) {
	recv := &simtarget.OTLP{}
	release := make(chan struct{})
	cfg := served(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-release
		recv.ServeHTTP(w, r)
	}))
	cfg.Interval = 20 * time.Millisecond
	e := New(cfg)
	for range 2 * pendingSeconds { // первая отправка висит, очередь переполняется
		e.Second(10, 50, 0.1, 1)
		time.Sleep(30 * time.Millisecond)
	}
	last := request(0xF0, time.Millisecond, 200, false)
	last.Template = "/last"
	e.Record(last)
	go func() {
		time.Sleep(50 * time.Millisecond)
		close(release)
	}()
	stats := e.Close(3 * time.Second)
	if stats.Dropped.Seconds == 0 || stats.LastError != "" {
		t.Fatalf("stats %+v", stats)
	}
	found := false
	for _, m := range recv.Metrics("http.client.request.duration") {
		for _, p := range m.GetExponentialHistogram().DataPoints {
			for _, kv := range p.Attributes {
				found = found || (kv.Key == "url.template" && kv.Value.GetStringValue() == "/last")
			}
		}
	}
	if !found {
		t.Fatalf("the last second was dropped: %+v", stats)
	}
}

// Коллектор кладёт в ответ сырое тело protobuf: в last_error и журнал — только печатный текст, секрет скрыт, обрезка
// не рвёт UTF-8 (живая проверка 20c получила управляющие байты в last_error).
func TestLastErrorPrintable(t *testing.T) {
	var logged string
	e := &Exporter{cfg: Config{Headers: map[string]string{"api-key": secret}, Logf: func(s string) { logged = s }}}
	e.note("HTTP 400 Bad Request: \x08\x03\x12\x0finvalid\x00 key \xff"+secret+"\x1a\r\n", true)
	if want := "HTTP 400 Bad Request: invalid key [redacted]"; e.lastErr != want {
		t.Fatalf("last error %q, want %q", e.lastErr, want)
	}
	if !strings.HasSuffix(logged, e.lastErr) {
		t.Fatalf("log %q", logged)
	}
	e.note(strings.Repeat("я", 200), true)
	if !utf8.ValidString(e.lastErr) || len(e.lastErr) != 300 {
		t.Fatalf("truncated last error %q (%d bytes)", e.lastErr, len(e.lastErr))
	}
}
