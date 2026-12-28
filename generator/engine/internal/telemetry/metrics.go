package telemetry

import (
	"context"
	"sync"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/sdk/instrumentation"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"

	"capacitylab.dev/engine/internal/histogram"
)

// maxSeries — рядов запросов за одну секунду не больше этого: лишние запросы не попадают в метрики и считаются
// отброшенными точками (план ограничивает операции, но коды ответа цели — нет).
const maxSeries = 2000

// reqKey — ряд `http.client.request.duration`.
type reqKey struct {
	method, host, template, workflow, step, stage, errorType string
	status                                                   int
}

type reqSeries struct {
	duration histogram.Histogram
	// slowest — самый медленный запрос ряда за секунду: exemplar с его trace id.
	slowest    time.Duration
	slowAt     time.Time
	slowTrace  [16]byte
	slowSpan   [8]byte
	hasExample bool
}

type hostSeries struct{ dns, connection histogram.Histogram }

// intKey — ряд `capacitylab.request.intended_duration`: только workflow, шаг и ступень, без кода ответа.
type intKey struct{ workflow, step, stage string }

// store — дельта за текущее окно экспорта. Гистограммы — свои (histogram, scale 7) в секундах: SDK получает
// готовые точки через metric.Producer, второй агрегации нет.
type store struct {
	mu         sync.Mutex
	start      time.Time
	reqs       map[reqKey]*reqSeries
	intended   map[intKey]*histogram.Histogram
	hosts      map[string]*hostSeries
	iterations map[string]int64
	dispatch   histogram.Histogram
	slotWait   histogram.Histogram
	self       *[4]float64 // доля CPU 0…1, RSS MB, p99 планировщика мс, итераций в полёте
	dropped    int64
}

func newStore() *store {
	return &store{start: time.Now(), reqs: map[reqKey]*reqSeries{}, intended: map[intKey]*histogram.Histogram{},
		hosts: map[string]*hostSeries{}, iterations: map[string]int64{}}
}

func seconds(d time.Duration) float64 { return d.Seconds() }

// request учитывает ответ; exported — его span ушёл, и он может стать exemplar ряда.
func (s *store) request(r *Request, exported bool) {
	k := reqKey{r.Method, r.Host, r.Template, r.Workflow, r.Step, r.Stage, r.ErrorType, r.Status}
	if !r.Failed {
		k.errorType = ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	rs, ok := s.reqs[k]
	if !ok {
		if len(s.reqs) >= maxSeries {
			s.dropped++
			return
		}
		rs = &reqSeries{}
		s.reqs[k] = rs
	}
	rs.duration.Record(seconds(r.Duration))
	ik := intKey{r.Workflow, r.Step, r.Stage}
	ih := s.intended[ik]
	if ih == nil {
		ih = &histogram.Histogram{}
		s.intended[ik] = ih
	}
	ih.Record(seconds(r.Intended))
	if exported && (!rs.hasExample || r.Duration > rs.slowest) {
		rs.hasExample, rs.slowest, rs.slowAt, rs.slowTrace, rs.slowSpan = true, r.Duration, r.Start.Add(r.Duration), r.Trace, r.Span
	}
	if r.DNS > 0 || r.Connect > 0 {
		hs := s.hosts[r.Host]
		if hs == nil {
			hs = &hostSeries{}
			s.hosts[r.Host] = hs
		}
		if r.DNS > 0 {
			hs.dns.Record(seconds(r.DNS))
		}
		if r.Connect > 0 {
			hs.connection.Record(seconds(r.Connect + r.TLS))
		}
	}
}

func (s *store) tick(stage string, dispatchDelay, slotWait time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.iterations[stage]++
	s.dispatch.Record(seconds(dispatchDelay))
	if slotWait > 0 {
		s.slotWait.Record(seconds(slotWait))
	}
}

func (s *store) second(cpuPct, rssMB, schedP99Ms float64, inFlight int64) {
	s.mu.Lock()
	s.self = &[4]float64{cpuPct / 100, rssMB, schedP99Ms, float64(inFlight)}
	s.mu.Unlock()
}

func (s *store) lost() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.dropped
}

var scope = instrumentation.Scope{Name: "capacitylab.dev/engine"}

