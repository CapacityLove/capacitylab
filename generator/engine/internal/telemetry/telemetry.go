// Package telemetry — живой экспорт OTLP клиенту (design.md own-generator, «OpenTelemetry: живой экспорт клиенту»):
// официальный Go SDK, OTLP/HTTP (protobuf, gzip) раз в секунду с дельта-темпоральностью. Метрики — свои
// гистограммы движка через metric.Producer, без второй агрегации в SDK; трассы — клиентский span на запрос
// (его контекст ушёл цели в traceparent), span ступеней и прогона в конце.
//
// Экспорт не влияет на нагрузку и не валит прогон: очередь span и число рядов ограничены, лишнее отбрасывается и
// считается, ошибка остаётся в сводке (`otlp`). Заголовки — секреты: их значения не попадают ни в журнал, ни в
// сводку. Адрес приёмника проходит тот же запрет частных сетей, что и цель (httpc.AddressPolicy), и только HTTPS.
package telemetry

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/binary"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"

	"capacitylab.dev/engine/internal/httpc"
	"capacitylab.dev/engine/internal/summary"
)

// Config — куда и что экспортировать.
type Config struct {
	// Endpoint — базовый адрес OTLP/HTTP (как OTEL_EXPORTER_OTLP_ENDPOINT): пути /v1/metrics и /v1/traces добавляются.
	Endpoint string
	// Headers — заголовки приёмника со значениями из потока секретов.
	Headers map[string]string
	// ExportRatio — доля трасс, чьи клиентские span уходят в OTLP; медленные и ошибки уходят всегда.
	ExportRatio float64
	// PropagateSampled — доля трасс с флагом sampled в traceparent запросов к цели.
	PropagateSampled       float64
	RunID, Region, Machine string
	// Policy — запрет адресов приёмника; nil — httpc.DefaultPolicy.
	Policy httpc.AddressPolicy
	// TLS — корни TLS приёмника (тесты); nil — системные.
	TLS *tls.Config
	// Transport — свой транспорт вместо сокетов (тесты в пузыре synctest); nil — штатный с запретом адресов.
	Transport http.RoundTripper
	// Interval — период экспорта метрик; 0 — 1 s.
	Interval time.Duration
	// Timeout — таймаут одной отправки; 0 — 5 s.
	Timeout time.Duration
	Logf    func(string)
}

const exportTimeout = 5 * time.Second

const (
	spanQueue = 4096 // очередь BatchSpanProcessor: переполнение отбрасывается и считается
	spanBatch = 512
	// errorSpans — span ошибок вне доли за секунду не больше этого: при сплошных ошибках цели экспорт не съедает
	// генератор и приёмник; лишние считаются отброшенными (exemplar у них тоже нет).
	errorSpans = 1000
)

// Exporter — экспорт одного прогона. Методы потокобезопасны; nil — экспорта нет (все методы ничего не делают).
type Exporter struct {
	cfg     Config
	timeout time.Duration // таймаут одной отправки
	store   *store
	meters  *sdkmetric.MeterProvider
	metrics *metricsLoop
	spans   *countSpans
	tracers *sdktrace.TracerProvider
	tracer  trace.Tracer
	slow    atomic.Int64 // порог медленного запроса, нс: такие span уходят всегда

	pointsOut, pointsLost, spansIn, spansOut, spansCapped atomic.Int64
	// secondsOut, secondsLost — непустые окна метрик (секунды), ушедшие и не ушедшие целиком.
	secondsOut, secondsLost atomic.Int64

	mu      sync.Mutex
	lastErr string
	logged  bool
	errSec  int64 // секунда счёта errN (unix)
	errN    int

	closeOnce sync.Once
	closed    *summary.OTLP
}

var quietOnce sync.Once

