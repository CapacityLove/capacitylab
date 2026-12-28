package runner

import (
	"fmt"
	"math"
	"slices"
	"sync"
	"time"

	"capacitylab.dev/engine/internal/dispatch"
	"capacitylab.dev/engine/internal/histogram"
	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/session"
	"capacitylab.dev/engine/internal/summary"
	"capacitylab.dev/engine/internal/verdict"
)

// Ступень нужной длины (design.md, «Возможности движка: ступень нужной длины»). Полка (постоянная частота) идёт не дольше
// своей длительности в плане (hold.max) и закрывается раньше, как только вердикт определён:
//   - первые holdTransition — переход, в вердикт не входят;
//   - раз в секунду — вердикт verdict.Stage по ответам после перехода (как отчёт, по SLO из stopConditions);
//   - fail по SLO (без `workflows`) — сразу, и прогон останавливается по slo_stop на этой ступени; pass — с hold.min, при минимуме ответов и трёх последних окнах (≥ 5 s и ≥ 50 ответов)
//     в полосе от их среднего: по p95 ±max(10%, пол), по пропускной способности ±10%; «не довёз» — с hold.min;
//   - иначе до hold.max, где pass без стабильности — «не определено (нестабильна)».
// Закрытие сдвигает следующие фазы (dispatch.Cuts) и границы ступеней сводки (summary.Collector.CutStage).

const (
	holdTransition = 5 * time.Second
	holdWindow     = 5 * time.Second
	holdWindowN    = 50
	holdBand       = 0.10
	holdWindows    = 3
	holdShortest   = holdTransition + holdWindows*holdWindow
	// Пол полосы p95 — 1% самого жёсткого порога задержки, не меньше 1 ms (design.md, «Быстрая шумная цель»).
	holdFloorShare = 0.01
)

// Исходы ступени нужной длины (`adaptive_hold.end` сводки).
const (
	holdPass         = "pass"
	holdFail         = "fail"
	holdNotDelivered = "not_delivered"
	holdUnstable     = "unstable"
	holdMax          = "hold_max"
	holdStopped      = "stopped"
)

type holdWin struct{ p95, rps, inFlightAvg float64 }

type holdLiveSecond struct {
	sent, answered, inFlightAvg float64
	invalid                     int64
}

// holdStage — учёт одной полки после перехода: замеры текущей секунды (now) и всё, что уже рассужено.
type holdStage struct {
	index int
	id    string
	rate  float64
	max   time.Duration
	start time.Time // ноль — тиков ещё не было
	end   string    // "" — открыта
	cut   bool      // границу уже поставила команда координатора

	now              *stageEvidence
	nextStreamID     uint64
	pending          []map[uint64]time.Time // шаг → id открытого потока → момент отправки
	waiting          []map[time.Time]int64  // шаг → момент отправки → ходов WebSocket, ждущих ответа
	late             map[int64]int64        // секунда ступени → тиков с задержкой отправки > 5 ms
	sentBySecond     map[int64]int64
	answeredBySecond map[int64]int64
	anyAnswer        bool
	ownLateness      float64 // наибольшее опоздание этой машины в недостоверных секундах, ms

	total                               holdStep
	steps                               []holdStep
	planned, unsentDispatch, unsentSlot int64
	started, lost                       int64
	invalid                             int64
	lateness                            float64 // наибольшее опоздание генератора в недостоверных секундах, ms
	win                                 histogram.Histogram
	winFrom                             time.Duration
	winInFlightSum                      float64
	winInFlightN                        int64
	windows                             []holdWin
	buildup                             *job.QueueBuildup
	unstableReason                      string
	liveRing                            []holdLiveSecond
	answered                            bool
}

// holdRole — кто судит полки прогона.
type holdRole int

const (
	holdAlone  holdRole = iota // одна машина: судит и закрывает сама
	holdLeads                  // ведущая часть: судит по замерам всех частей, а закрывает команда координатора
	holdFollow                 // остальные части: шлют замеры и исполняют команды
)

// hold — контроллер ступеней нужной длины прогона; nil — план без adaptiveHold.
type hold struct {
	mu               sync.Mutex
	min              time.Duration
	maxFirstBound    time.Duration // наибольший порог первого события, текста, инструмента и ответа (защита раннего pass)
	conds            []summary.StopCondition
	minN             int64
	floor            float64      // пол полосы p95 окон, µs
	hasStream        bool         // в плане есть потоковые шаги нагрузочных workflow
	hasWebsocket     bool         // в плане есть WebSocket-шаги нагрузочных workflow
	hasStreamReply   bool         // в плане есть двухканальные потоковые шаги с commands[].reply
	sloPercentile    int          // перцентиль самого жёсткого общего HTTP latency-SLO
	sloLatencyMs     float64      // его порог, мс
	maxPauseS        float64      // наибольшая сумма beforeSeconds+afterSeconds нагрузочного workflow
	stopGraceful     func()       // штатная остановка лестницы без SelfStop (ранний unstable)
	streamSteps      []bool       // по индексу шага: потоковый шаг нагрузочного workflow
	streamReplySteps []bool       // по индексу шага: потоковый шаг с commands[].reply
	wsSteps          []bool       // по индексу шага: WebSocket-шаг нагрузочного workflow
	stages           []*holdStage // по индексу ступени; nil — не полка
	byID             map[string]*holdStage
	cuts             *dispatch.Cuts
	col              *summary.Collector
	runStart         time.Time
	stepN            []string
	seriesSteps      []int // шаги рядов снимка: `steps` закрытой полки по ним, в том же порядке
	logf             func(string)
	// halt останавливает прогон (runner.halt): fail полки — остановка по SLO на ней, следующая фаза не начинается.
	halt func(string) bool
	// failed — остановка по fail полки для `slo_stop` сводки; nil — не было.
	failed *summary.SloStop
	// failing — провал полки, на которой прогон остановится: у ведущей части — на общей границе.
	failing *summary.SloStop
	// ended — поиск ёмкости (searchRun.ended): полка закрылась с исходом end и вердиктом v в момент at, fail прогон
	// не останавливает; nil — лестница.
	ended func(i int, end string, v verdict.Outcome, at time.Time)
	// live — закрытые полки для снимка Worker (live.go).
	live []job.LiveStage
	role holdRole
	// order — решение судимой секунды ведущей части: его разошлёт координатор.
	order job.StageOrder
	// ownRow — шаги, которым в кадре части нужна своя строка: их судит SLO с `+"`operations`"+` или показывает ход.
	ownRow []bool
}

