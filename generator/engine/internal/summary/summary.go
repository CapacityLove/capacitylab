// Package summary собирает итог прогона движка в `capacitylab.summary/2` (design.md, «Сводка
// `capacitylab.summary/2`» и «Самоконтроль генератора»): гистограммы intended и actual по шагам за прогон и по
// ступеням, разбивку времени, примеры запросов, таймлайн до 300 точек, самоконтроль и остановку по SLO.
// Схема — shared/analysis/summary.ts (`Summary`); тест держит образец в testdata и проверяет его настоящим декодером TS.
package summary

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"sort"
	"strconv"
	"sync"
	"time"

	"capacitylab.dev/engine/internal/dispatch"
	"capacitylab.dev/engine/internal/histogram"
	"capacitylab.dev/engine/internal/httpc"
	"capacitylab.dev/engine/internal/media"
	"capacitylab.dev/engine/internal/session"
)

// Schema — версия сводки.
const Schema = "capacitylab.summary/2"

// MaxBytes — предел тела сводки (`SUMMARY_MAX_BYTES` в shared/analysis/summary.ts).
const MaxBytes = 524_288

// Пределы примеров запросов и таймлайна.
const (
	slowPerStep      = 10
	errorsPerStep    = 10
	slowPerStepStage = 2
	maxExemplars     = 600
	maxTimeline      = 300
	maxStatuses      = 16
	maxReasons       = 32
	maxBackground    = 8 // фоновых workflow в `background`
	maxBreached      = 8 // нарушений в `slo_stop`
)

// maxNameLen — самое длинное имя операции, хода или workflow в сводке: длиннее схема Worker отбросит (text(120)).
const maxNameLen = 120

// Stage — ступень плана: начало от старта нагрузки и длительность.
type Stage struct {
	ID                  string
	Start, Duration     time.Duration
	StartRPS, TargetRPS float64
	// HoldRamp — разгон перед полкой нужной длины (SetHoldRamp): окна стоп-условия его не судят, провал на этой
	// частоте ловит полка за ним (slo_stop называет полку).
	HoldRamp bool
}

// Step — шаг (операция) workflow.
type Step struct {
	Name, Method, Path string
}

// Config — план прогона для сводки.
type Config struct {
	Stages []Stage
	Steps  []Step
	Stop   *StopConditions
	// SLO — условия SLO прогона (и в поиске, где Stop == nil): нужны для учёта просроченных отменённых потоков.
	SLO []StopCondition
	// RequestTimeout — таймаут запроса: окно SLO проверяется не раньше, чем через него после конца окна.
	RequestTimeout time.Duration
	// Capabilities — `capabilities_used`: возможности плана, которые прогон задействовал (plan.Capabilities).
	Capabilities []string
	// Workflows — id нагрузочных (не фоновых) workflow в порядке плана: строки блока `workflows`.
	Workflows []string
	// SeriesSteps — индексы Steps в рядах операций (live-series), не больше SeriesStepsMax, в порядке плана.
	SeriesSteps []int
	// Arrivals — копить времена ответов для TakeArrivals.
	Arrivals bool
}

// Request — один ответ шага. At — момент отправки от начала нагрузки; Intended — от запланированного момента
// (у первого шага с ожиданием слота), Actual — от отправки. Reason — причина неуспеха для `failures`
// («503», «check», «timeout», «no_response»); пусто — код статуса.
type Request struct {
	Stage    int
	Step     int
	Workflow string
	At       time.Duration
	// SentAt — момент отправки от начала нагрузки (для потоков и сессий At — конец ради slostop).
	SentAt   time.Duration
	Intended time.Duration
	Actual   time.Duration
	Status   int
	Failed   bool
	Reason   string
	// OutputLimit — шаг провален на output больше предела.
	OutputLimit *OutputLimit
	Timing      httpc.Timing
	TraceID     [16]byte
	Sampled     bool
	// Stream и WS — итог потока SSE или сессии WebSocket; Cache — какой кеш отдал ответ, CacheMiss или "" (признаков
	// кеша нет).
	Stream *session.StreamResult
	WS     *session.WSResult
	Cache  string
	// Sent — запрос отмечен RecordSent: окно SLO ждало этот ответ.
	Sent bool
	// BytesIn — прочитано байт тела ответа (до лимита тела).
	BytesIn int64
	// Voice — итог голосового шага (voice-agents): ходы и метрики реплик.
	Voice *media.VoiceResult
}

// timing — гистограммы разбивки времени. dns/connect/tls/dial пишутся только на новых соединениях.
type timing struct {
	newConns                int64
	dns, connect, tls, dial histogram.Histogram
	wait, receive           histogram.Histogram
}

func (t *timing) record(x *httpc.Timing) {
	if !x.Reused {
		t.newConns++
		t.dns.Record(histogram.Micros(x.DNS))
		t.connect.Record(histogram.Micros(x.Connect))
		t.tls.Record(histogram.Micros(x.TLS))
		t.dial.Record(histogram.Micros(x.DNS + x.Connect + x.TLS))
	}
	t.wait.Record(histogram.Micros(x.TTFB))
	t.receive.Record(histogram.Micros(x.Download))
}