// New собирает экспорт. Ошибка настройки (не HTTPS, нет адреса) не валит прогон: экспорта нет, ошибка — в сводке.
func New(cfg Config) *Exporter {
	if cfg.Logf == nil {
		cfg.Logf = func(string) {}
	}
	if cfg.Policy == nil {
		cfg.Policy = httpc.DefaultPolicy
	}
	if cfg.Interval == 0 {
		cfg.Interval = time.Second
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = exportTimeout
	}
	e := &Exporter{cfg: cfg, timeout: cfg.Timeout, store: newStore()}
	u, err := url.Parse(cfg.Endpoint)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery ||
		u.Fragment != "" || strings.ContainsAny(cfg.Endpoint, "?#") {
		e.fail(errors.New("otlp: the endpoint must be an https:// URL without credentials, query or fragment"))
		return e
	}
	// Ошибки экспорта SDK отдаёт глобальному обработчику: их считают обёртки ниже, журнал машины ими не засоряется.
	quietOnce.Do(func() { otel.SetErrorHandler(otel.ErrorHandlerFunc(func(error) {})) })
	base := strings.TrimRight(cfg.Endpoint, "/")
	mstatus, tstatus := e.statusTransport(), e.statusTransport()
	res := resource.NewSchemaless(attribute.String("service.name", "capacitylab-generator"),
		attribute.String("capacitylab.run.id", cfg.RunID), attribute.String("cloud.region", cfg.Region),
		attribute.String("service.instance.id", cfg.Machine))

	mexp, err := otlpmetrichttp.New(context.Background(), otlpmetrichttp.WithEndpointURL(base+"/v1/metrics"),
		otlpmetrichttp.WithHeaders(cfg.Headers), otlpmetrichttp.WithHTTPClient(httpClient(mstatus, e.timeout)),
		otlpmetrichttp.WithCompression(otlpmetrichttp.GzipCompression), otlpmetrichttp.WithTimeout(e.timeout),
		otlpmetrichttp.WithRetry(otlpmetrichttp.RetryConfig{Enabled: false}))
	if err != nil {
		e.fail(err)
		return e
	}
	texp, err := otlptracehttp.New(context.Background(), otlptracehttp.WithEndpointURL(base+"/v1/traces"),
		otlptracehttp.WithHeaders(cfg.Headers), otlptracehttp.WithHTTPClient(httpClient(tstatus, e.timeout)),
		otlptracehttp.WithCompression(otlptracehttp.GzipCompression), otlptracehttp.WithTimeout(e.timeout),
		otlptracehttp.WithRetry(otlptracehttp.RetryConfig{Enabled: false}))
	if err != nil {
		e.fail(err)
		return e
	}
	reader := sdkmetric.NewManualReader(sdkmetric.WithProducer(e.store))
	e.meters = sdkmetric.NewMeterProvider(sdkmetric.WithResource(res), sdkmetric.WithReader(reader))
	e.spans = &countSpans{SpanExporter: texp, e: e, status: tstatus}
	e.spans.budget, e.spans.cut = context.WithCancelCause(context.Background())
	e.tracers = sdktrace.NewTracerProvider(sdktrace.WithResource(res), sdktrace.WithIDGenerator(ids{}),
		sdktrace.WithSampler(sdktrace.AlwaysSample()),
		sdktrace.WithBatcher(e.spans, sdktrace.WithMaxQueueSize(spanQueue),
			sdktrace.WithMaxExportBatchSize(spanBatch), sdktrace.WithBatchTimeout(time.Second),
			sdktrace.WithExportTimeout(e.timeout)))
	e.tracer = e.tracers.Tracer("capacitylab.dev/engine")
	e.metrics = newMetricsLoop(e, reader, mexp, mstatus)
	return e
}

// httpClient — клиент экспорта одного сигнала. Перенаправлений не следует: 307/308 повторили бы заголовки-секреты
// на другой хост (даже http); ответ 3xx — ошибка отправки, она считается.
func httpClient(t *statusTransport, timeout time.Duration) *http.Client {
	noRedirect := func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &http.Client{Transport: t, Timeout: timeout, CheckRedirect: noRedirect}
}

