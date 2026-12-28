package verdict

import (
	"math"
	"slices"

	"capacitylab.dev/engine/internal/summary"
)

// Вердикт ступени по сводке (stageVerdict в shared/analysis/verdict.ts): сначала самоконтроль генератора, затем каждый SLO
// по интервалу Уилсона на счётчиках гистограммы. Равенство с TS держит корпус testdata/golden/stage-verdicts.json.

// NotDelivered — генератор не довёз нагрузку, SLO не проверялись.
const NotDelivered Outcome = "not_delivered"

const (
	// MaxHealthyFailedRate и MinHealthyDelivered — прежнее правило без SLO: ошибок меньше 1% и запущено не меньше 95%
	// заданных итераций, с запасом BoundarySlackIterations на итерации у границы ступеней.
	MaxHealthyFailedRate    = 0.01
	MinHealthyDelivered     = 0.95
	BoundarySlackIterations = 2
)

// Options — длительность ступени (nil — вся `duration_s`, как `?? duration_s` в TS), недостоверные секунды
// самоконтроля и SLO прогона.
type Options struct {
	Elapsed        *float64
	InvalidSeconds float64
	Conditions     []summary.StopCondition
}

// ConditionVerdict — исход одного SLO.
type ConditionVerdict struct {
	Label   string  `json:"label"`
	Outcome Outcome `json:"outcome"`
	Good    uint64  `json:"good"`
	N       uint64  `json:"n"`
	Target  float64 `json:"target"`
}

// Undelivered — почему генератор не довёз ступень.
type Undelivered struct {
	InvalidSeconds float64 `json:"invalidSeconds"`
	Seconds        float64 `json:"seconds"`
	UnsentDispatch int64   `json:"unsentDispatch"`
	Planned        float64 `json:"planned"`
}

// StageVerdict — исход ступени: pass, fail, inconclusive, unmeasured, too_few или not_delivered.
type StageVerdict struct {
	Outcome      Outcome            `json:"outcome"`
	Conditions   []ConditionVerdict `json:"conditions"`
	NotDelivered *Undelivered       `json:"notDelivered,omitempty"`
}

// outcomeOrder — худший исход SLO первым: «не определено» не прячет «мало данных» другого SLO.
var outcomeOrder = []Outcome{Fail, Inconclusive, Unmeasured, TooFew, Pass}

// Worst — худший исход из conditions; none — условий нет.
func Worst(conditions []ConditionVerdict, none Outcome) Outcome {
	for _, o := range outcomeOrder {
		if slices.ContainsFunc(conditions, func(c ConditionVerdict) bool { return c.Outcome == o }) {
			return o
		}
	}
	return none
}

// Stage — вердикт ступени. Без SLO — прежнее правило: держит ступень — pass, нет — fail. SLO, для которого в сводке
// нет замеров, — unmeasured, а не pass.
func Stage(st summary.StageSummary, opt Options) StageVerdict {
	elapsed := st.DurationS
	if opt.Elapsed != nil {
		elapsed = *opt.Elapsed
	}
	if nd := notDelivered(st, elapsed, opt.InvalidSeconds); nd != nil {
		// Цель — узкое место: задержка выше порога больше, чем опоздал сам генератор (`lateness_ms`), — fail по SLO.
		if st.LatenessMs != nil && targetBound(st, opt.Conditions, *st.LatenessMs) {
			return StageVerdict{Outcome: Fail, Conditions: judgeConditions(st, opt.Conditions), NotDelivered: nd}
		}
		return StageVerdict{Outcome: NotDelivered, Conditions: []ConditionVerdict{}, NotDelivered: nd}
	}
	conditions := judgeConditions(st, opt.Conditions)
	if len(conditions) == 0 {
		outcome := Fail
		if healthy(st, elapsed) {
			outcome = Pass
		}
		return StageVerdict{Outcome: outcome, Conditions: conditions}
	}
	return StageVerdict{Outcome: Conclude(st, conditions), Conditions: conditions}
}

// Conclude — исход ступени по исходам её SLO. Замеров нет, потому что запросы падают (сессии не открылись): это
// провал цели, а не «SLO не измерен».
func Conclude(st summary.StageSummary, conditions []ConditionVerdict) Outcome {
	o := Worst(conditions, Pass)
	if o == Unmeasured && st.FailedRate >= MaxHealthyFailedRate {
		return Fail
	}
	return o
}

// targetBound — SLO задержки или первого события проваливается и с порогом, поднятым на опоздание генератора:
// столько генератор мог добавить к каждому ответу, а задержка выше и этого (stageVerdict в TS — так же). Решают
// только измеренные ответы: тики без слота (unsent_slot) сюда не входят — их мог не отправить и опоздавший генератор.
func targetBound(st summary.StageSummary, conditions []summary.StopCondition, lateness float64) bool {
	st.UnsentSlot = nil
	raised := make([]summary.StopCondition, len(conditions))
	for i, c := range conditions {
		bounds := []summary.Bound{}
		for _, b := range c.Bounds {
			if b.Metric != summary.MetricReply { // ответы отсчитываются от своей отправки, а не от тика
				b.MaxMs += lateness
				bounds = append(bounds, b)
			}
		}
		c.Bounds, c.ErrorRatio = bounds, 0
		raised[i] = c
	}
	return slices.ContainsFunc(judgeConditions(st, raised), func(c ConditionVerdict) bool { return c.Outcome == Fail })
}