// newHold — полки плана, которые закрываются по вердикту: у всех нагрузочных workflow фаза с этим id — постоянная
// частота больше нуля и длиннее перехода. Только открытая модель; доля плана — только у части под координатором.
func newHold(r *runner, slo *summary.StopConditions) (*hold, error) {
	ah := r.plan.AdaptiveHold
	if ah == nil {
		return nil, nil
	}
	if r.seg.partial() && r.role == holdAlone {
		return nil, fmt.Errorf("engine_feature: adaptiveHold runs from one region only")
	}
	flat := map[string]bool{}
	var phaseIDs []map[string]bool // id фаз каждого нагрузочного workflow
	for i := range r.plan.Workflows {
		w := &r.plan.Workflows[i]
		if w.Role == "background" {
			continue
		}
		if w.Arrivals.Kind != "open" {
			return nil, fmt.Errorf("engine_feature: adaptiveHold needs open arrivals, workflow %s has %q", w.ID, w.Arrivals.Kind)
		}
		ids := map[string]bool{}
		phaseIDs = append(phaseIDs, ids)
		for _, ph := range w.Phases {
			ids[ph.ID] = true
			// Короче перехода и трёх окон полка стабильной не станет: она идёт по расписанию.
			ok := ph.StartRateMilli == ph.RateMilli && ph.RateMilli > 0 && ph.DurationSeconds >= int64(holdShortest/time.Second)
			if prev, seen := flat[ph.ID]; seen {
				ok = ok && prev
			}
			flat[ph.ID] = ok
		}
	}
	// Полку закрывают все сценарии разом: у каждого нагрузочного workflow должна быть фаза с её id.
	for id, ok := range flat {
		for _, ids := range phaseIDs {
			if ok && !ids[id] {
				return nil, fmt.Errorf("plan: adaptiveHold: hold %s is not a phase of every load workflow", id)
			}
		}
	}
	h := &hold{min: time.Duration(ah.MinSeconds) * time.Second, stages: make([]*holdStage, len(r.stages)),
		byID: map[string]*holdStage{}, cuts: dispatch.NewCuts(), col: r.col, logf: r.o.Logf, halt: r.halt, role: r.role}
	if slo != nil {
		h.conds = slo.Conditions
	}
	for _, c := range h.conds {
		if c.Workflows != nil || c.Operations != nil {
			continue
		}
		if b, ok := c.Bound(summary.MetricLatency); ok && (h.sloPercentile == 0 || b.MaxMs < h.sloLatencyMs) {
			h.sloPercentile, h.sloLatencyMs = b.Percentile, b.MaxMs
		}
	}
	// Минимум ответов — по всем SLO, и по доле ошибок тоже: errors<1% требует 381, как p99.
	h.minN = int64(verdict.MinAnswers(h.conds))
	var tightest float64 // самый жёсткий порог времени, ms; 0 — нет
	for _, c := range h.conds {
		if c.Workflows != nil {
			continue
		}
		for _, b := range c.Bounds {
			if tightest == 0 || b.MaxMs < tightest {
				tightest = b.MaxMs
			}
			switch b.Metric {
			case summary.MetricFirstEvent, summary.MetricFirstText, summary.MetricFirstTool, summary.MetricReply:
				h.maxFirstBound = max(h.maxFirstBound, b.Limit())
			}
		}
	}
	h.floor = max(1000, holdFloorShare*tightest*1000)
	for _, op := range r.plan.Operations {
		h.stepN = append(h.stepN, op.ID)
	}
	h.streamSteps = make([]bool, len(h.stepN))
	h.streamReplySteps = make([]bool, len(h.stepN))
	h.wsSteps = make([]bool, len(h.stepN))
	for i := range r.plan.Workflows {
		w := &r.plan.Workflows[i]
		if w.Role == "background" {
			continue
		}
		var replyOps map[string]bool
		if r.engine != nil {
			replyOps = r.engine.Scenario(w.ID).StreamReplyOps()
		}
		var pauseS float64
		if w.Program.Program != nil {
			for _, sw := range w.Program.Program.Workflows {
				for _, n := range sw.Steps {
					pauseS += n.Controls.BeforeSeconds + n.Controls.AfterSeconds
					if n.Request != nil && n.Request.Websocket.Set && n.Request.Websocket.V != nil {
						h.hasWebsocket = true
					}
				}
			}
		}
		for _, st := range w.Program.Steps {
			pauseS += clientPauseMaxS(st.Client)
		}
		h.maxPauseS = max(h.maxPauseS, pauseS)
		for _, st := range w.Program.Steps {
			if st.Websocket.Set && st.Websocket.V != nil {
				h.hasWebsocket = true
				if idx, ok := r.stepIndex[st.OperationID]; ok {
					h.wsSteps[idx] = true
				}
			}
			if st.Stream != "" {
				if idx, ok := r.stepIndex[st.OperationID]; ok && idx >= 0 && idx < len(h.streamSteps) {
					h.streamSteps[idx] = true
					h.hasStream = true
					if replyOps[st.OperationID] {
						h.streamReplySteps[idx] = true
						h.hasStreamReply = true
					}
				}
			}
		}
	}
	h.seriesSteps = r.seriesSteps
	h.ownRow = make([]bool, len(h.stepN))
	for j, name := range h.stepN {
		h.ownRow[j] = j == 0 || h.streamSteps[j] || h.wsSteps[j] || slices.Contains(h.seriesSteps, j) ||
			slices.ContainsFunc(h.conds, func(c summary.StopCondition) bool { return slices.Contains(c.Operations, name) })
	}
	for i, st := range r.stages {
		if flat[st.ID] {
			hs := &holdStage{index: i, id: st.ID, rate: st.TargetRPS, max: st.Duration, now: &stageEvidence{}, steps: make([]holdStep, len(h.stepN)),
				pending: make([]map[uint64]time.Time, len(h.stepN)), waiting: make([]map[time.Time]int64, len(h.stepN)), late: map[int64]int64{}, winFrom: holdTransition}
			h.stages[i], h.byID[st.ID] = hs, hs
		}
	}
	return h, nil
}