func (t *timing) merge(o *timing) {
	t.newConns += o.newConns
	t.dns.Merge(&o.dns)
	t.connect.Merge(&o.connect)
	t.tls.Merge(&o.tls)
	t.dial.Merge(&o.dial)
	t.wait.Merge(&o.wait)
	t.receive.Merge(&o.receive)
}

type stat struct {
	requests, failed int64
	bytesIn          int64
	actual, intended histogram.Histogram
	errActual        histogram.Histogram
	timing           timing
	reasons          map[string]int64
	outputLimit      *OutputLimit // самый большой output, не влезший в предел
	slow             []exemplar   // по убыванию времени
}

type exemplar struct {
	seq  int64
	kind string
	r    Request
}

type second struct {
	sent, failed       int64
	actual             histogram.Histogram
	dispatch, slotWait histogram.Histogram
	inFlight           int64
	inFlightAvg        *float64
	lateTicks          int64 // тиков с задержкой отправки больше InvalidSecondMs
	self               *SelfSample
}

// Collector копит учёт прогона. Методы потокобезопасны.
type Collector struct {
	mu        sync.Mutex
	cfg       Config
	seq       int64
	all       histogram.Histogram
	errAll    histogram.Histogram
	arrivals  histogram.Histogram // ответы с прошлого TakeArrivals
	bytesIn   int64
	statuses  map[string]int64
	steps     []stat
	stages    []stat
	stepStage [][]stat
	stageIter []int64
	errors    [][]exemplar
	seconds   []second
	slo       *sloEval
	x         extra
	ser       series
	g         game
	set       int // ступеней, назначенных поиском (SetStage); 0 — без поиска
}

// New готовит учёт под план.
func New(cfg Config) *Collector {
	c := &Collector{
		cfg: cfg, statuses: map[string]int64{},
		steps: make([]stat, len(cfg.Steps)), stages: make([]stat, len(cfg.Stages)),
		stepStage: make([][]stat, len(cfg.Steps)), stageIter: make([]int64, len(cfg.Stages)),
		errors: make([][]exemplar, len(cfg.Steps)),
		slo:    newSloEval(cfg.Stop, cfg.Stages, cfg.RequestTimeout),
	}
	for i := range c.stepStage {
		c.stepStage[i] = make([]stat, len(cfg.Stages))
	}
	c.x.init(&c.cfg)
	c.ser.init(&c.cfg)
	c.g.init()
	return c
}

func (c *Collector) sec(at time.Duration) *second {
	i := max(int(at/time.Second), 0)
	if i >= len(c.seconds) {
		c.seconds = append(c.seconds, make([]second, i-len(c.seconds)+1)...)
	}
	return &c.seconds[i]
}

// Record учитывает ответ. Шаг или ступень вне плана игнорируются.
func (c *Collector) Record(r Request) {
	if r.Step < 0 || r.Step >= len(c.steps) || r.Stage < 0 || r.Stage >= len(c.stages) {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.seq++
	ex := exemplar{seq: c.seq, kind: "slow", r: r}
	us := histogram.Micros(r.Actual)
	c.all.Record(us)
	if r.Failed {
		c.errAll.Record(us)
	}
	c.bytesIn += r.BytesIn
	c.statuses[strconv.Itoa(r.Status)]++
	step, stage, inStage := &c.steps[r.Step], &c.stages[r.Stage], &c.stepStage[r.Step][r.Stage]
	step.add(&r)
	step.intended.Record(histogram.Micros(r.Intended))
	step.addTiming(&r)
	step.addReason(&r)
	step.addSlow(ex, slowPerStep)
	stage.add(&r)
	stage.addTiming(&r)
	inStage.add(&r)
	if r.Step == 0 {
		inStage.intended.Record(histogram.Micros(r.Intended)) // внутри ступени intended сводки — только у первого шага
	}
	inStage.addSlow(ex, slowPerStepStage)
	if r.Failed && len(c.errors[r.Step]) < errorsPerStep {
		ex.kind = "error"
		c.errors[r.Step] = append(c.errors[r.Step], ex)
	}
	s := c.sec(r.At)
	s.sent++
	if r.Failed {
		s.failed++
	}
	s.actual.Record(us)
	if c.cfg.Arrivals {
		c.arrivals.Record(us)
	}
	c.ser.record(r.Step, max(int(r.At/time.Second), 0), us, r.Failed)
	c.slo.record(r.Stage, r.At, c.cfg.Steps[r.Step].Name, &r)
	c.x.record(&r)
}

// RecordSent — запрос шага step ступени stage отправляется сейчас; возвращает момент отправки (от start, начала
// нагрузки), его же ответ несёт в Request.At с Sent. Окно SLO ждёт ответы своих запросов. Момент берётся под
// замком учёта: окна закрываются по секунде, которая не позже часов в этот момент, поэтому запрос не попадёт в уже
// проверенное окно (иначе тик между time.Now и учётом отправки проверил бы окно без него). Сессии WebSocket и
// потоки сюда не идут — они учитываются по концу.
func (c *Collector) RecordSent(stage int, start time.Time, step int, workflow string) time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now()
	if step >= 0 && step < len(c.cfg.Steps) {
		c.slo.sent(stage, now.Sub(start), c.cfg.Steps[step].Name, workflow, 1)
	}
	return now
}