// MinAnswers — минимум ответов ступени, при котором pass возможен: наибольший MinSample по SLO без `workflows` —
// границам метрик и доле ошибок (errors<1% — 381, как p99); без них 73,
// как p95. То же — stageMinAnswers в shared/analysis/verdict.ts (корпус testdata/golden/min-answers.json).
func MinAnswers(conditions []summary.StopCondition) uint64 {
	var n uint64
	for _, c := range conditions {
		if c.Workflows != nil {
			continue
		}
		for _, b := range c.Bounds {
			n = max(n, MinSample(b.Target()))
		}
		if c.ErrorRatio > 0 && c.ErrorRatio < 1 {
			n = max(n, MinSample(1-c.ErrorRatio))
		}
	}
	if n == 0 {
		return MinSample(0.95)
	}
	return n
}

// PlannedIterations — заданные итерации за первые elapsed секунд: частота растёт линейно от start_rps к target_rps,
// для доли плана `share`. Явные float64() не дают компилятору слить умножение со сложением: счёт равен TS.
func PlannedIterations(st summary.StageSummary, elapsed float64) float64 {
	if st.DurationS <= 0 {
		return 0
	}
	share := 1.0
	if st.Share != nil {
		share = *st.Share
	}
	ramp := float64(float64(st.TargetRPS-st.StartRPS)*elapsed) * elapsed / (2 * st.DurationS)
	return share * float64(float64(st.StartRPS*elapsed)+ramp)
}

func healthy(st summary.StageSummary, elapsed float64) bool {
	delivered := float64(st.BusinessOperations+BoundarySlackIterations) >= MinHealthyDelivered*PlannedIterations(st, elapsed)
	return st.FailedRate < MaxHealthyFailedRate && delivered
}

// notDelivered — больше 5% (и не меньше 3) секунд недостоверны или unsent_dispatch больше 1% плана. unsent_slot сюда не входит: это
// поведение цели, оно идёт в SLO.
func notDelivered(st summary.StageSummary, seconds, invalidSeconds float64) *Undelivered {
	var unsentDispatch int64
	if st.UnsentDispatch != nil {
		unsentDispatch = *st.UnsentDispatch
	}
	planned := PlannedIterations(st, seconds)
	if st.Planned != nil {
		planned = float64(*st.Planned)
	}
	if !summary.SecondsUnreliable(seconds, invalidSeconds) && !summary.DispatchUnreliable(planned, unsentDispatch) {
		return nil
	}
	return &Undelivered{InvalidSeconds: invalidSeconds, Seconds: seconds, UnsentDispatch: unsentDispatch, Planned: planned}
}

// part — ступень целиком или один её шаг: где лежат замеры метрик.
type part struct {
	latency    *summary.Hist
	stream     *summary.StreamSummary
	voice      *summary.VoiceSummary
	replies    *summary.Hist // ответы WebSocket
	unanswered int64
	slot       uint64 // тики без слота, которые идут в нарушения этой части
}

// samples — откуда метрика SLO берёт гистограмму и число неответов; false — замеров нет. Та же таблица — METRICS в
// shared/analysis/verdict.ts.
func (p part) samples(m summary.Metric) (h *summary.Hist, missed uint64, ok bool) {
	st := p.stream
	if st == nil {
		st = &summary.StreamSummary{}
	}
	count := func(h *summary.Hist, n *int64) (*summary.Hist, uint64, bool) {
		if n == nil {
			return h, 0, h != nil
		}
		return h, uint64(*n), true
	}
	switch m {
	case summary.MetricLatency:
		return p.latency, p.slot, p.latency != nil
	case summary.MetricFirstEvent:
		h, missed, ok = count(st.FirstEventHist, st.NoFirstEvent)
		return h, missed + p.slot, ok
	case summary.MetricFirstText:
		// Поток без текста или вызова инструмента — не нарушение: их в ответе могло и не быть.
		return st.FirstTextHist, 0, st.FirstTextHist != nil || st.NoFirstText != nil
	case summary.MetricFirstTool:
		return st.FirstToolHist, 0, st.FirstToolHist != nil || st.NoFirstTool != nil
	case summary.MetricTPOT:
		return count(st.TPOTHist, st.NoTPOT)
	case summary.MetricTurn:
		if p.voice == nil {
			return nil, 0, false
		}
		return p.voice.TurnHist, uint64(p.voice.NoAudio + p.voice.Timeout), true
	case summary.MetricReply:
		// Ответы на команды двухканального потока или на сообщения WebSocket.
		if h, missed, ok = count(st.ReplyHist, st.ReplyUnanswered); ok {
			return h, missed, true
		}
		return p.replies, uint64(p.unanswered), p.replies != nil || p.unanswered > 0
	}
	return nil, 0, false
}