func encodeHold(h *histogram.Histogram) *summary.Hist { return summary.Encode(h, histogram.Scale) }

// stream — блок `stream` для вердикта; overdue — открытые потоки, просрочившие первое событие.
func (x *holdStep) stream(overdue int64, replies bool) *summary.StreamSummary {
	first, text, tool := &x.Samples[summary.MetricFirstEvent], &x.Samples[summary.MetricFirstText], &x.Samples[summary.MetricFirstTool]
	tpot, reply := &x.Samples[summary.MetricTPOT], &x.Samples[summary.MetricReply]
	noFirst := first.Missed + overdue
	noText, noTool := max(0, x.StreamReqs-text.Total()), max(0, x.StreamReqs-tool.Total())
	out := &summary.StreamSummary{
		Requests:       x.StreamReqs,
		FirstEventHist: encodeHold(&first.Hist), NoFirstEvent: &noFirst,
		FirstTextHist: encodeHold(&text.Hist), NoFirstText: &noText,
		FirstToolHist: encodeHold(&tool.Hist), NoFirstTool: &noTool,
		TPOTHist: encodeHold(&tpot.Hist), NoTPOT: &tpot.Missed,
	}
	if replies {
		out.ReplyHist, out.ReplyUnanswered = encodeHold(&reply.Hist), &reply.Missed
	}
	return out
}

// voice — блок `voice` для вердикта; nil — голосовых ходов не было. NoAudio несёт все ходы без ответа.
func (x *holdStep) voice() *summary.VoiceSummary {
	if x.VoiceTurns == 0 {
		return nil
	}
	turn := &x.Samples[summary.MetricTurn]
	return &summary.VoiceSummary{Turns: x.VoiceTurns, NoAudio: turn.Missed, TurnHist: encodeHold(&turn.Hist)}
}

// at — полка с индексом i, если она открыта и уже началась; begin — отметить начало по первому тику.
func (h *hold) at(i int, begin time.Time) *holdStage {
	if i < 0 || i >= len(h.stages) || h.stages[i] == nil || h.stages[i].end != "" {
		return nil
	}
	s := h.stages[i]
	if s.start.IsZero() {
		if begin.IsZero() {
			return nil
		}
		s.start = begin
	}
	return s
}

// tick — отправленный тик ступени: начало ступени, план и поздние тики после перехода.
func (h *hold) tick(stage int, intended time.Time, delay time.Duration) {
	if h == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.at(stage, intended)
	if s == nil || intended.Sub(s.start) < holdTransition {
		return
	}
	s.now.Planned++
	s.now.Started++
	if float64(delay)/float64(time.Millisecond) > summary.InvalidSecondMs {
		s.late[int64(intended.Sub(s.start)/time.Second)]++
	}
}

// unsent — тики ступени без отправки (dispatch.Config.Unsent, только при h != nil).
func (h *hold) unsent(id string, at time.Time, slot bool, n int64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	hs := h.byID[id]
	if hs == nil {
		return
	}
	s := h.at(hs.index, at)
	if s == nil || at.Sub(s.start) < holdTransition {
		return
	}
	s.now.Planned += n
	if slot {
		s.now.UnsentSlot += n
	} else {
		s.now.UnsentDispatch += n
	}
}

// lost — итерация ступени оборвалась (ошибка интерпретатора или остановка): не довезена.
func (h *hold) lost(stage int, intended time.Time) {
	if h == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if s := h.at(stage, time.Time{}); s != nil && intended.Sub(s.start) >= holdTransition {
		s.now.Lost++
	}
}