// RecordUnanswered — запрос, отмеченный RecordSent в момент at, так и не получил ответа: прогон остановлен.
func (c *Collector) RecordUnanswered(stage int, at time.Duration, step int, workflow string) {
	if step < 0 || step >= len(c.cfg.Steps) {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.slo.sent(stage, at, c.cfg.Steps[step].Name, workflow, -1)
}

// SetHoldRamp — ступень i — разгон перед полкой нужной длины: окна стоп-условия её не судят.
func (c *Collector) SetHoldRamp(i int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if i >= 0 && i < len(c.cfg.Stages) {
		c.cfg.Stages[i].HoldRamp = true
	}
}

// add — счётчики и время ответа: общее у шага, ступени и шага внутри ступени.
func (s *stat) add(r *Request) {
	s.requests++
	s.bytesIn += r.BytesIn
	s.actual.Record(histogram.Micros(r.Actual))
	if r.Failed {
		s.failed++
		s.errActual.Record(histogram.Micros(r.Actual))
	}
}

// addTiming — разбивка времени обычного запроса: шаг за прогон и ступень.
func (s *stat) addTiming(r *Request) {
	if r.Timing.GotConn && r.Stream == nil && r.WS == nil {
		s.timing.record(&r.Timing)
	}
}

// addReason — причина провала: только шаг за прогон.
func (s *stat) addReason(r *Request) {
	if !r.Failed {
		return
	}
	reason := r.Reason
	if reason == "" {
		reason = strconv.Itoa(r.Status)
	}
	if s.reasons == nil {
		s.reasons = map[string]int64{}
	}
	if _, ok := s.reasons[reason]; ok || len(s.reasons) < maxReasons-1 {
		s.reasons[reason]++
	} else {
		s.reasons["other"]++
	}
	if l := r.OutputLimit; l != nil && (s.outputLimit == nil || l.Bytes > s.outputLimit.Bytes) {
		s.outputLimit = l
	}
}

// addSlow держит keepSlow самых медленных ответов.
func (s *stat) addSlow(ex exemplar, keepSlow int) {
	r := &ex.r
	if len(s.slow) == keepSlow && s.slow[keepSlow-1].r.Actual >= r.Actual {
		return
	}
	i := sort.Search(len(s.slow), func(i int) bool { return s.slow[i].r.Actual < r.Actual })
	s.slow = append(s.slow, exemplar{})
	copy(s.slow[i+1:], s.slow[i:])
	s.slow[i] = ex
	if len(s.slow) > keepSlow {
		s.slow = s.slow[:keepSlow]
	}
}

// TakeArrivals — времена ответов, пришедших с прошлого вызова (scale 4), для хода прогона из нескольких машин. В счёте
// секунд ответ стоит там, где его отправили, а медленный приходит, когда та секунда уже ушла.
func (c *Collector) TakeArrivals() *Hist {
	c.mu.Lock()
	defer c.mu.Unlock()
	h := encode(&c.arrivals, 4)
	c.arrivals = histogram.Histogram{}
	return h
}

// DispatchP99 — p99 задержки отправки тиков секунды sec, ms; 0 — тиков не было (опоздание генератора для полки).
func (c *Collector) DispatchP99(sec int) float64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	if sec < 0 || sec >= len(c.seconds) || c.seconds[sec].dispatch.Count == 0 {
		return 0
	}
	return quantileMs(&c.seconds[sec].dispatch, 0.99)
}

// CutStage закрывает ступень i в момент end от начала нагрузки (ступень нужной длины): её длительность — до end,
// следующие ступени сдвигаются на столько же раньше. Окна SLO, секунды и таймлайн идут по новым границам.
func (c *Collector) CutStage(i int, end time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	st := c.cfg.Stages
	if i < 0 || i >= len(st) || end >= st[i].Start+st[i].Duration {
		return
	}
	shift := st[i].Start + st[i].Duration - max(end, st[i].Start)
	st[i].Duration -= shift
	for j := i + 1; j < len(st); j++ {
		st[j].Start -= shift
	}
}

// SetStage задаёт начало ступени i от старта нагрузки и её частоту, когда их назначил поиск ёмкости.
func (c *Collector) SetStage(i int, start time.Duration, rps float64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if i >= 0 && i < len(c.cfg.Stages) {
		st := &c.cfg.Stages[i]
		st.Start, st.StartRPS, st.TargetRPS = start, rps, rps
		c.set = max(c.set, i+1)
	}
}

