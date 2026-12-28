//go:build go1.25

package runner

import (
	"bytes"
	"encoding/hex"
	"math/rand/v2"
	"net/http"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	commonv1 "go.opentelemetry.io/proto/otlp/common/v1"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/simtarget"
)

// seenTraceparent — цель, которая запоминает traceparent каждого запроса.
type seenTraceparent struct {
	next http.RoundTripper
	mu   sync.Mutex
	seen []string
}

func (s *seenTraceparent) RoundTrip(req *http.Request) (*http.Response, error) {
	s.mu.Lock()
	s.seen = append(s.seen, req.Header.Get("traceparent"))
	s.mu.Unlock()
	return s.next.RoundTrip(req)
}

func telemetryPlan(exportRatio, propagate float64) planSpec {
	return planSpec{phases: []phase{{id: "s1", duration: 5, from: 20, to: 20}, {id: "s2", after: 5, duration: 5, from: 40, to: 40}},
		telemetry: m{"otlp": m{"endpoint": "https://otlp.example", "headers": []any{m{"name": "api-key", "env": "CAPACITYLAB_SECRET_0"}}},
			"traces": m{"exportRatio": exportRatio, "propagateSampled": propagate}},
		secrets: m{"CAPACITYLAB_SECRET_0": "otlp-secret"}}
}

// Экспорт идёт по ходу прогона: метрики раз в секунду, span ошибок (их контекст ушёл цели в traceparent), ступеней и
// прогона; при propagateSampled 0 флаг sampled снят у всех запросов.
func TestTelemetryExportsDuringRun(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(3)
		target.Latency = func(time.Duration, int, *rand.Rand) time.Duration { return 20 * time.Millisecond }
		target.Status = func(_ time.Duration, rng *rand.Rand) int {
			if rng.IntN(10) == 0 {
				return http.StatusServiceUnavailable
			}
			return http.StatusOK
		}
		seen := &seenTraceparent{next: target}
		recv := &simtarget.OTLP{}
		out := runJob(t, buildJob(t, telemetryPlan(0, 0)), seen, 60, Options{OTLPTransport: recv})
		if out.code != job.ExitOK || out.exitCode() != "0" {
			t.Fatalf("code %d, exit %q, reason %q", out.code, out.exitCode(), out.reason())
		}
		s := out.summary
		if s.OTLP == nil || s.OTLP.Exported.Points < 10 || s.OTLP.Dropped.Points != 0 || s.OTLP.Dropped.Spans != 0 || s.OTLP.LastError != "" {
			t.Fatalf("otlp %+v", s.OTLP)
		}
		sent := map[string]bool{}
		for _, tp := range seen.seen {
			if !strings.HasSuffix(tp, "-00") {
				t.Fatalf("traceparent %q is sampled with propagateSampled 0", tp)
			}
			sent[tp[3:52]] = true // trace id и span id
		}
		var requests, stages, runs int
		for _, sp := range recv.Spans() {
			switch {
			case strings.HasPrefix(sp.Name, "GET "):
				requests++
				if got := attr(sp.Attributes, "server.address"); got != "target.test" {
					t.Fatalf("span server.address %q", got)
				}
				if !sent[hex.EncodeToString(sp.TraceId)+"-"+hex.EncodeToString(sp.SpanId)] {
					t.Fatalf("span %x/%x is not a request's traceparent", sp.TraceId, sp.SpanId)
				}
			case strings.HasPrefix(sp.Name, "stage "):
				stages++
			case sp.Name == "capacitylab run":
				runs++
			}
		}
		failed := int(float64(s.Requests)*s.FailedRate + 0.5)
		if requests < failed || failed == 0 || stages != 2 || runs != 1 {
			t.Fatalf("request spans %d (failed %d), stage spans %d, run spans %d", requests, failed, stages, runs)
		}
		// Операция плана без своего deploymentId берёт цель workflow: server.address — её хост (живая проверка 20c
		// получала пустую строку).
		for _, m := range recv.Metrics("http.client.request.duration") {
			for _, p := range m.GetExponentialHistogram().DataPoints {
				if got := attr(p.Attributes, "server.address"); got != "target.test" {
					t.Fatalf("point server.address %q", got)
				}
			}
		}
		if s.OTLP.Exported.Seconds < 10 || s.OTLP.Dropped.Seconds != 0 {
			t.Fatalf("otlp seconds %+v", s.OTLP)
		}
		for _, h := range recv.Headers() {
			if h.Get("Api-Key") != "otlp-secret" {
				t.Fatalf("header %q", h.Get("Api-Key"))
			}
		}
		for _, l := range out.logs {
			if strings.Contains(l, "otlp-secret") {
				t.Fatalf("secret in log %q", l)
			}
		}
		for _, ex := range s.Exemplars {
			if ex.Sampled {
				t.Fatal("exemplar marked sampled with propagateSampled 0")
			}
		}
	})
}