// Produce отдаёт окно с прошлого вызова и начинает новое (дельта-темпоральность).
func (s *store) Produce(context.Context) ([]metricdata.ScopeMetrics, error) {
	s.mu.Lock()
	old := window{start: s.start, now: time.Now(), reqs: s.reqs, intended: s.intended, hosts: s.hosts,
		iterations: s.iterations, dispatch: s.dispatch, slotWait: s.slotWait, self: s.self}
	s.start, s.reqs, s.hosts, s.iterations = old.now, map[reqKey]*reqSeries{}, map[string]*hostSeries{}, map[string]int64{}
	s.intended = map[intKey]*histogram.Histogram{}
	s.dispatch, s.slotWait, s.self = histogram.Histogram{}, histogram.Histogram{}, nil
	s.mu.Unlock()

	w := &old
	var duration, intended, dns, connection []metricdata.ExponentialHistogramDataPoint[float64]
	for k, rs := range old.reqs {
		attrs := (&Request{Method: k.method, Host: k.host, Template: k.template, Workflow: k.workflow, Step: k.step,
			Stage: k.stage, Status: k.status, Failed: k.errorType != "", ErrorType: k.errorType}).attrs()
		set := attribute.NewSet(attrs...)
		p := w.point(set, &rs.duration)
		if rs.hasExample {
			p.Exemplars = []metricdata.Exemplar[float64]{{Time: rs.slowAt, Value: seconds(rs.slowest),
				TraceID: rs.slowTrace[:], SpanID: rs.slowSpan[:]}}
		}
		duration = append(duration, p)
	}
	for k, h := range old.intended {
		intended = append(intended, w.point(attribute.NewSet(attribute.String("capacitylab.workflow", k.workflow),
			attribute.String("capacitylab.step", k.step), attribute.String("capacitylab.stage", k.stage)), h))
	}
	for host, hs := range old.hosts {
		set := attribute.NewSet(attribute.String("server.address", host))
		if hs.dns.Count > 0 {
			dns = append(dns, w.point(set, &hs.dns))
		}
		if hs.connection.Count > 0 {
			connection = append(connection, w.point(set, &hs.connection))
		}
	}
	var ms []metricdata.Metrics
	ms = w.hist(ms, "http.client.request.duration", "Duration of HTTP client requests.", duration)
	ms = w.hist(ms, "capacitylab.request.intended_duration", "Time from the scheduled moment of the request to its response.", intended)
	ms = w.hist(ms, "dns.lookup.duration", "DNS lookups of new connections.", dns)
	ms = w.hist(ms, "http.client.connection.duration", "Opening new connections: connect and TLS.", connection)
	if old.dispatch.Count > 0 {
		ms = w.hist(ms, "capacitylab.dispatch.delay", "Delay of sending a planned iteration (generator lateness).",
			[]metricdata.ExponentialHistogramDataPoint[float64]{w.point(*attribute.EmptySet(), &old.dispatch)})
	}
	if old.slotWait.Count > 0 {
		ms = w.hist(ms, "capacitylab.slot.wait", "Wait for a free in-flight slot.",
			[]metricdata.ExponentialHistogramDataPoint[float64]{w.point(*attribute.EmptySet(), &old.slotWait)})
	}
	if len(old.iterations) > 0 {
		var pts []metricdata.DataPoint[int64]
		for stage, n := range old.iterations {
			pts = append(pts, metricdata.DataPoint[int64]{Attributes: attribute.NewSet(attribute.String("capacitylab.stage", stage)),
				StartTime: w.start, Time: w.now, Value: n})
		}
		ms = append(ms, metricdata.Metrics{Name: "capacitylab.iterations", Description: "Iterations started.", Unit: "{iteration}",
			Data: metricdata.Sum[int64]{DataPoints: pts, Temporality: metricdata.DeltaTemporality, IsMonotonic: true}})
	}
	if old.self != nil {
		for i, g := range []struct{ name, unit, desc string }{
			{"capacitylab.generator.cpu", "1", "CPU utilization of the whole generator machine, 0 to 1."},
			{"capacitylab.generator.memory", "MiBy", "Resident memory of the generator."},
			{"capacitylab.generator.sched_p99", "ms", "p99 of the Go scheduler latency."},
			{"capacitylab.in_flight", "{iteration}", "Iterations in flight."},
		} {
			ms = append(ms, metricdata.Metrics{Name: g.name, Description: g.desc, Unit: g.unit,
				Data: metricdata.Gauge[float64]{DataPoints: []metricdata.DataPoint[float64]{{Time: w.now, Value: old.self[i]}}}})
		}
	}
	if len(ms) == 0 {
		return nil, nil
	}
	return []metricdata.ScopeMetrics{{Scope: scope, Metrics: ms}}, nil
}

// window — снятое окно: данные и его границы.
type window struct {
	start, now         time.Time
	reqs               map[reqKey]*reqSeries
	intended           map[intKey]*histogram.Histogram
	hosts              map[string]*hostSeries
	iterations         map[string]int64
	dispatch, slotWait histogram.Histogram
	self               *[4]float64
}

func (w *window) point(set attribute.Set, h *histogram.Histogram) metricdata.ExponentialHistogramDataPoint[float64] {
	return metricdata.ExponentialHistogramDataPoint[float64]{Attributes: set, StartTime: w.start, Time: w.now,
		Count: h.Count, Sum: h.Sum, Min: metricdata.NewExtrema(h.Min), Max: metricdata.NewExtrema(h.Max),
		Scale: histogram.Scale, ZeroCount: h.ZeroCount,
		PositiveBucket: metricdata.ExponentialBucket{Offset: h.Offset, Counts: h.Buckets}}
}

func (w *window) hist(ms []metricdata.Metrics, name, desc string, pts []metricdata.ExponentialHistogramDataPoint[float64]) []metricdata.Metrics {
	if len(pts) == 0 {
		return ms
	}
	return append(ms, metricdata.Metrics{Name: name, Description: desc, Unit: "s",
		Data: metricdata.ExponentialHistogram[float64]{DataPoints: pts, Temporality: metricdata.DeltaTemporality}})
}

// points — число точек в выгрузке.
func points(rm *metricdata.ResourceMetrics) int64 {
	var n int64
	for _, sm := range rm.ScopeMetrics {
		for _, m := range sm.Metrics {
			switch d := m.Data.(type) {
			case metricdata.ExponentialHistogram[float64]:
				n += int64(len(d.DataPoints))
			case metricdata.Sum[int64]:
				n += int64(len(d.DataPoints))
			case metricdata.Gauge[float64]:
				n += int64(len(d.DataPoints))
			}
		}
	}
	return n
}
