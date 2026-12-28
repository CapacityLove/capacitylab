package runner

import (
	"time"

	"capacitylab.dev/engine/internal/histogram"
	"capacitylab.dev/engine/internal/summary"
)

// Замеры полок за секунду. Одиночный прогон складывает их и судит сам; часть прогона шлёт их координатору, и судит
// ведущая часть — тем же кодом, по замерам всех частей за одну секунду.

// evidence — замеры части за секунду K от начала нагрузки.
type evidence struct {
	K           int                       `json:"k"`
	InFlight    int64                     `json:"in_flight,omitempty"`
	InFlightAvg float64                   `json:"in_flight_avg,omitempty"`
	Busy        int64                     `json:"busy,omitempty"`   // запросов в полёте: их ждёт пауза восстановления
	Silent      string                    `json:"silent,omitempty"` // ступень, на которой цель перестала отвечать
	Stages      map[string]*stageEvidence `json:"stages,omitempty"`
}

// stageEvidence — прирост замеров открытой полки после перехода; ожидающие (FirstWait, ReplyWait) — на конец секунды.
type stageEvidence struct {
	BeginMs        int64               `json:"begin_ms,omitempty"` // первый тик, от начала нагрузки
	Steps          map[int]*holdStep   `json:"steps,omitempty"`    // по индексу шага; restSteps — остальные вместе
	Planned        int64               `json:"planned,omitempty"`
	UnsentDispatch int64               `json:"unsent_dispatch,omitempty"`
	UnsentSlot     int64               `json:"unsent_slot,omitempty"`
	Started        int64               `json:"started,omitempty"`
	Lost           int64               `json:"lost,omitempty"`
	Win            histogram.Histogram `json:"win,omitzero"`
	Post           bool                `json:"post,omitempty"` // секунда после перехода: Sent и Answered — её счёты
	Sent           int64               `json:"sent,omitempty"`
	Answered       int64               `json:"answered,omitempty"`
	AnyAnswer      bool                `json:"any_answer,omitempty"`
	Invalid        bool                `json:"invalid,omitempty"`
	LatenessMs     float64             `json:"lateness_ms,omitempty"`
}

// restSteps — шаги, которые поодиночке никто не судит: в кадре они одной строкой.
const restSteps = -1

// holdStep — замеры после перехода: всей полки или одного её шага.
type holdStep struct {
	Requests   int64               `json:"r,omitempty"`
	Failed     int64               `json:"f,omitempty"`
	Samples    summary.Samples     `json:"s,omitzero"` // reply — ответы на команды двухканального потока
	WSReply    summary.Sample      `json:"w,omitzero"` // ответы на сообщения WebSocket
	Intended   histogram.Histogram `json:"i,omitzero"`
	StreamReqs int64               `json:"t,omitempty"`
	VoiceTurns int64               `json:"v,omitempty"`
	FirstWait  histogram.Histogram `json:"fw,omitzero"` // сколько уже ждут первого события открытые потоки
	ReplyWait  histogram.Histogram `json:"rw,omitzero"` // сколько уже ждут ответа ходы WebSocket
}

func (x *holdStep) add(o *holdStep) {
	x.Requests += o.Requests
	x.Failed += o.Failed
	for m := range x.Samples {
		x.Samples[m].Merge(&o.Samples[m])
	}
	x.WSReply.Merge(&o.WSReply)
	x.Intended.Merge(&o.Intended)
	x.StreamReqs += o.StreamReqs
	x.VoiceTurns += o.VoiceTurns
	x.FirstWait.Merge(&o.FirstWait)
	x.ReplyWait.Merge(&o.ReplyWait)
}

// step — замеры шага j этой секунды.
func (e *stageEvidence) step(j int) *holdStep {
	x := e.Steps[j]
	if x == nil {
		if e.Steps == nil {
			e.Steps = map[int]*holdStep{}
		}
		x = &holdStep{}
		e.Steps[j] = x
	}
	return x
}

// add — замеры другой части за ту же секунду. Секунда недостоверна, если опоздала хоть одна машина.
func (e *evidence) add(o *evidence) {
	e.InFlight += o.InFlight
	e.InFlightAvg += o.InFlightAvg
	e.Busy += o.Busy
	if e.Silent == "" {
		e.Silent = o.Silent
	}
	for id, from := range o.Stages {
		to := e.Stages[id]
		if to == nil {
			if e.Stages == nil {
				e.Stages = map[string]*stageEvidence{}
			}
			e.Stages[id] = from
			continue
		}
		for j, x := range from.Steps {
			to.step(j).add(x)
		}
		to.BeginMs = min(to.BeginMs, from.BeginMs)
		to.Planned += from.Planned
		to.UnsentDispatch += from.UnsentDispatch
		to.UnsentSlot += from.UnsentSlot
		to.Started += from.Started
		to.Lost += from.Lost
		to.Win.Merge(&from.Win)
		to.Post = to.Post || from.Post
		to.Sent += from.Sent
		to.Answered += from.Answered
		to.AnyAnswer = to.AnyAnswer || from.AnyAnswer
		to.Invalid = to.Invalid || from.Invalid
		to.LatenessMs = max(to.LatenessMs, from.LatenessMs)
	}
}