func attr(kvs []*commonv1.KeyValue, key string) string {
	for _, kv := range kvs {
		if kv.Key == key {
			return kv.Value.GetStringValue()
		}
	}
	return "<missing>"
}

// Приёмник отвечает ошибкой весь прогон: нагрузка и сводка те же, отброшенное посчитано, секрета в ошибке нет.
func TestTelemetryReceiverDownDoesNotFailRun(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(4)
		recv := &simtarget.OTLP{Status: http.StatusServiceUnavailable}
		out := runJob(t, buildJob(t, telemetryPlan(1, 1)), target, 60, Options{OTLPTransport: recv})
		if out.code != job.ExitOK || out.exitCode() != "0" || out.summary.Requests != 300 {
			t.Fatalf("code %d, exit %q, requests %d", out.code, out.exitCode(), out.summary.Requests)
		}
		o := out.summary.OTLP
		if o == nil || o.Exported.Points != 0 || o.Dropped.Points == 0 || o.Dropped.Spans < 300 || o.Dropped.Seconds < 10 ||
			!strings.Contains(o.LastError, "HTTP 503") || strings.Contains(o.LastError, "otlp-secret") {
			t.Fatalf("otlp %+v", o)
		}
	})
}

// Trace id и span id запросов уникальны между прогонами: и у другого прогона того же плана, и у повтора того же
// прогона (живая проверка 20c: прогоны одного плана слали цели и в OTLP одни и те же трассы — засев был только digest
// плана и номер итерации).
func TestTraceIDsDifferAcrossRuns(t *testing.T) {
	raw := buildJob(t, telemetryPlan(1, 1))
	other := bytes.Replace(raw, []byte(`"run-test"`), []byte(`"run-other"`), 1)
	if bytes.Equal(raw, other) {
		t.Fatal("run id not replaced")
	}
	ids := func(raw []byte) (traces, spans map[string]bool) {
		traces, spans = map[string]bool{}, map[string]bool{}
		synctest.Test(t, func(t *testing.T) {
			seen := &seenTraceparent{next: simtarget.New(5)}
			out := runJob(t, raw, seen, 60, Options{OTLPTransport: &simtarget.OTLP{}})
			if out.code != job.ExitOK || len(seen.seen) == 0 {
				t.Fatalf("code %d, requests %d", out.code, len(seen.seen))
			}
			for _, tp := range seen.seen {
				traces[tp[3:35]], spans[tp[36:52]] = true, true
			}
		})
		return traces, spans
	}
	firstTraces, firstSpans := ids(raw)
	for name, raw := range map[string][]byte{"retry": raw, "other run": other} {
		traces, spans := ids(raw)
		for id := range traces {
			if firstTraces[id] {
				t.Fatalf("%s: trace id %s repeats", name, id)
			}
		}
		for id := range spans {
			if firstSpans[id] {
				t.Fatalf("%s: span id %s repeats", name, id)
			}
		}
	}
}
