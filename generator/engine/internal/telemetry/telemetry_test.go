package telemetry

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"go.opentelemetry.io/otel/attribute"

	"capacitylab.dev/engine/internal/httpc"
	"capacitylab.dev/engine/internal/simtarget"
)

const secret = "s3cr3t-api-key"

// receiver — фейковый приёмник OTLP на httptest (TLS) и конфиг экспорта к нему через настоящий сокет.
func receiver(t *testing.T, recv *simtarget.OTLP) Config {
	t.Helper()
	srv := httptest.NewTLSServer(recv)
	t.Cleanup(srv.Close)
	roots := x509.NewCertPool()
	roots.AddCert(srv.Certificate())
	return Config{Endpoint: srv.URL + "/", Headers: map[string]string{"api-key": secret}, ExportRatio: 0,
		PropagateSampled: 1, RunID: "run-1", Policy: func(netip.Addr) error { return nil },
		TLS: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}, Interval: 50 * time.Millisecond}
}

func request(trace byte, d time.Duration, status int, failed bool) Request {
	r := Request{Method: "GET", Host: "shop.example", Template: "/items/{id}", Workflow: "browse", Step: "get_item",
		Stage: "s1", Status: status, Failed: failed, ErrorType: "503", Start: time.Now().Add(-d), Duration: d,
		Intended: d, DNS: time.Millisecond, Connect: 2 * time.Millisecond, TLS: 3 * time.Millisecond, TTFB: d / 2}
	r.Trace[0], r.Trace[15], r.Span[7] = trace, trace, trace
	return r
}

func TestExportsMetricsAndTailSpans(t *testing.T) {
	recv := &simtarget.OTLP{}
	e := New(receiver(t, recv))
	for i := range 50 {
		e.Record(request(0xF0, time.Duration(10+i)*time.Millisecond, 200, false)) // доля 0: span не уходят
	}
	e.SetSlow(500 * time.Millisecond)
	e.Record(request(0xF1, 900*time.Millisecond, 200, false)) // медленный — всегда
	e.Record(request(0xF2, 20*time.Millisecond, 503, true))   // ошибка — всегда
	e.Tick("s1", time.Millisecond, 0)
	e.Second(12.5, 80, 0.4, 3)
	now := time.Now()
	e.Finish(Mark{Name: "capacitylab run", Start: now.Add(-time.Second), End: now,
		Children: []Mark{{Name: "stage s1", Start: now.Add(-time.Second), End: now, Attrs: []attribute.KeyValue{attribute.String("capacitylab.stage", "s1")}}}})
	stats := e.Close(5 * time.Second)

	if stats.LastError != "" || stats.Dropped.Points != 0 || stats.Dropped.Spans != 0 {
		t.Fatalf("stats %+v", stats)
	}
	if stats.Exported.Spans != 4 || stats.Exported.Points == 0 {
		t.Fatalf("exported %+v", stats.Exported)
	}
	for _, h := range recv.Headers() {
		if h.Get("Api-Key") != secret {
			t.Fatalf("header %q", h.Get("Api-Key"))
		}
	}
	var count uint64
	var exemplar bool
	slow := request(0xF1, 0, 0, false).Trace
	for _, m := range recv.Metrics("http.client.request.duration") {
		if m.Unit != "s" {
			t.Fatalf("unit %q", m.Unit)
		}
		for _, p := range m.GetExponentialHistogram().DataPoints {
			if p.Scale != 7 {
				t.Fatalf("scale %d", p.Scale)
			}
			count += p.Count
			for _, ex := range p.Exemplars {
				exemplar = exemplar || bytes.Equal(ex.TraceId, slow[:])
			}
		}
	}
	if count != 52 || !exemplar {
		t.Fatalf("request.duration count %d, slow exemplar %v", count, exemplar)
	}
	for _, name := range []string{"capacitylab.request.intended_duration", "dns.lookup.duration", "http.client.connection.duration",
		"capacitylab.dispatch.delay", "capacitylab.iterations", "capacitylab.generator.cpu", "capacitylab.in_flight"} {
		if len(recv.Metrics(name)) == 0 {
			t.Fatalf("no metric %s", name)
		}
	}
	names := map[string]bool{}
	for _, s := range recv.Spans() {
		names[s.Name] = true
		if s.Name == "GET /items/{id}" && s.TraceId[0] == 0xF2 {
			if s.SpanId[7] != 0xF2 || s.Status.GetCode() != 2 || len(s.Events) != 4 {
				t.Fatalf("error span %+v", s)
			}
		}
		// Только span запросов: trace id прогона и ступени случаен и раз из 256 начинается с 0xF0.
		if s.Name == "GET /items/{id}" && s.TraceId[0] == 0xF0 {
			t.Fatal("a fast sampled-out request was exported")
		}
	}
	if !names["capacitylab run"] || !names["stage s1"] || !names["GET /items/{id}"] {
		t.Fatalf("spans %v", names)
	}
}