// Stages — ступени с их границами на сейчас (после CutStage и SetStage): span ступеней в OTLP.
func (c *Collector) Stages() []Stage {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]Stage(nil), c.cfg.Stages...)
}

// RecordTick учитывает тик диспетчера в таймлайне: задержку отправки (без ожидания слота), ожидание слота и
// число итераций в полёте после отправки.
func (c *Collector) RecordTick(at, dispatchDelay, slotWait time.Duration, inFlight int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	s := c.sec(at)
	s.dispatch.Record(histogram.Micros(dispatchDelay))
	if histogram.Micros(dispatchDelay) > InvalidSecondMs*1000 {
		s.lateTicks++
	}
	if slotWait > 0 {
		s.slotWait.Record(histogram.Micros(slotWait))
	}
	s.inFlight = max(s.inFlight, inFlight)
}

// RecordIteration учитывает завершённую итерацию ступени (`business_operations`).
func (c *Collector) RecordIteration(stage int) {
	if stage < 0 || stage >= len(c.stages) {
		return
	}
	c.mu.Lock()
	c.stageIter[stage]++
	c.mu.Unlock()
}

// RecordSecond кладёт самоконтроль секунды sec (от начала нагрузки) и закрывает окна SLO. inFlight — итераций
// в полёте на момент замера: сессии держатся и после конца отправки, когда тиков уже нет.
func (c *Collector) RecordSecond(sec int, s SelfSample, inFlight int64, inFlightAvg ...float64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	pt := c.sec(time.Duration(sec) * time.Second)
	pt.self = &s
	pt.inFlight = max(pt.inFlight, inFlight)
	if len(inFlightAvg) > 0 {
		pt.inFlightAvg = ptr(inFlightAvg[0])
	}
	c.slo.close(time.Duration(sec+1) * time.Second)
}

// Progress — для снимка Worker: запросов и ошибок с начала нагрузки и p99 ответов последних recent секунд
// (до секунды sec, не включая её; 0 — ответов в них не было). Точку хода Worker считает разницей
// накопленных счётчиков двух снимков, поэтому пропущенный снимок не теряет запросов.
func (c *Collector) Progress(sec, recent int) (sent, failed int64, p99Ms float64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var window histogram.Histogram
	for i := range c.seconds {
		sent += c.seconds[i].sent
		failed += c.seconds[i].failed
		if i >= sec-recent && i < sec {
			window.Merge(&c.seconds[i].actual)
		}
	}
	if window.Count > 0 {
		p99Ms = quantileMs(&window, 0.99)
	}
	return sent, failed, p99Ms
}

// SloStop — нарушенное условие остановки, если было: движок останавливает прогон.
func (c *Collector) SloStop() *SloStop {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.slo == nil {
		return nil
	}
	return c.slo.stop
}

// SkipSLOStage — ранний unstable на полке лестницы: её окна SLO больше не судят (штатная остановка без slo_stop).
func (c *Collector) SkipSLOStage(stage int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.slo != nil {
		c.slo.skipStage(stage)
	}
}

// Scales — масштабы гистограмм и пределы списков. Не помещается в MaxBytes — Build спускается по лестнице.
type Scales struct {
	Run, Stage, StepStage int
	Exemplars, Timeline   int
	Reasons               int
	NoSeries              bool // ряды timeline опущены: первый шаг лестницы
	TimingHist            int  // масштаб гистограмм фаз; -1 — опущены
	TimelineHist          int  // масштаб гистограмм точек timeline; -1 — опущены
	WorkflowHist          int  // масштаб гистограмм длительности workflow; -1 — опущены
	StageRows             stageRows
}

// stageRows — что остаётся от шагов внутри ступени в большом плане. Операции из SLO уходят последними: по их
// гистограммам судят ступень.
type stageRows int

const (
	allRows     stageRows = iota
	sloHists              // гистограммы — только у операций из SLO
	sloRowsOnly           // и строки — только у них
)

// DefaultScales — бюджет движка: итог, ступени и шаги за прогон — 7, шаг внутри ступени — 4; 600 примеров,
// 300 точек таймлайна, 32 причины ошибок шага; гистограммы фаз — 3, таймлайна — 3, workflow — 4.
var DefaultScales = Scales{Run: 7, Stage: 7, StepStage: 4, Exemplars: maxExemplars, Timeline: maxTimeline, Reasons: maxReasons, TimingHist: 3, TimelineHist: 3, WorkflowHist: 4}