// statusTransport — транспорт сигнала: запрет частных адресов проверяется у сокета прямо перед connect, как у цели.
func (e *Exporter) statusTransport() *statusTransport {
	if e.cfg.Transport != nil {
		return &statusTransport{next: e.cfg.Transport}
	}
	d := &net.Dialer{Timeout: e.timeout, Control: func(_, address string, _ syscall.RawConn) error {
		ap, err := netip.ParseAddrPort(address)
		if err != nil {
			return err
		}
		return e.cfg.Policy(ap.Addr())
	}}
	return &statusTransport{next: &http.Transport{DialContext: d.DialContext, TLSClientConfig: e.cfg.TLS.Clone(),
		ForceAttemptHTTP2: true, TLSHandshakeTimeout: e.timeout, MaxIdleConns: 4, IdleConnTimeout: 30 * time.Second}}
}

// fail запоминает последнюю ошибку без значений заголовков; в журнал — только первую.
func (e *Exporter) fail(err error) { e.note(err.Error(), true) }

// note — то же для готового текста; replace false — только если ошибки ещё нет.
func (e *Exporter) note(msg string, replace bool) {
	for _, v := range e.cfg.Headers {
		if v != "" {
			msg = strings.ReplaceAll(msg, v, "[redacted]")
		}
	}
	msg = printable(msg)
	if len(msg) > 300 {
		msg = strings.ToValidUTF8(msg[:300], "")
	}
	e.mu.Lock()
	if !replace && e.lastErr != "" {
		e.mu.Unlock()
		return
	}
	e.lastErr = msg
	first := !e.logged
	e.logged = true
	e.mu.Unlock()
	if first {
		e.cfg.Logf("engine: otlp export failed (the run goes on; counted in the summary): " + msg)
	}
}

// printable убирает из текста ошибки управляющие и непечатные символы и битый UTF-8: коллектор кладёт в ответ
// сырое тело protobuf, и его байты попадали в last_error.
func printable(msg string) string {
	return strings.Map(func(r rune) rune {
		if r == utf8.RuneError || !unicode.IsPrint(r) {
			return -1
		}
		return r
	}, msg)
}

func (e *Exporter) live() bool { return e != nil && e.tracer != nil }

// Sampled — флаг sampled в traceparent трассы: та же доля для всех запросов одной итерации (одна трасса).
func (e *Exporter) Sampled(traceID [16]byte) bool {
	return e == nil || below(traceID, e.cfg.PropagateSampled)
}

// below — доля по трассе: старшие 8 байт trace id меньше ratio·2^64. Одна мера для флага и экспорта: при
// exportRatio ≤ propagateSampled каждая экспортированная трасса несёт и серверную половину.
func below(traceID [16]byte, ratio float64) bool {
	switch {
	case ratio >= 1:
		return true
	case ratio <= 0:
		return false
	}
	return float64(binary.BigEndian.Uint64(traceID[:8])) < ratio*(1<<64)
}

// SetSlow задаёт порог медленного запроса (p99 последних секунд): span запросов не быстрее него уходят всегда.
func (e *Exporter) SetSlow(d time.Duration) {
	if e != nil && d > 0 {
		e.slow.Store(int64(d))
	}
}

// Request — ответ цели: метрики всегда, клиентский span — по доле трассы, если медленный или с ошибкой.
type Request struct {
	Method, Host, Template, Workflow, Step, Stage string
	Status                                        int
	Failed                                        bool
	ErrorType                                     string
	Start                                         time.Time
	Duration, Intended                            time.Duration
	DNS, Connect, TLS, TTFB                       time.Duration
	Trace                                         [16]byte
	Span                                          [8]byte
}