// drain забирает замеры, накопленные полкой к моменту now. Под h.mu.
func (h *hold) drain(s *holdStage, now time.Time) *stageEvidence {
	e := s.now
	s.now = &stageEvidence{}
	e.BeginMs = s.start.Sub(h.runStart).Milliseconds()
	e.AnyAnswer, s.anyAnswer = s.anyAnswer, false
	if h.maxFirstBound == 0 {
		return e // ожидание никто не судит
	}
	for j, open := range s.pending {
		for _, sent := range open {
			e.step(j).FirstWait.Record(histogram.Micros(now.Sub(sent)))
		}
	}
	for j, open := range s.waiting {
		for sent, n := range open {
			for range n {
				e.step(j).ReplyWait.Record(histogram.Micros(now.Sub(sent)))
			}
		}
	}
	return e
}

// collect — замеры открытых полок за секунду, которая кончилась в now. dispatchP99 — p99 задержки отправки её тиков.
func (h *hold) collect(now time.Time, sample summary.SelfSample, dispatchP99 float64) map[string]*stageEvidence {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := map[string]*stageEvidence{}
	for _, s := range h.stages {
		if s == nil || s.end != "" || s.start.IsZero() || now.Sub(s.start) > s.max+holdTransition {
			continue
		}
		e := h.drain(s, now)
		out[s.id] = e
		// Секунда ступени, которая уже кончилась: у частей, начавших её не с начала секунды прогона, она своя.
		sec := int64((now.Sub(s.start) - time.Second) / time.Second)
		if now.Sub(s.start) >= time.Second && sec >= int64(holdTransition/time.Second) {
			e.Post, e.Sent, e.Answered = true, s.sentBySecond[sec], s.answeredBySecond[sec]
			delete(s.sentBySecond, sec)
			delete(s.answeredBySecond, sec)
			if sample.SchedP99Ms > summary.InvalidSecondMs || s.late[sec] >= 2 {
				// Опоздание генератора — как у сводки: p99 планировщика или задержки отправки недостоверной секунды.
				e.Invalid, e.LatenessMs = true, max(sample.SchedP99Ms, dispatchP99)
				s.ownLateness = max(s.ownLateness, e.LatenessMs)
			}
		}
		for k := range s.late {
			if k <= sec {
				delete(s.late, k)
			}
		}
	}
	return out
}

// compact складывает шаги, которые поодиночке никто не судит и не показывает, в одну строку: кадр части остаётся
// небольшим и у плана на сотни операций.
func (h *hold) compact(stages map[string]*stageEvidence) {
	for _, e := range stages {
		var rest *holdStep
		for j, x := range e.Steps {
			if h.ownRow[j] {
				continue
			}
			if rest == nil {
				rest = &holdStep{}
			}
			rest.add(x)
			delete(e.Steps, j)
		}
		if rest != nil {
			e.Steps[restSteps] = rest // после обхода: добавленный ключ мог бы попасть в него сам
		}
	}
}

// absorb прибавляет замеры секунды e к полке s; inFlight — итераций в полёте у всего прогона. Под h.mu.
func (h *hold) absorb(s *holdStage, e *stageEvidence, inFlightAvg float64) {
	s.total.FirstWait, s.total.ReplyWait = histogram.Histogram{}, histogram.Histogram{}
	for j := range s.steps {
		s.steps[j].FirstWait, s.steps[j].ReplyWait = histogram.Histogram{}, histogram.Histogram{}
	}
	for j, x := range e.Steps {
		s.total.add(x)
		if j >= 0 && j < len(s.steps) {
			s.steps[j].add(x)
		}
	}
	s.planned += e.Planned
	s.unsentDispatch += e.UnsentDispatch
	s.unsentSlot += e.UnsentSlot
	s.started += e.Started
	s.lost += e.Lost
	s.win.Merge(&e.Win)
	s.answered = s.answered || e.AnyAnswer
	if e.Invalid {
		s.invalid++
		s.lateness = max(s.lateness, e.LatenessMs)
	}
	if e.Post {
		live := holdLiveSecond{sent: float64(e.Sent), answered: float64(e.Answered), inFlightAvg: inFlightAvg}
		if e.Invalid {
			live.invalid = 1
		}
		s.liveRing = append(s.liveRing, live)
		s.liveRing = s.liveRing[max(0, len(s.liveRing)-10):]
	}
}