// ladder — следующий шаг вниз: шаг внутри ступени до 3, затем ступени до 6, дальше масштабы по одному до 0;
// потом примеры (600 → 0 по 100), точки таймлайна (300 → 100), причины ошибок (32 → 1, всё в «other»),
// гистограммы, а затем и строки шагов внутри ступени вне SLO, и последним — гистограммы операций из SLO.
func (s Scales) ladder() (Scales, bool) {
	switch {
	case !s.NoSeries:
		s.NoSeries = true // ряды нужны только графикам: уходят первыми (live-series)
	case s.TimingHist >= 0:
		s.TimingHist = -1 // гистограммы фаз — до гистограмм таймлайна
	case s.TimelineHist > 2:
		s.TimelineHist = 2
	case s.TimelineHist >= 0:
		s.TimelineHist = -1
	case s.WorkflowHist > 3:
		s.WorkflowHist = 3
	case s.WorkflowHist >= 0:
		s.WorkflowHist = -1
	case s.StepStage > 3:
		s.StepStage--
	case s.Stage > 6:
		s.Stage--
	case s.Run > s.Stage && s.Run > 0:
		s.Run--
	case s.StepStage > 0:
		s.StepStage--
	case s.Stage > 0:
		s.Stage--
	case s.Run > 0:
		s.Run--
	case s.Exemplars > 0:
		s.Exemplars = max(s.Exemplars-100, 0)
	case s.Timeline > 100:
		s.Timeline = max(s.Timeline-100, 100)
	case s.Reasons > 1:
		s.Reasons = max(s.Reasons/4, 1)
	case s.StageRows < sloRowsOnly:
		s.StageRows++
	case s.StepStage >= 0:
		s.StepStage = -1 // гистограммы шагов внутри ступени опускаются (поле необязательно)
	default:
		return s, false
	}
	return s, true
}

// ErrTooLarge — сводка не помещается в MaxBytes даже на самых грубых масштабах и без примеров.
var ErrTooLarge = errors.New("summary exceeds size limit")

// Build собирает сводку и её JSON. stats — учёт диспетчера по ступеням (в порядке плана), duration —
// длительность нагрузки.
func (c *Collector) Build(stats []dispatch.StageStats, duration time.Duration) (*Summary, []byte, error) {
	return c.BuildWithin(stats, duration, MaxBytes)
}

// BuildWithin — Build с другим пределом размера: раннер оставляет место своим блокам (поиск, полки, otlp).
func (c *Collector) BuildWithin(stats []dispatch.StageStats, duration time.Duration, limit int) (*Summary, []byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.slo.finish()
	for sc := DefaultScales; ; {
		s := c.build(stats, duration, sc)
		b, err := json.Marshal(s)
		if err != nil {
			return nil, nil, err
		}
		if len(b) <= limit {
			return s, b, nil
		}
		next, ok := sc.ladder()
		if !ok {
			return nil, nil, ErrTooLarge
		}
		sc = next
	}
}