func TestReceiverFailureCountsDropsWithoutSecrets(t *testing.T) {
	recv := &simtarget.OTLP{Status: http.StatusUnauthorized}
	cfg := receiver(t, recv)
	e := New(cfg)
	e.Record(request(1, 10*time.Millisecond, 500, true))
	time.Sleep(200 * time.Millisecond)
	stats := e.Close(5 * time.Second)
	if stats.Dropped.Points == 0 || stats.Dropped.Spans != 1 || stats.Exported.Spans != 0 || stats.LastError == "" {
		t.Fatalf("stats %+v", stats)
	}
	if strings.Contains(stats.LastError, secret) {
		t.Fatalf("secret in last error: %s", stats.LastError)
	}
}

func TestPrivateReceiverRefused(t *testing.T) {
	recv := &simtarget.OTLP{}
	cfg := receiver(t, recv)
	cfg.Policy = httpc.DefaultPolicy // приёмник на 127.0.0.1 — частный адрес
	var logs []string
	cfg.Logf = func(s string) { logs = append(logs, s) }
	e := New(cfg)
	e.Record(request(1, 10*time.Millisecond, 500, true))
	stats := e.Close(5 * time.Second)
	if len(recv.Headers()) != 0 || stats.Exported.Points != 0 || !strings.Contains(stats.LastError, "private") {
		t.Fatalf("stats %+v, received %d", stats, len(recv.Headers()))
	}
	if len(logs) != 1 || strings.Contains(logs[0], secret) {
		t.Fatalf("logs %q", logs)
	}
}

func TestOnlyHTTPS(t *testing.T) {
	for _, endpoint := range []string{"http://otlp.example", "https://user:pw@otlp.example", "", "otlp.example:4318",
		"https://otlp.example/?", "https://otlp.example/?a=1", "https://otlp.example/#x", "https://otlp.example/#"} {
		e := New(Config{Endpoint: endpoint})
		e.Record(request(1, time.Millisecond, 500, true))
		if s := e.Close(time.Second); !strings.Contains(s.LastError, "https://") {
			t.Fatalf("%q: %+v", endpoint, s)
		}
	}
	var none *Exporter
	none.Record(Request{})
	if !none.Sampled([16]byte{0xFF}) || none.Close(time.Second) != nil {
		t.Fatal("nil exporter")
	}
}

func TestRatioByTrace(t *testing.T) {
	low, high := [16]byte{0x01}, [16]byte{0xFE}
	if !below(low, 0.01) || below(high, 0.5) || !below(high, 1) || below(low, 0) {
		t.Fatal("ratio")
	}
	e := &Exporter{cfg: Config{PropagateSampled: 0.5}}
	if !e.Sampled(low) || e.Sampled(high) {
		t.Fatal("sampled")
	}
}