// streamStart регистрирует старт SSE-потока в открытой полке, если он отправлен после перехода.
// Возвращает ненулевой id для последующих firstEvent и streamEnd.
func (h *hold) streamStart(stage, step int, sent time.Time) uint64 {
	if h == nil {
		return 0
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.at(stage, time.Time{})
	if s == nil || step < 0 || step >= len(s.pending) || sent.Sub(s.start) < holdTransition {
		return 0
	}
	s.nextStreamID++
	id := s.nextStreamID
	if s.pending[step] == nil {
		s.pending[step] = map[uint64]time.Time{}
	}
	s.pending[step][id] = sent
	return id
}

// firstEvent учитывает первое событие с выводом открытого SSE-потока сразу по приходу, не дожидаясь конца тела.
func (h *hold) firstEvent(stage, step int, id uint64, d time.Duration) {
	if h == nil || id == 0 {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.at(stage, time.Time{})
	if s == nil || step < 0 || step >= len(s.steps) {
		return
	}
	if _, ok := s.pending[step][id]; !ok {
		return
	}
	delete(s.pending[step], id)
	s.now.step(step).Samples[summary.MetricFirstEvent].Record(d)
	s.now.Win.Record(histogram.Micros(d))
}

// firstOutput учитывает первый видимый текст или вызов инструмента потока (m) по приходу.
func (h *hold) firstOutput(m summary.Metric, stage, step int, d time.Duration) {
	if h == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.at(stage, time.Time{})
	if s == nil || step < 0 || step >= len(s.steps) {
		return
	}
	s.now.step(step).Samples[m].Record(d)
}

// streamReply учитывает ответ (или таймаут/ошибку без ответа) команды двухканального потока по ходу полки.
func (h *hold) streamReply(stage, step int, sent time.Time, d time.Duration, answered bool) {
	if h == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.at(stage, time.Time{})
	if s == nil || step < 0 || step >= len(s.steps) || sent.Sub(s.start) < holdTransition {
		return
	}
	if !answered {
		s.now.step(step).Samples[summary.MetricReply].Missed++
		return
	}
	s.now.step(step).Samples[summary.MetricReply].Record(d)
	s.now.Win.Record(histogram.Micros(d))
}

// holdReplies — живой учёт ходов сессии WebSocket полкой: ответ судится, как пришёл, а не в конце сессии. Observer —
// учёт комнаты того же места (nil — без комнаты).
type holdReplies struct {
	session.Observer
	h           *hold
	stage, step int
}

func (o *holdReplies) Opened() {
	if o.Observer != nil {
		o.Observer.Opened()
	}
}
func (o *holdReplies) Received() {
	if o.Observer != nil {
		o.Observer.Received()
	}
}
func (o *holdReplies) Sent(name string, sent time.Time) {
	o.h.wsSent(o.stage, o.step, sent)
	if o.Observer != nil {
		o.Observer.Sent(name, sent)
	}
}
func (o *holdReplies) Reply(name string, sent time.Time, d time.Duration) {
	o.h.wsDone(o.stage, o.step, sent, func(s *holdStage) {
		s.now.step(o.step).WSReply.Record(d)
		s.now.Win.Record(histogram.Micros(d))
	})
	if o.Observer != nil {
		o.Observer.Reply(name, sent, d)
	}
}
func (o *holdReplies) Unanswered(sent time.Time) {
	o.h.wsDone(o.stage, o.step, sent, func(s *holdStage) {
		s.now.step(o.step).WSReply.Missed++
	})
	if o.Observer != nil {
		o.Observer.Unanswered(sent)
	}
}
func (o *holdReplies) Abandoned(sent time.Time) {
	o.h.wsDone(o.stage, o.step, sent, func(*holdStage) {})
	if o.Observer != nil {
		o.Observer.Abandoned(sent)
	}
}

// wsSent — ход WebSocket отправлен в открытой полке после перехода и ждёт ответа.
func (h *hold) wsSent(stage, step int, sent time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.at(stage, time.Time{})
	if s == nil || step >= len(s.steps) || sent.Sub(s.start) < holdTransition {
		return
	}
	if s.waiting[step] == nil {
		s.waiting[step] = map[time.Time]int64{}
	}
	s.waiting[step][sent]++
}

// wsDone снимает ход, отправленный в sent, с ожидания и учитывает его итог; ход вне учёта wsSent пропускается.
func (h *hold) wsDone(stage, step int, sent time.Time, record func(*holdStage)) {
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.at(stage, time.Time{})
	if s == nil || step >= len(s.steps) || s.waiting[step][sent] == 0 {
		return
	}
	if s.waiting[step][sent]--; s.waiting[step][sent] == 0 {
		delete(s.waiting[step], sent)
	}
	record(s)
}

// streamEnd снимает поток с учёта открытых; завершившийся без первого события (не отмена) идёт в noFirstEvent.
func (h *hold) streamEnd(stage, step int, id uint64, hasFirst, aborted bool) {
	if h == nil || id == 0 {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.at(stage, time.Time{})
	if s == nil || step < 0 || step >= len(s.steps) {
		return
	}
	_, stillPending := s.pending[step][id]
	delete(s.pending[step], id)
	if !hasFirst && stillPending && !aborted {
		s.now.step(step).Samples[summary.MetricFirstEvent].Missed++
	}
}

// record — ответ: в вердикт, если отправлен после перехода своей полки (единообразно по SentAt); в окно — обычные
// HTTP-запросы (SSE-потоки кормят s.win своим first_event в firstEvent).
func (h *hold) record(r *summary.Request) {
	if h == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.at(r.Stage, time.Time{})
	sent := r.SentAt
	if sent == 0 && r.Stream == nil && r.WS == nil {
		sent = r.At
	}
	if s == nil || r.Step < 0 || r.Step >= len(s.steps) || h.runStart.Add(sent).Sub(s.start) < holdTransition {
		return
	}
	if r.Stream == nil && (r.WS == nil || len(r.WS.Replies) == 0) {
		s.now.Win.Record(histogram.Micros(r.Actual)) // потоки и сессии с ответами кормят окно по ходу: первым событием и ответами
	}
	x := s.now.step(r.Step)
	x.Requests++
	if r.Failed {
		x.Failed++
	}
	if r.Stream != nil {
		x.StreamReqs++
	}
	if r.Voice != nil {
		x.VoiceTurns += int64(r.Voice.Turns)
	}
	x.Samples.AddFinished(r)
	if r.Step == 0 {
		x.Intended.Record(histogram.Micros(r.Intended))
	}
}

// requestSent / requestAnswered — посекундные счёты запросов нагрузочного workflow для раннего live thrashing.
func (h *hold) requestSent(stage int, at time.Time) {
	if h == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if s := h.stageAt(stage); s != nil {
		sec := int64(at.Sub(s.start) / time.Second)
		if sec >= int64(holdTransition/time.Second) {
			if s.sentBySecond == nil {
				s.sentBySecond = map[int64]int64{}
			}
			s.sentBySecond[sec]++
		}
	}
}

func (h *hold) requestAnswered(stage int, at time.Time) {
	if h == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if s := h.stageAt(stage); s != nil {
		if at.Sub(s.start) >= holdTransition {
			s.anyAnswer = true
		}
		sec := int64(at.Sub(s.start) / time.Second)
		if sec >= int64(holdTransition/time.Second) {
			if s.answeredBySecond == nil {
				s.answeredBySecond = map[int64]int64{}
			}
			s.answeredBySecond[sec]++
		}
	}
}

// stageAt — индекс полки, если она открыта и уже началась (без установки начала).
func (h *hold) stageAt(i int) *holdStage {
	if i < 0 || i >= len(h.stages) {
		return nil
	}
	s := h.stages[i]
	if s == nil || s.end != "" || s.start.IsZero() {
		return nil
	}
	return s
}

// judge — решение по открытым полкам за секунду, кончившуюся в now, по замерам всего прогона all. Под h.mu.
func (h *hold) judge(now time.Time, all *evidence) {
	for _, s := range h.stages {
		if s == nil || s.end != "" {
			continue
		}
		if seen := all.Stages[s.id]; seen != nil {
			if s.start.IsZero() {
				s.start = h.runStart.Add(time.Duration(seen.BeginMs) * time.Millisecond) // своих тиков ещё не было
			}
			h.absorb(s, seen, all.InFlightAvg)
		}
		if s.start.IsZero() {
			continue
		}
		e := now.Sub(s.start)
		if e >= s.max {
			// Полка дошла до hold.max: фаза кончилась сама.
			var v verdict.Outcome
			s.end, v = h.final(s, s.max)
			h.closeLive(s, now, v)
			if h.ended != nil {
				h.order.Cut, h.order.End = s.id, s.end
				h.ended(s.index, s.end, v, now)
			}
			continue
		}
		if e < holdTransition {
			continue
		}
		s.winInFlightSum += float64(all.InFlight)
		s.winInFlightN++
		if s.win.Count >= holdWindowN && e-s.winFrom >= holdWindow {
			avg := float64(0)
			if s.winInFlightN > 0 {
				avg = s.winInFlightSum / float64(s.winInFlightN)
			}
			s.windows = append(s.windows, holdWin{p95: s.win.Quantile(0.95), rps: float64(s.win.Count) / (e - s.winFrom).Seconds(), inFlightAvg: avg})
			s.win, s.winFrom = histogram.Histogram{}, e
			s.winInFlightSum, s.winInFlightN = 0, 0
		}
		s.buildup = queueBuildup(s.id, s.windows, h.floor)
		sv := h.verdict(s, e)
		v := sv.Outcome
		passMin := h.min
		if h.maxFirstBound > 0 {
			passMin = max(passMin, holdTransition+h.maxFirstBound)
		}
		answers := max(s.total.Requests, s.total.WSReply.Total())
		for _, m := range []summary.Metric{summary.MetricFirstEvent, summary.MetricTPOT, summary.MetricReply} {
			answers = max(answers, s.total.Samples[m].Total())
		}
		var end string
		switch {
		case v == verdict.Fail && slices.ContainsFunc(sv.Conditions, func(c verdict.ConditionVerdict) bool { return c.Outcome == verdict.Fail }):
			// Fail сразу — только проваленным SLO (без `workflows`): без ответов SLO нечем судить, и прежнее правило
			// «держит» по ходу полки не годится — итерации в полёте ещё не ответили.
			end = holdFail
		case e < h.min:
		case v == verdict.NotDelivered:
			end = holdNotDelivered
		case e >= passMin && v == verdict.Pass && answers >= h.minN && stable(s.windows, h.floor) && h.settled(s, e):
			end = holdPass
		}
		if end == "" && e >= h.min && len(h.conds) > 0 {
			reason := ""
			if detectSustainedQueueRunaway(s.windows, h.floor/1000) {
				reason = "queue_runaway"
			} else if h.sloLatencyMs > 0 && detectLiveThrashing(s.liveRing, liveThrashOptions{HoldMinS: h.min.Seconds(), MaxPauseS: h.maxPauseS,
				SloLatencyS: h.sloLatencyMs / 1000, HasStream: h.hasStream || h.hasStreamReply, HasWebsocket: h.hasWebsocket,
				ElapsedS: e.Seconds(), HasAnswer: s.answered}) {
				reason = "live_thrashing"
			}
			if reason != "" {
				end, s.unstableReason = holdUnstable, reason
			}
		}
		if end == "" {
			continue
		}
		s.end = end
		h.closeLive(s, now, v)
		if h.role == holdAlone {
			h.col.CutStage(s.index, now.Sub(h.runStart))
		} else {
			h.order.Cut, h.order.End = s.id, end
		}
		h.logf(fmt.Sprintf("engine: stage %s closed at %.0f s: %s", s.id, e.Seconds(), end))
		if end == holdFail && h.ended == nil {
			// SLO ступени — стоп-условия прогона: остановка сразу, следующая (выше) ступень не начинается. Окна SLO
			// по ответам этого не ловят, если провал — из тиков без слота или правила «держит».
			stop := &summary.SloStop{StageID: s.id, Breached: []string{}}
			for _, c := range sv.Conditions {
				if c.Outcome == verdict.Fail {
					stop.Breached = append(stop.Breached, fmt.Sprintf("%s: %d of %d within the bound, target %g%%", c.Label, c.Good, c.N, c.Target*100))
				}
			}
			h.failing = stop
			if h.role == holdAlone {
				h.stopFailed()
			} else {
				h.order.Last = true // нагрузка кончится у всех частей на общей границе (cutBy)
			}
			return
		}
		if end == holdUnstable && h.ended == nil {
			h.col.SkipSLOStage(s.index)
			if h.stopGraceful != nil {
				h.stopGraceful()
			}
		}
		if h.role == holdAlone {
			h.cuts.Close(s.id, now)
		}
		if h.ended != nil {
			h.ended(s.index, end, v, now)
		}
	}
}

// stopFailed останавливает прогон на проваленной полке, если его ещё не остановило другое. Под h.mu.
func (h *hold) stopFailed() {
	if h.failing != nil && h.halt("slo_stop") {
		h.failed = h.failing
	}
}

// cutBy — граница полки по команде координатора: в момент at, одна у всех частей. last — нагрузка на ней кончается:
// следующая фаза не начнётся.
func (h *hold) cutBy(id string, at time.Time, end string, last bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.byID[id]
	if s == nil || s.cut {
		return
	}
	s.cut = true
	if s.start.IsZero() {
		s.start = at // ни одного тика на этой части: ступень всё равно была
	}
	if s.end == "" {
		s.end = end
	}
	h.col.CutStage(s.index, at.Sub(h.runStart))
	if !last {
		h.cuts.Close(s.id, at)
	}
	h.logf(fmt.Sprintf("engine: stage %s closed by coordinator at %.0f s: %s", s.id, at.Sub(s.start).Seconds(), end))
}

// phaseEnd — конец полки id по расписанию; false — она на этой части ещё не начиналась.
func (h *hold) phaseEnd(id string) (time.Time, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.byID[id]
	if s == nil || s.start.IsZero() {
		return time.Time{}, false
	}
	// start — первый тик, а фазы начинаются на целых секундах нагрузки: тик следующей может прийти раньше start + max.
	return h.runStart.Add(s.start.Sub(h.runStart).Round(time.Second) + s.max), true
}

// final — исход полки, которая дошла до hold.max, и её вердикт: pass без стабильности — «нестабильна».
func (h *hold) final(s *holdStage, e time.Duration) (string, verdict.Outcome) {
	v := h.verdict(s, e).Outcome
	if v == verdict.Pass && !(stable(s.windows, h.floor) && h.settled(s, e)) {
		return holdUnstable, v
	}
	return holdMax, v
}

// finish — конец нагрузки: открытая полка дошла до конца плана (complete) или прогон остановлен раньше.
func (h *hold) finish(complete bool) {
	if h == nil || h.role == holdFollow {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, s := range h.stages {
		if s == nil || s.end != "" || s.start.IsZero() {
			continue
		}
		if h.role == holdAlone {
			h.absorb(s, h.drain(s, time.Now()), 0)
		}
		s.end = holdStopped
		if complete {
			s.end, _ = h.final(s, s.max)
		}
	}
}

// settled — pass выдержит и то, что ещё не просрочено, но ждёт дольше 99% ответивших своего шага: открытые потоки без
// первого события и ходы WebSocket без ответа. Так зависание видно до своего порога.
func (h *hold) settled(s *holdStage, e time.Duration) bool {
	if h.maxFirstBound == 0 || !h.hasStream && !h.hasWebsocket {
		return true
	}
	q99 := func(h *histogram.Histogram) time.Duration {
		return time.Duration(h.Quantile(0.99) * float64(time.Microsecond))
	}
	return h.verdictOpen(s, e, &slowAfter{
		firstEvent: func(step int) time.Duration { return q99(&s.steps[step].Samples[summary.MetricFirstEvent].Hist) },
		reply:      func(step int) time.Duration { return q99(&s.steps[step].WSReply.Hist) },
	}).Outcome == verdict.Pass
}

// verdict — вердикт ступени по ответам и открытым потокам после перехода за e от её начала.
func (h *hold) verdict(s *holdStage, e time.Duration) verdict.StageVerdict {
	return h.verdictOpen(s, e, nil)
}

// slowAfter — после какого ожидания открытый поток или ход шага считать нарушением раньше порога SLO.
type slowAfter struct {
	firstEvent, reply func(step int) time.Duration
}

// verdictOpen — verdict, где ожидание открытых потоков и ходов дольше slow (nil — дольше порога SLO) — нарушение.
func (h *hold) verdictOpen(s *holdStage, e time.Duration, slow *slowAfter) verdict.StageVerdict {
	post := (e - holdTransition).Seconds()
	stageWith := func(first, reply time.Duration) summary.StageSummary {
		st := summary.StageSummary{DurationS: post, StartRPS: s.rate, TargetRPS: s.rate, Requests: s.total.Requests,
			BusinessOperations: s.started - s.lost, LatencyHist: encodeHold(&s.total.Samples[summary.MetricLatency].Hist),
			Planned: &s.planned, UnsentDispatch: &s.unsentDispatch, UnsentSlot: &s.unsentSlot}
		if s.total.Requests > 0 {
			st.FailedRate = float64(s.total.Failed) / float64(s.total.Requests)
		}
		if s.invalid > 0 {
			st.LatenessMs = &s.lateness
		}
		// Просроченные — открытые потоки и ходы, которые ждут дольше порога: они уже нарушения.
		overdueFirst, overdueReply := make([]int64, len(s.steps)), make([]int64, len(s.steps))
		var overdueFirsts, overdueReplies int64
		for j := range s.steps {
			if first > 0 {
				bound := first
				if slow != nil {
					bound = min(bound, slow.firstEvent(j))
				}
				overdueFirst[j] = s.steps[j].FirstWait.Above(histogram.Micros(bound))
				overdueFirsts += overdueFirst[j]
			}
			if reply > 0 {
				bound := reply
				if slow != nil {
					bound = min(bound, slow.reply(j))
				}
				overdueReply[j] = s.steps[j].ReplyWait.Above(histogram.Micros(bound))
				overdueReplies += overdueReply[j]
			}
		}
		st.Voice = s.total.voice()
		if h.hasWebsocket {
			st.Websocket = &summary.WebsocketSummary{ReplyHist: encodeHold(&s.total.WSReply.Hist), AnswerUnanswered: s.total.WSReply.Missed + overdueReplies}
		}
		if h.hasStream {
			st.Stream = s.total.stream(overdueFirsts, h.hasStreamReply)
		}
		for j := range s.steps {
			x := &s.steps[j]
			if x.Requests == 0 && !h.streamSteps[j] && !h.wsSteps[j] {
				continue
			}
			step := summary.StageStep{Operation: h.stepN[j], Requests: x.Requests, Failed: x.Failed,
				LatencyHist: encodeHold(&x.Samples[summary.MetricLatency].Hist), Voice: x.voice()}
			if j == 0 {
				step.IntendedHist = encodeHold(&x.Intended)
			}
			if h.wsSteps[j] {
				step.Websocket = &summary.StepReplies{ReplyHist: encodeHold(&x.WSReply.Hist), AnswerUnanswered: x.WSReply.Missed + overdueReply[j]}
			}
			if h.streamSteps[j] {
				step.Stream = x.stream(overdueFirst[j], h.streamReplySteps[j])
			}
			st.Steps = append(st.Steps, step)
		}
		return st
	}
	limit := func(c summary.StopCondition, m summary.Metric) time.Duration {
		b, _ := c.Bound(m)
		return b.Limit()
	}
	var firsts, replies []time.Duration
	distinct := func(list []time.Duration, d time.Duration) []time.Duration {
		if d == 0 || slices.Contains(list, d) {
			return list
		}
		return append(list, d)
	}
	for _, c := range h.conds {
		if c.Workflows == nil {
			firsts = distinct(firsts, limit(c, summary.MetricFirstEvent))
			replies = distinct(replies, limit(c, summary.MetricReply))
		}
	}
	if len(firsts) <= 1 && len(replies) <= 1 {
		only := func(limits []time.Duration) time.Duration {
			if len(limits) == 1 {
				return limits[0]
			}
			return 0
		}
		return verdict.Stage(stageWith(only(firsts), only(replies)),
			verdict.Options{Elapsed: &post, InvalidSeconds: float64(s.invalid), Conditions: h.conds})
	}
	// Несколько разных порогов first_event или reply: каждое условие судится со своим overdue.
	var allConds []verdict.ConditionVerdict
	var nd *verdict.Undelivered
	var anyFailOnND bool
	for _, c := range h.conds {
		sub := verdict.Stage(stageWith(limit(c, summary.MetricFirstEvent), limit(c, summary.MetricReply)), verdict.Options{
			Elapsed: &post, InvalidSeconds: float64(s.invalid), Conditions: []summary.StopCondition{c},
		})
		if sub.NotDelivered != nil {
			nd = sub.NotDelivered
			if sub.Outcome == verdict.Fail {
				anyFailOnND = true
			}
		}
		allConds = append(allConds, sub.Conditions...)
	}
	if nd != nil {
		if anyFailOnND {
			return verdict.StageVerdict{Outcome: verdict.Fail, Conditions: allConds, NotDelivered: nd}
		}
		return verdict.StageVerdict{Outcome: verdict.NotDelivered, Conditions: []verdict.ConditionVerdict{}, NotDelivered: nd}
	}
	return verdict.StageVerdict{Outcome: verdict.Conclude(stageWith(0, 0), allConds), Conditions: allConds}
}

// stable — три последних окна в ±10% от их среднего по p95 (полоса не уже floor, µs) и по пропускной способности.
func stable(w []holdWin, floor float64) bool {
	if len(w) < holdWindows {
		return false
	}
	last := w[len(w)-holdWindows:]
	within := func(f func(holdWin) float64, floor float64) bool {
		var mean float64
		for _, x := range last {
			mean += f(x)
		}
		mean /= float64(len(last))
		for _, x := range last {
			if math.Abs(f(x)-mean) > max(holdBand*mean, floor) {
				return false
			}
		}
		return true
	}
	if !(within(func(x holdWin) float64 { return x.p95 }, floor) && within(func(x holdWin) float64 { return x.rps }, 0)) {
		return false
	}
	return queueBuildup("", w, floor) == nil
}

// kendallTau — ранговая корреляция Кендалла (tau-a) для значений окон.
func kendallTau(v []float64) float64 {
	n := len(v)
	if n < 2 {
		return 0
	}
	concordant, discordant := 0, 0
	for i := 0; i < n; i++ {
		for j := i + 1; j < n; j++ {
			if v[j] > v[i] {
				concordant++
			} else if v[j] < v[i] {
				discordant++
			}
		}
	}
	return float64(concordant-discordant) / float64(n*(n-1)/2)
}

// queueBuildup — монотонный рост p95 по последним 3–4 окнам полки id (openspec generator-engine); nil — роста нет.
// Тот же вывод обязан давать detectQueueBuildup в TS: корпус testdata/golden/queue-buildup.json.
func queueBuildup(id string, windows []holdWin, floor float64) *job.QueueBuildup {
	m := min(len(windows), 4)
	if m < 3 {
		return nil
	}
	w := windows[len(windows)-m:]
	p95 := make([]float64, m)
	infl := make([]float64, m)
	var mean float64
	lo, hi := w[0].rps, w[0].rps
	for i, x := range w {
		p95[i], infl[i] = x.p95, x.inFlightAvg
		mean += x.rps
		lo, hi = min(lo, x.rps), max(hi, x.rps)
	}
	mean /= float64(m)
	// На трёх окнах растут все 3 пары. На четырёх из 6 пар растут не меньше 5, а шестая не падает: одно падение
	// даёт (5−1)/6 = 0,667.
	tauMin := 0.999
	if m == 4 {
		tauMin = 0.669
	}
	first, last := w[0], w[m-1]
	rise := last.p95 - first.p95
	if kendallTau(p95) < tauMin || rise <= max(floor, 0.05*first.p95) {
		return nil
	}
	if first.inFlightAvg >= 5 {
		steady := mean > 0 && hi-lo <= 0.20*mean
		if !steady || kendallTau(infl) <= 0 || last.inFlightAvg <= first.inFlightAvg*1.05 {
			return nil
		}
	}
	sig := &job.QueueBuildup{StageID: id, Windows: m, P95RiseMs: rise / 1000}
	if first.p95 > 0 {
		sig.P95RisePct = rise / first.p95 * 100
	}
	if first.inFlightAvg > 0 && last.inFlightAvg > first.inFlightAvg {
		sig.InFlightRisePct = (last.inFlightAvg/first.inFlightAvg - 1) * 100
	}
	return sig
}

type liveThrashOptions struct {
	HoldMinS       float64 `json:"holdMinS"`
	HoldTransition float64 `json:"holdTransitionS"`
	MaxPauseS      float64 `json:"maxLoadWorkflowPauseS"`
	SloLatencyS    float64 `json:"sloLatencyMaxS"`
	HasStream      bool    `json:"hasStream"`
	HasWebsocket   bool    `json:"hasWebsocket"`
	ElapsedS       float64 `json:"elapsedS"`
	HasAnswer      bool    `json:"hasAnswer"`
}

// detectSustainedQueueRunaway — устойчивый разбег очереди на последних 5 окнах полки (строго в ms).
func detectSustainedQueueRunaway(windows []holdWin, floorMs float64) bool {
	if len(windows) < 5 {
		return false
	}
	w := windows[len(windows)-5:]
	p95 := make([]float64, 5)
	rps := make([]float64, 5)
	infl := make([]float64, 5)
	for i := range w {
		p95[i], rps[i], infl[i] = w[i].p95/1000, w[i].rps, w[i].inFlightAvg
	}
	if kendallTau(p95) < 0.80 {
		return false
	}
	var rpsMean float64
	lo, hi := rps[0], rps[0]
	for _, x := range rps {
		rpsMean += x
		lo, hi = min(lo, x), max(hi, x)
	}
	rpsMean /= 5
	if !(rpsMean > 0 && hi-lo <= 0.20*rpsMean) {
		return false
	}
	delta := p95[4] - p95[0]
	if infl[0] >= 5 {
		if delta < max(30, 0.30*p95[0], 3*floorMs) {
			return false
		}
		return kendallTau(infl) >= 0.80 && infl[4] >= infl[0]*1.50
	}
	return delta >= max(50, 0.50*p95[0], 5*floorMs)
}

// detectLiveThrashing — живой срыв: 10 достоверных секунд, ответов < 70 % отправленного, очередь растёт.
func detectLiveThrashing(seconds []holdLiveSecond, opts liveThrashOptions) bool {
	if opts.HasStream || opts.HasWebsocket {
		return false
	}
	transition := opts.HoldTransition
	if transition == 0 {
		transition = 5
	}
	minElapsed := max(opts.HoldMinS, transition+opts.MaxPauseS+min(30, opts.SloLatencyS)+10)
	elapsed := opts.ElapsedS
	if elapsed == 0 {
		elapsed = float64(len(seconds))
	}
	if elapsed < minElapsed || len(seconds) < 10 {
		return false
	}
	w := seconds[len(seconds)-10:]
	for _, s := range w {
		if s.invalid != 0 {
			return false
		}
	}
	hasAnswer := opts.HasAnswer
	for _, s := range w {
		if s.answered > 0 {
			hasAnswer = true
		}
	}
	if !hasAnswer {
		return false
	}
	busy := 0
	for _, s := range w {
		if s.sent >= 5 && s.answered < 0.70*s.sent {
			busy++
		}
	}
	if busy < 8 {
		return false
	}
	headAvg := (w[0].inFlightAvg + w[1].inFlightAvg + w[2].inFlightAvg) / 3
	tailAvg := (w[7].inFlightAvg + w[8].inFlightAvg + w[9].inFlightAvg) / 3
	return tailAvg >= max(10, 1.50*headAvg)
}

// QueueBuildup — активный сигнал ползущей очереди (или nil).
func (h *hold) QueueBuildup() *job.QueueBuildup {
	if h == nil {
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, s := range h.stages {
		if s != nil && s.end == "" && s.buildup != nil {
			copySig := *s.buildup
			return &copySig
		}
	}
	return nil
}

// apply пишет итог полок в ступени сводки.
func (h *hold) apply(s *summary.Summary) {
	if h == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.failed != nil {
		// Прогон остановил fail полки: остановка — на ней, что бы ни нашли окна SLO при сборке сводки.
		s.SloStop = h.failed
	}
	for i := range s.Stages {
		if i < len(h.stages) && h.stages[i] != nil && (h.stages[i].end != "" || h.role == holdFollow) {
			hs := h.stages[i]
			// Опоздание полки — без перехода, как его видел вердикт по ходу: сводка судит полку тем же значением.
			s.Stages[i].LatenessMs = nil
			if hs.ownLateness > 0 {
				s.Stages[i].LatenessMs = &hs.ownLateness
			}
			if h.role == holdFollow {
				continue // исход полки несёт сводка ведущей части
			}
			s.Stages[i].AdaptiveHold = &summary.StageHold{End: hs.end, MinS: min(h.min, hs.max).Seconds(), MaxS: hs.max.Seconds(), UnstableReason: hs.unstableReason}
		}
	}
}

// clientPauseMaxS — наибольшая пауза клиента у шага за один заход, секунды.
func clientPauseMaxS(c *plan.Client) float64 {
	if c == nil || c.Pause == nil {
		return 0
	}
	return float64(c.Pause.BeforeMaxMs+c.Pause.AfterMaxMs) / 1000
}