func (c *Collector) build(stats []dispatch.StageStats, duration time.Duration, sc Scales) *Summary {
	durS := duration.Seconds()
	s := &Summary{
		Schema: Schema, Precision: "exact", CapabilitiesUsed: c.cfg.Capabilities,
		Requests: int64(c.all.Count), DurationS: r3(durS),
		LatencyMs: Latency{
			Min: r3(c.all.Min / 1000), Med: quantileMs(&c.all, 0.5), P90: quantileMs(&c.all, 0.9),
			P95: quantileMs(&c.all, 0.95), P99: quantileMs(&c.all, 0.99), Max: r3(c.all.Max / 1000),
		},
		Statuses:    capCounts(c.statuses, maxStatuses),
		LatencyHist: encode(&c.all, sc.Run),
	}
	if c.all.Count > 0 {
		s.LatencyMs.Avg = r3(c.all.Sum / float64(c.all.Count) / 1000)
	}
	if durS > 0 {
		s.RPSActual = r3(float64(c.all.Count) / durS)
	}
	var failed, iterations int64
	for i, st := range c.steps {
		failed += st.failed
		step := c.cfg.Steps[i]
		op := Operation{
			Operation: step.Name, Method: step.Method, Path: step.Path, Requests: st.requests,
			LatencyMs:    triple(&st.actual),
			LatencyHist:  encode(&st.actual, sc.Run),
			IntendedHist: encode(&st.intended, sc.Run),
			TimingMs:     timingOf(&st.timing),
			TimingHist:   timingHistOf(&st.timing, sc.TimingHist),
			NewConns:     ptr(st.timing.newConns),
			BytesIn:      st.bytesIn,
			Stream:       c.x.stepStreams[i].buildOp(sc.Run),
		}
		if st.failed > 0 {
			op.ErrLatencyHist = encode(&st.errActual, sc.Run)
		}
		s.Operations = append(s.Operations, op)
		if st.failed > 0 {
			s.Failures = append(s.Failures, StepFailures{
				Operation: step.Name, Method: step.Method, Path: step.Path,
				Requests: st.requests, Failed: st.failed, Reasons: capCounts(st.reasons, sc.Reasons),
				OutputLimit: st.outputLimit,
			})
		}
	}
	if s.Requests > 0 {
		s.FailedRate = float64(failed) / float64(s.Requests)
	}
	var rootTiming timing
	for i := range c.steps {
		rootTiming.merge(&c.steps[i].timing)
	}
	s.TimingMs = timingOf(&rootTiming)
	s.TimingHist = timingHistOf(&rootTiming, sc.TimingHist)
	s.NewConns = ptr(rootTiming.newConns)
	if c.bytesIn > 0 {
		s.BytesIn = c.bytesIn
	}
	if failed > 0 {
		s.ErrLatencyHist = encode(&c.errAll, sc.Run)
	}
	judged := c.judgedSteps()
	stageInvalid, lateness := c.stageInvalid()
	var planned int64
	for i, st := range c.stages {
		cfg := c.cfg.Stages[i]
		out := StageSummary{
			ID: cfg.ID, DurationS: r3(cfg.Duration.Seconds()), StartRPS: cfg.StartRPS, TargetRPS: cfg.TargetRPS,
			Requests: st.requests, BusinessOperations: c.stageIter[i],
			LatencyMs:   triple(&st.actual),
			LatencyHist: encode(&st.actual, sc.Stage),
			TimingMs:    timingOf(&st.timing),
			TimingHist:  timingHistOf(&st.timing, sc.TimingHist),
			NewConns:    ptr(st.timing.newConns),
			BytesIn:     st.bytesIn,
			Seconds:     stageInvalid[i][0], InvalidSeconds: stageInvalid[i][1],
		}
		if st.failed > 0 {
			out.ErrLatencyHist = encode(&st.errActual, sc.Stage)
		}
		if stageInvalid[i][1] > 0 {
			out.LatenessMs = ptr(r3(lateness[i]))
		}
		iterations += c.stageIter[i]
		if st.requests > 0 {
			out.FailedRate = float64(st.failed) / float64(st.requests)
		}
		if i < len(stats) {
			d := stats[i]
			out.Planned, out.UnsentDispatch, out.UnsentSlot = ptr(d.Planned), ptr(d.UnsentDispatch), ptr(d.UnsentSlot)
			out.DispatchDelayP99Ms, out.SlotWaitP99Ms = ptr(quantileMs(&d.DispatchDelay, 0.99)), ptr(quantileMs(&d.SlotWait, 0.99))
			planned += d.Planned
			s.UnsentDispatch += d.UnsentDispatch
			s.UnsentSlot += d.UnsentSlot
			out.Unreliable = StageUnreliable(out.Seconds, out.InvalidSeconds, d.Planned, d.UnsentDispatch)
		}
		for j := range c.steps {
			scale := sc.StepStage
			if sc.StageRows != allRows && !judged[j] {
				if sc.StageRows == sloRowsOnly {
					continue
				}
				scale = -1
			}
			ss := &c.stepStage[j][i]
			stStream := c.x.stepStageStreams[j][i].build(scale)
			replies := c.x.stepStageReplies[j][i].build(scale)
			if ss.requests == 0 && stStream == nil && replies == nil {
				continue
			}
			step := StageStep{
				Operation: c.cfg.Steps[j].Name, Requests: ss.requests, Failed: ss.failed,
				LatencyMs:   MedP95{Med: quantileMs(&ss.actual, 0.5), P95: quantileMs(&ss.actual, 0.95)},
				LatencyHist: encode(&ss.actual, scale),
				BytesIn:     ss.bytesIn,
				Stream:      stStream,
				Websocket:   replies,
			}
			if j == 0 {
				step.IntendedHist = encode(&ss.intended, scale)
			}
			out.Steps = append(out.Steps, step)
		}
		s.Stages = append(s.Stages, out)
	}
	if len(stats) > 0 {
		s.Planned = ptr(planned)
	}
	if iterations > 0 {
		s.BusinessOperations = ptr(iterations)
	}
	s.Timeline, s.Generator = c.timeline(stats, sc.Timeline, sc.TimelineHist)
	if !sc.NoSeries {
		s.TimelineSeries = c.ser.timeline(s.Timeline, c.cfg.Steps)
	}
	// Ряды игры (game-series): комнаты, участники, ходы, сообщения и общий p95 остаются всегда, p95 по ходам уходит
	// с рядами операций на первом шаге лестницы.
	if moves := c.g.timeline(s.Timeline); moves != nil && !sc.NoSeries {
		if s.TimelineSeries == nil {
			s.TimelineSeries = &TimelineSeries{Workflows: []string{}, Operations: []string{}}
		}
		s.TimelineSeries.Moves = moves
	} else if moves != nil {
		for i := range s.Timeline {
			s.Timeline[i].MoveP95Ms = nil
		}
	}
	s.Exemplars = c.exemplars(sc.Exemplars)
	if c.slo != nil {
		s.SloStop = c.slo.stop
	}
	c.buildExtra(s, sc)
	return s
}

// judgedSteps — шаги, чьи операции названы в условиях SLO.
func (c *Collector) judgedSteps() []bool {
	out := make([]bool, len(c.cfg.Steps))
	for i, step := range c.cfg.Steps {
		out[i] = slices.ContainsFunc(c.cfg.SLO, func(cond StopCondition) bool { return slices.Contains(cond.Operations, step.Name) })
	}
	return out
}