// Record учитывает ответ.
func (e *Exporter) Record(r Request) {
	if !e.live() {
		return
	}
	export := e.exports(&r)
	e.store.request(&r, export)
	if !export {
		return
	}
	ctx := context.WithValue(context.Background(), idsKey{}, ids{trace: r.Trace, span: r.Span})
	_, span := e.tracer.Start(ctx, r.Method+" "+r.Template, trace.WithSpanKind(trace.SpanKindClient),
		trace.WithTimestamp(r.Start), trace.WithAttributes(r.attrs()...))
	at := r.Start
	for _, ev := range []struct {
		name string
		d    time.Duration
	}{{"dns", r.DNS}, {"connect", r.Connect}, {"tls", r.TLS}, {"first_byte", r.TTFB}} {
		if ev.d > 0 {
			at = at.Add(ev.d)
			span.AddEvent(ev.name, trace.WithTimestamp(at))
		}
	}
	if r.Failed {
		span.SetStatus(codes.Error, r.ErrorType)
	}
	span.End(trace.WithTimestamp(r.Start.Add(r.Duration)))
	e.spansIn.Add(1)
}

// exports решает один раз, уйдёт ли span запроса: по доле трассы, медленный — всегда, ошибка — всегда, но не
// больше errorSpans в секунду. Exemplar метрики получает только запрос с ушедшим span.
func (e *Exporter) exports(r *Request) bool {
	if below(r.Trace, e.cfg.ExportRatio) {
		return true
	}
	if slow := e.slow.Load(); slow > 0 && int64(r.Duration) >= slow {
		return true
	}
	if !r.Failed {
		return false
	}
	sec := time.Now().Unix()
	e.mu.Lock()
	defer e.mu.Unlock()
	if sec != e.errSec {
		e.errSec, e.errN = sec, 0
	}
	if e.errN >= errorSpans {
		e.spansCapped.Add(1)
		return false
	}
	e.errN++
	return true
}

// attrs — атрибуты запроса по семантическим соглашениям HTTP-клиента OTel и свои `capacitylab.*`.
func (r *Request) attrs() []attribute.KeyValue {
	a := []attribute.KeyValue{attribute.String("http.request.method", r.Method),
		attribute.String("server.address", r.Host), attribute.String("url.template", r.Template),
		attribute.String("capacitylab.workflow", r.Workflow), attribute.String("capacitylab.step", r.Step),
		attribute.String("capacitylab.stage", r.Stage)}
	if r.Status > 0 {
		a = append(a, attribute.Int("http.response.status_code", r.Status))
	}
	if r.Failed {
		a = append(a, attribute.String("error.type", r.ErrorType))
	}
	return a
}

// Tick — тик диспетчера: задержка отправки, ожидание слота и начатая итерация ступени.
func (e *Exporter) Tick(stage string, dispatchDelay, slotWait time.Duration) {
	if e.live() {
		e.store.tick(stage, dispatchDelay, slotWait)
	}
}

// Second — самоконтроль генератора за секунду: CPU машины, RSS, p99 планировщика Go и итерации в полёте.
func (e *Exporter) Second(cpuPct, rssMB, schedP99Ms float64, inFlight int64) {
	if e.live() {
		e.store.second(cpuPct, rssMB, schedP99Ms, inFlight)
	}
}

// Mark — законченный отрезок прогона (ступень или сам прогон) с его итогом.
type Mark struct {
	Name       string
	Start, End time.Time
	Attrs      []attribute.KeyValue
	Error      string // не пусто — статус Error с этой причиной
	Children   []Mark
}

// Finish отправляет span прогона со span ступеней внутри: в Grafana это готовые отметки ступеней.
func (e *Exporter) Finish(run Mark) {
	if e.live() {
		e.mark(context.Background(), run)
	}
}

func (e *Exporter) mark(ctx context.Context, m Mark) {
	ctx, span := e.tracer.Start(ctx, m.Name, trace.WithTimestamp(m.Start), trace.WithAttributes(m.Attrs...))
	for _, c := range m.Children {
		e.mark(ctx, c)
	}
	if m.Error != "" {
		span.SetStatus(codes.Error, m.Error)
	}
	span.End(trace.WithTimestamp(m.End))
	e.spansIn.Add(1)
}

