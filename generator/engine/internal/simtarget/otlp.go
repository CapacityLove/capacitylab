package simtarget

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"sync"

	metricsv1 "go.opentelemetry.io/proto/otlp/metrics/v1"
	tracev1 "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"
)

// OTLP — фейковый приёмник OTLP/HTTP (protobuf): RoundTripper для пузыря synctest и http.Handler для httptest.
// Тело запроса экспорта по проводу совпадает с MetricsData и TracesData (поле 1 — ресурсы).
type OTLP struct {
	// Status — код ответа; 0 — 200.
	Status int

	mu      sync.Mutex
	headers []http.Header
	metrics []*metricsv1.ResourceMetrics
	spans   []*tracev1.Span
}

// RoundTrip принимает выгрузку без сокетов.
func (o *OTLP) RoundTrip(req *http.Request) (*http.Response, error) {
	status := o.accept(req)
	return &http.Response{StatusCode: status, Status: http.StatusText(status), Proto: "HTTP/1.1", ProtoMajor: 1,
		ProtoMinor: 1, Header: http.Header{"Content-Type": {"application/x-protobuf"}},
		Body: io.NopCloser(bytes.NewReader(nil)), Request: req}, nil
}

// ServeHTTP — то же для httptest.
func (o *OTLP) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	status := o.accept(req)
	w.Header().Set("Content-Type", "application/x-protobuf")
	w.WriteHeader(status)
}

func (o *OTLP) accept(req *http.Request) int {
	body, err := io.ReadAll(req.Body)
	req.Body.Close()
	if err == nil && req.Header.Get("Content-Encoding") == "gzip" {
		var zr *gzip.Reader
		if zr, err = gzip.NewReader(bytes.NewReader(body)); err == nil {
			body, err = io.ReadAll(zr)
		}
	}
	if err != nil {
		return http.StatusBadRequest
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	o.headers = append(o.headers, req.Header.Clone())
	if o.Status != 0 && o.Status != http.StatusOK {
		return o.Status
	}
	switch req.URL.Path {
	case "/v1/metrics":
		var d metricsv1.MetricsData
		if proto.Unmarshal(body, &d) != nil {
			return http.StatusBadRequest
		}
		o.metrics = append(o.metrics, d.ResourceMetrics...)
	case "/v1/traces":
		var d tracev1.TracesData
		if proto.Unmarshal(body, &d) != nil {
			return http.StatusBadRequest
		}
		for _, rs := range d.ResourceSpans {
			for _, ss := range rs.ScopeSpans {
				o.spans = append(o.spans, ss.Spans...)
			}
		}
	default:
		return http.StatusNotFound
	}
	return http.StatusOK
}

// Headers — заголовки всех выгрузок.
func (o *OTLP) Headers() []http.Header {
	o.mu.Lock()
	defer o.mu.Unlock()
	return append([]http.Header(nil), o.headers...)
}

// Metrics — все принятые метрики с этим именем и ресурсы выгрузок.
func (o *OTLP) Metrics(name string) []*metricsv1.Metric {
	o.mu.Lock()
	defer o.mu.Unlock()
	var out []*metricsv1.Metric
	for _, rm := range o.metrics {
		for _, sm := range rm.ScopeMetrics {
			for _, m := range sm.Metrics {
				if m.Name == name {
					out = append(out, m)
				}
			}
		}
	}
	return out
}

// Spans — все принятые span.
func (o *OTLP) Spans() []*tracev1.Span {
	o.mu.Lock()
	defer o.mu.Unlock()
	return append([]*tracev1.Span(nil), o.spans...)
}