func ptr[T any](v T) *T { return &v }

func triple(h *histogram.Histogram) Triple {
	return Triple{Med: quantileMs(h, 0.5), P95: quantileMs(h, 0.95), P99: quantileMs(h, 0.99)}
}

func timingOf(t *timing) *Timing {
	if t.wait.Count == 0 {
		return nil
	}
	mp := func(h *histogram.Histogram) MedP95 { return MedP95{Med: quantileMs(h, 0.5), P95: quantileMs(h, 0.95)} }
	mpPtr := func(h *histogram.Histogram) *MedP95 {
		v := mp(h)
		return &v
	}
	out := &Timing{Wait: mp(&t.wait), Receive: mp(&t.receive)}
	if t.newConns > 0 {
		out.DNS = mpPtr(&t.dns)
		out.Connect = mpPtr(&t.connect)
		out.TLS = mpPtr(&t.tls)
		out.Dial = mpPtr(&t.dial)
	}
	return out
}

func timingHistOf(t *timing, scale int) *TimingHist {
	if scale < 0 || t.wait.Count == 0 {
		return nil
	}
	out := &TimingHist{}
	if t.wait.Count > 0 {
		out.Wait = encode(&t.wait, scale)
	}
	if t.receive.Count > 0 {
		out.Receive = encode(&t.receive, scale)
	}
	if t.newConns > 0 {
		out.Dial = encode(&t.dial, scale)
	}
	if out.Dial == nil && out.Wait == nil && out.Receive == nil {
		return nil
	}
	return out
}

// capCounts держит не больше limit ключей: редкие складываются в «other».
func capCounts(m map[string]int64, limit int) map[string]int64 {
	if len(m) <= limit {
		return m
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return m[keys[i]] > m[keys[j]] || (m[keys[i]] == m[keys[j]] && keys[i] < keys[j]) })
	out := map[string]int64{}
	for i, k := range keys {
		if i < limit-1 {
			out[k] = m[k]
		} else {
			out["other"] += m[k]
		}
	}
	return out
}

// stageInvalid — по ступени: секунд с самоконтролем и недостоверных из них. Секунды после конца последней
// ступени (хвост ответов) ни одной ступени не засчитываются.
func (c *Collector) stageInvalid() ([][2]int64, []float64) {
	out := make([][2]int64, len(c.cfg.Stages))
	late := make([]float64, len(c.cfg.Stages))
	if len(c.cfg.Stages) == 0 {
		return out, late
	}
	last := c.cfg.Stages[len(c.cfg.Stages)-1]
	if c.set > 0 {
		last = c.cfg.Stages[c.set-1] // поиск: ступени после последней назначенной не начинались
	}
	invalid := c.invalidSeconds()
	for i, s := range c.seconds {
		if s.self == nil || time.Duration(i)*time.Second >= last.Start+last.Duration {
			continue
		}
		st := stageAt(c.cfg.Stages, time.Duration(i)*time.Second)
		if time.Duration(i)*time.Second < c.cfg.Stages[st].Start {
			continue // пауза между ступенями (поиск): ни одной ступени
		}
		out[st][0]++
		if invalid[i] {
			out[st][1]++
			late[st] = max(late[st], s.self.SchedP99Ms, quantileMs(&s.dispatch, 0.99))
		}
	}
	return out, late
}

// invalidSeconds — недостоверна ли секунда (только секунды с самоконтролем): p99 планировщика больше 5 ms, или
// её окно тиков опоздало. Окно — секунды одной ступени подряд, пока тиков меньше DispatchWindowTicks, но не
// длиннее DispatchWindowSeconds; окна идут встык. Полное окно опоздало, если p99 его задержки отправки больше
// 5 ms; неполное (конец ступени, очень малая частота) — если тиков позже 5 ms в нём хотя бы два. В опоздавшем окне
// недостоверны секунды с тиком позже 5 ms: секунду со 100+ тиками это судит как прежде, а один поздний тик из 22
// в секунду недостоверной её не делает.
func (c *Collector) invalidSeconds() []bool {
	out := make([]bool, len(c.seconds))
	stage := func(i int) int { return stageAt(c.cfg.Stages, time.Duration(i)*time.Second) }
	for i := 0; i < len(c.seconds); {
		var window histogram.Histogram
		var lateTicks int64
		j := i
		for j < len(c.seconds) && j-i < DispatchWindowSeconds && window.Count < DispatchWindowTicks && stage(j) == stage(i) {
			window.Merge(&c.seconds[j].dispatch)
			lateTicks += c.seconds[j].lateTicks
			j++
		}
		late := lateTicks >= 2
		if window.Count >= DispatchWindowTicks {
			late = quantileMs(&window, 0.99) > InvalidSecondMs
		}
		for k := i; k < j; k++ {
			s := &c.seconds[k]
			if s.self == nil {
				continue
			}
			out[k] = s.self.SchedP99Ms > InvalidSecondMs || (late && s.lateTicks > 0)
		}
		i = j
	}
	return out
}