// judgeConditions — исходы SLO ступени: у каждой границы свой, по всем запросам или по шагам `operations`, и доля
// ошибок. Граница без единого замера — unmeasured. SLO итераций (`workflows`) здесь не судятся. Тики без слота
// (unsent_slot) — нарушения у всех запросов и у первого шага workflow (у него intended_hist), но не ошибки: ответа не было.
func judgeConditions(st summary.StageSummary, conditions []summary.StopCondition) []ConditionVerdict {
	var slot uint64
	if st.UnsentSlot != nil {
		slot = uint64(*st.UnsentSlot)
	}
	stage := part{latency: st.LatencyHist, stream: st.Stream, voice: st.Voice, slot: slot}
	if w := st.Websocket; w != nil {
		stage.replies, stage.unanswered = w.ReplyHist, w.AnswerUnanswered
	}
	partOf := func(s summary.StageStep) part {
		p := part{latency: s.LatencyHist, stream: s.Stream, voice: s.Voice}
		if s.IntendedHist != nil {
			p.latency, p.slot = s.IntendedHist, slot
		}
		if w := s.Websocket; w != nil {
			p.replies, p.unanswered = w.ReplyHist, w.AnswerUnanswered
		}
		return p
	}
	out := []ConditionVerdict{}
	add := func(label string, good, n uint64, target float64) {
		out = append(out, ConditionVerdict{Label: label, Outcome: Judge(good, n, target), Good: good, N: n, Target: target})
	}
	unmeasured := func(label string, target float64) {
		out = append(out, ConditionVerdict{Label: label, Outcome: Unmeasured, Target: target})
	}
	for _, c := range conditions {
		if c.Workflows != nil {
			continue
		}
		var steps []summary.StageStep
		for _, s := range st.Steps {
			if slices.Contains(c.Operations, s.Operation) {
				steps = append(steps, s)
			}
		}
		for _, b := range c.Bounds {
			before, target := len(out), b.Target()
			judge := func(label string, p part) bool {
				h, missed, ok := p.samples(b.Metric)
				if !ok {
					return false
				}
				var good, n uint64
				if h != nil {
					good, n = CountAtMost(h, b.MaxMs), total(h)
				}
				add(label, good, n+missed, target)
				return true
			}
			if c.Operations == nil {
				if !judge(c.Label, stage) && b.Metric == summary.MetricLatency {
					// Сводка без гистограммы ступени: только перцентиль, без интервала.
					if v, ok := percentileOf(st, b.Percentile); ok && st.Requests > 0 {
						n, good, outcome := uint64(st.Requests), uint64(0), Fail
						if v <= b.MaxMs {
							good, outcome = n, Pass
						}
						if n < MinSample(target) {
							outcome = TooFew
						}
						out = append(out, ConditionVerdict{Label: c.Label, Outcome: outcome, Good: good, N: n, Target: target})
					}
				}
			}
			// Шаги судятся по одному: шаг слал запросы, а замера границы у него нет — он unmeasured сам, и хорошие
			// ответы соседнего шага этого не прячут.
			for _, s := range steps {
				if label := c.Label + " (" + s.Operation + ")"; !judge(label, partOf(s)) && s.Requests > 0 {
					unmeasured(label, target)
				}
			}
			if len(out) == before {
				unmeasured(c.Label, target)
			}
		}
		if c.ErrorRatio != 0 {
			target := 1 - c.ErrorRatio
			switch {
			case c.Operations == nil:
				failed := uint64(math.Round(st.FailedRate * float64(st.Requests)))
				add(c.Label, uint64(st.Requests)-failed, uint64(st.Requests), target)
			case len(steps) == 0:
				unmeasured(c.Label, target)
			}
			for _, s := range steps {
				add(c.Label+" ("+s.Operation+")", uint64(s.Requests-s.Failed), uint64(s.Requests), target)
			}
		}
	}
	return out
}

func percentileOf(st summary.StageSummary, p int) (float64, bool) {
	switch p {
	case 50:
		return st.LatencyMs.Med, true
	case 95:
		return st.LatencyMs.P95, true
	case 99:
		return st.LatencyMs.P99, true
	}
	return 0, false
}

func total(h *summary.Hist) uint64 {
	n := h.Zero
	for _, c := range h.Counts {
		n += c
	}
	return n
}

// CountAtMost — сколько ответов не дольше ms (histogramCountAtMost в shared/analysis/histogram.ts). В корзине, куда попал
// порог, доля берётся по логарифмической шкале; итог округляется вниз, в пользу нарушения.
func CountAtMost(h *summary.Hist, ms float64) uint64 {
	return summary.CountAtMost(h, ms)
}