// Перенаправление не выполняется: заголовки-секреты не уходят второму хосту, 3xx — ошибка отправки.
func TestRedirectNotFollowed(t *testing.T) {
	other := &simtarget.OTLP{}
	otherSrv := httptest.NewTLSServer(other)
	t.Cleanup(otherSrv.Close)
	recv := &simtarget.OTLP{}
	cfg := receiver(t, recv)
	redirect := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, otherSrv.URL+r.URL.Path, http.StatusTemporaryRedirect)
	}))
	t.Cleanup(redirect.Close)
	roots := x509.NewCertPool()
	roots.AddCert(redirect.Certificate())
	roots.AddCert(otherSrv.Certificate())
	cfg.Endpoint, cfg.TLS = redirect.URL, &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}
	e := New(cfg)
	e.Record(request(1, 10*time.Millisecond, 500, true))
	stats := e.Close(5 * time.Second)
	if len(other.Headers()) != 0 {
		t.Fatalf("the redirect target got %d requests", len(other.Headers()))
	}
	if stats.Exported.Points != 0 || stats.Exported.Spans != 0 || stats.Dropped.Spans != 1 || stats.Dropped.Points == 0 ||
		stats.LastError == "" || strings.Contains(stats.LastError, secret) {
		t.Fatalf("stats %+v", stats)
	}
}

// intended_duration — один ряд на workflow, шаг и ступень, сколько бы кодов ответа ни было.
func TestIntendedOneSeriesPerStep(t *testing.T) {
	recv := &simtarget.OTLP{}
	cfg := receiver(t, recv)
	cfg.Interval = time.Hour // всё уходит одной выгрузкой при Close
	e := New(cfg)
	e.Record(request(0xF0, 10*time.Millisecond, 200, false))
	e.Record(request(0xF0, 20*time.Millisecond, 404, true))
	e.Record(request(0xF0, 30*time.Millisecond, 503, true))
	e.Close(5 * time.Second)
	var series, count int
	for _, m := range recv.Metrics("capacitylab.request.intended_duration") {
		for _, p := range m.GetExponentialHistogram().DataPoints {
			series++
			count += int(p.Count)
		}
	}
	durations := 0
	for _, m := range recv.Metrics("http.client.request.duration") {
		durations += len(m.GetExponentialHistogram().DataPoints)
	}
	if series != 1 || count != 3 || durations != 3 {
		t.Fatalf("intended series %d count %d, duration series %d", series, count, durations)
	}
}

// Exemplar — только запрос, чей span ушёл: иначе ссылка вела бы на трассу, которой у клиента нет.
func TestExemplarOnlyForExportedSpan(t *testing.T) {
	recv := &simtarget.OTLP{}
	cfg := receiver(t, recv)
	cfg.Interval, cfg.ExportRatio = time.Hour, 0.5
	e := New(cfg)
	e.Record(request(0x01, 10*time.Millisecond, 200, false))  // в доле: span ушёл
	e.Record(request(0xF0, 100*time.Millisecond, 200, false)) // медленнее, но вне доли
	e.Close(5 * time.Second)
	var got [][]byte
	for _, m := range recv.Metrics("http.client.request.duration") {
		for _, p := range m.GetExponentialHistogram().DataPoints {
			for _, ex := range p.Exemplars {
				got = append(got, ex.TraceId)
			}
		}
	}
	exported := request(0x01, 0, 0, false).Trace
	if len(got) != 1 || !bytes.Equal(got[0], exported[:]) {
		t.Fatalf("exemplars %x", got)
	}
}

// Span ошибок вне доли — не больше errorSpans в секунду; лишние отброшены и посчитаны, Close повторно — тот же итог.
func TestErrorSpansCapped(t *testing.T) {
	recv := &simtarget.OTLP{}
	e := New(receiver(t, recv))
	const n = 2500 // даже если счёт пересечёт границу секунды, лишних не меньше n − 2·errorSpans
	for range n {
		e.Record(request(0xF0, time.Millisecond, 503, true))
	}
	stats := e.Close(5 * time.Second)
	if stats.Exported.Spans > 2*errorSpans || stats.Dropped.Spans < n-2*errorSpans ||
		stats.Exported.Spans+stats.Dropped.Spans != n {
		t.Fatalf("stats %+v", stats)
	}
	if again := e.Close(time.Second); again != stats {
		t.Fatal("Close is not idempotent")
	}
}