// timeline ужимает посекундный учёт до 300 точек (интервал ceil(секунд / 300)) и считает поле generator.
func (c *Collector) timeline(stats []dispatch.StageStats, limit int, histScales ...int) ([]TimelinePoint, *GeneratorHealth) {
	histScale := -1
	if len(histScales) > 0 {
		histScale = histScales[0]
	}
	n := len(c.seconds)
	if n == 0 {
		return nil, nil
	}
	step := (n + limit - 1) / limit
	var points []TimelinePoint
	var health GeneratorHealth
	var sampled bool
	invalidAt := c.invalidSeconds()
	for t := 0; t < n; t += step {
		var p second
		var invalid int64
		hasSelf := false
		var inFlightAvgSum float64
		var inFlightAvgN int64
		end := min(t+step, n)
		for i, s := range c.seconds[t:end] {
			p.sent += s.sent
			p.failed += s.failed
			p.actual.Merge(&s.actual)
			p.dispatch.Merge(&s.dispatch)
			p.slotWait.Merge(&s.slotWait)
			p.inFlight = max(p.inFlight, s.inFlight)
			if s.inFlightAvg != nil {
				inFlightAvgSum += *s.inFlightAvg
				inFlightAvgN++
			}
			if s.self != nil {
				hasSelf, sampled = true, true
				if invalidAt[t+i] {
					invalid++
				}
				health.SchedP99MaxMs = max(health.SchedP99MaxMs, s.self.SchedP99Ms)
				health.CPUPctMax = max(health.CPUPctMax, s.self.CPUPct)
				health.RSSMaxMB = max(health.RSSMaxMB, s.self.RSSMB)
			}
		}
		secs := float64(end - t)
		pt := TimelinePoint{
			TS: float64(t), Seconds: secs, Sent: p.sent, Failed: p.failed, RPS: r3(float64(p.sent) / secs),
			MedMs: quantileMs(&p.actual, 0.5), P99Ms: quantileMs(&p.actual, 0.99), InFlight: p.inFlight,
			LatencyHist: encode(&p.actual, histScale),
		}
		if inFlightAvgN > 0 {
			pt.InFlightAvg = ptr(r2(inFlightAvgSum / float64(inFlightAvgN)))
		}
		if p.dispatch.Count > 0 {
			pt.DispatchDelayP99Ms = ptr(quantileMs(&p.dispatch, 0.99))
		}
		if p.slotWait.Count > 0 {
			pt.SlotWaitP99Ms = ptr(quantileMs(&p.slotWait, 0.99))
		}
		if hasSelf {
			pt.InvalidSeconds = ptr(invalid)
			health.InvalidSeconds += invalid
		}
		points = append(points, pt)
	}
	if !sampled {
		return points, nil
	}
	var lag histogram.Histogram
	for i := range stats {
		lag.Merge(&stats[i].DispatchDelay)
	}
	health.LagP99Ms = quantileMs(&lag, 0.99)
	return points, &health
}

// exemplars собирает примеры: 10 медленных и 10 первых ошибок на шаг за прогон, 2 медленных на шаг и ступень,
// без повторов. Больше 600 — отбрасываются самые быстрые.
func (c *Collector) exemplars(limit int) []Exemplar {
	seen := map[int64]bool{}
	var all []exemplar
	add := func(list []exemplar) {
		for _, e := range list {
			if !seen[e.seq] {
				seen[e.seq] = true
				all = append(all, e)
			}
		}
	}
	for i := range c.steps {
		add(c.errors[i])
		add(c.steps[i].slow)
		for j := range c.stepStage[i] {
			add(c.stepStage[i][j].slow)
		}
	}
	if len(all) > limit {
		sort.SliceStable(all, func(i, j int) bool { return all[i].r.Actual > all[j].r.Actual })
		all = all[:limit]
	}
	sort.SliceStable(all, func(i, j int) bool { return all[i].seq < all[j].seq })
	out := make([]Exemplar, 0, len(all))
	for _, e := range all {
		r := e.r
		x := Exemplar{
			Kind: e.kind, Operation: c.cfg.Steps[r.Step].Name, StageID: c.cfg.Stages[r.Stage].ID,
			AtS: r3(max(r.At, 0).Seconds()), Status: min(max(r.Status, 0), 999), Ms: r3(float64(r.Actual) / 1e6),
			TraceID: hex.EncodeToString(r.TraceID[:]), Sampled: r.Sampled,
		}
		t := r.Timing
		x.TimingMs = &ExemplarTiming{
			DNS: msOpt(t.DNS), Connect: msOpt(t.Connect), TLS: msOpt(t.TLS), Wait: msOpt(t.TTFB), Receive: msOpt(t.Download),
		}
		out = append(out, x)
	}
	return out
}

// msOpt — миллисекунды или nil у нуля (поле опускается).
func msOpt(d time.Duration) *float64 {
	if d <= 0 {
		return nil
	}
	return ptr(r3(float64(d) / 1e6))
}