// Close отправляет остаток не дольше timeout и возвращает блок `otlp` сводки. Повторный вызов ничего не шлёт и
// возвращает тот же итог: раннер закрывает экспорт и в конце, и отложенно на любом выходе.
func (e *Exporter) Close(timeout time.Duration) *summary.OTLP {
	if e == nil {
		return nil
	}
	e.closeOnce.Do(func() { e.closed = e.close(timeout) })
	return e.closed
}

// close: контексты — от context.Background, не от прогона. Последнее окно метрик снимается сразу и встаёт в очередь
// (её отправка идёт параллельно); трассы (span прогона и ступеней только что закончены) — не дольше половины
// бюджета; метрики досылаются до конца бюджета, недосланное считается отброшенным.
func (e *Exporter) close(timeout time.Duration) *summary.OTLP {
	if e.live() {
		deadline := time.Now().Add(timeout)
		close(e.metrics.stop)
		<-e.metrics.ticked
		tctx, tcancel := context.WithTimeout(context.Background(), timeout/2)
		if err := e.tracers.Shutdown(tctx); err != nil && tctx.Err() != nil {
			e.note("otlp: traces: "+errBudget.Error()+" before the last spans were sent", false)
		}
		tcancel()
		e.spans.stop()
		e.metrics.drain(deadline)
		_ = e.meters.Shutdown(context.Background())
	}
	s := &summary.OTLP{Exported: summary.OTLPCounts{Points: e.pointsOut.Load(), Spans: e.spansOut.Load(),
		Seconds: e.secondsOut.Load()}}
	s.Dropped = summary.OTLPCounts{Points: e.pointsLost.Load() + e.store.lost(),
		Spans: max(0, e.spansIn.Load()-e.spansOut.Load()) + e.spansCapped.Load(), Seconds: e.secondsLost.Load()}
	e.mu.Lock()
	s.LastError = e.lastErr
	e.mu.Unlock()
	return s
}

// countSpans считает ушедшие span; отброшенные — все остальные законченные (очередь или ошибка отправки).
// BatchSpanProcessor досылает остаток со своим таймаутом и после Shutdown(ctx): budget обрывает такую отправку, и
// после stop счёт не меняется — итог Close окончательный.
type countSpans struct {
	sdktrace.SpanExporter
	e      *Exporter
	status *statusTransport
	budget context.Context
	cut    context.CancelCauseFunc
	mu     sync.Mutex // счёт после отправки и stop не пересекаются
}

func (c *countSpans) ExportSpans(ctx context.Context, spans []sdktrace.ReadOnlySpan) error {
	if c.budget.Err() != nil {
		return context.Cause(c.budget)
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer context.AfterFunc(c.budget, cancel)()
	err := c.SpanExporter.ExportSpans(ctx, spans)
	c.mu.Lock()
	defer c.mu.Unlock()
	switch {
	case c.budget.Err() != nil:
		// Close уже посчитал: эти span — в отброшенных.
	case err != nil:
		c.e.exportFailed("traces", false, err, c.status.last.Load())
	default:
		c.e.spansOut.Add(int64(len(spans)))
	}
	return err
}

// stop обрывает висящую отправку span; дальше счёт не меняется.
func (c *countSpans) stop() {
	c.mu.Lock()
	c.cut(errBudget)
	c.mu.Unlock()
}

// ids — trace id и span id запроса: те же, что ушли цели в traceparent. Без них — случайные (ступени, прогон).
type ids struct {
	trace [16]byte
	span  [8]byte
}

type idsKey struct{}

func (ids) NewIDs(ctx context.Context) (trace.TraceID, trace.SpanID) {
	if v, ok := ctx.Value(idsKey{}).(ids); ok {
		return v.trace, v.span
	}
	var t trace.TraceID
	_, _ = rand.Read(t[:])
	return t, ids{}.NewSpanID(ctx, t)
}

func (ids) NewSpanID(context.Context, trace.TraceID) trace.SpanID {
	var s trace.SpanID
	_, _ = rand.Read(s[:])
	return s
}
