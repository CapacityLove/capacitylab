package summary

import (
	"maps"

	"capacitylab.dev/engine/internal/histogram"
)

// Ряды транзакций и операций (openspec/changes/archive/2026-12-21-live-series): снимок хода и timeline сводки несут итерации по
// транзакциям и запросы, ошибки и время ответа по операциям. Ряды выбираются по плану один раз: операции —
// Config.SeriesSteps, транзакции — первые SeriesWorkflowsMax id из Config.Workflows, годных для `workflows`.

// SeriesWorkflowsMax и SeriesStepsMax — пределы рядов, как у Worker (`SERIES_*_MAX`, shared/analysis/summary.ts).
const (
	SeriesWorkflowsMax = 8
	SeriesStepsMax     = 16
)

const (
	recentRing = 8   // секунд в кольце недавних гистограмм: окно снимка (5 s) и запас на поздние ответы
	maxBlocks  = 600 // блоков 2^k секунд на операцию; больше — соседние пары сливаются
)

// serSec — счёты рядов одной секунды.
type serSec struct {
	sent, failed [SeriesStepsMax]int64
	tx           [SeriesWorkflowsMax]int64
	total        int64
}

// series — учёт рядов в Collector. Под c.mu.
type series struct {
	pos      []int // индекс шага → место в рядах операций; -1 — не в рядах
	ops      []int // шаги рядов по порядку
	wf       []string
	wfPos    map[string]int
	done     []int64 // итерации по wf с начала нагрузки
	total    int64   // итерации всех нагрузочных workflow
	secs     []serSec
	ringSec  [recentRing]int // секунда, которую держит слот; -1 — пусто
	ring     [recentRing][]histogram.Histogram
	blockLen int                     // длина блока, s (2^k)
	blocks   [][]histogram.Histogram // по месту операции — блоки по времени отправки
}

func (s *series) init(cfg *Config) {
	s.pos = make([]int, len(cfg.Steps))
	for i := range s.pos {
		s.pos[i] = -1
	}
	for _, step := range cfg.SeriesSteps {
		// Имя операции в рядах — до 120 символов, как в `operations` сводки: длиннее Worker отбросил бы все ряды.
		if step >= 0 && step < len(s.pos) && s.pos[step] < 0 && len(s.ops) < SeriesStepsMax && len(cfg.Steps[step].Name) <= maxNameLen {
			s.pos[step] = len(s.ops)
			s.ops = append(s.ops, step)
		}
	}
	s.wfPos = map[string]int{}
	for _, id := range cfg.Workflows {
		if _, dup := s.wfPos[id]; submetricValue(id) && !dup && len(s.wf) < SeriesWorkflowsMax {
			s.wfPos[id] = len(s.wf)
			s.wf = append(s.wf, id)
		}
	}
	s.done = make([]int64, len(s.wf))
	for i := range s.ringSec {
		s.ringSec[i] = -1
	}
	s.blockLen = 1
	s.blocks = make([][]histogram.Histogram, len(s.ops))
}

func (s *series) sec(i int) *serSec {
	if i >= len(s.secs) {
		s.secs = append(s.secs, make([]serSec, i-len(s.secs)+1)...)
	}
	return &s.secs[i]
}

// record — ответ шага step, отправленного в секунду sec, µs.
func (s *series) record(step, sec int, us float64, failed bool) {
	if step < 0 || step >= len(s.pos) || s.pos[step] < 0 || sec < 0 {
		return
	}
	k := s.pos[step]
	x := s.sec(sec)
	x.sent[k]++
	if failed {
		x.failed[k]++
	}
	for sec/s.blockLen >= maxBlocks {
		s.halve()
	}
	b := sec / s.blockLen
	if b >= len(s.blocks[k]) {
		s.blocks[k] = append(s.blocks[k], make([]histogram.Histogram, b-len(s.blocks[k])+1)...)
	}
	s.blocks[k][b].Record(us)
	slot := sec % recentRing
	switch {
	case s.ringSec[slot] > sec:
		return // ответ старше кольца: в окно снимка он уже не попадёт
	case s.ringSec[slot] < sec:
		s.ringSec[slot] = sec
		s.ring[slot] = make([]histogram.Histogram, SeriesStepsMax)
	}
	s.ring[slot][k].Record(us)
}

// halve сливает соседние блоки попарно: длина блока удваивается.
func (s *series) halve() {
	for k, bl := range s.blocks {
		out := make([]histogram.Histogram, (len(bl)+1)/2)
		for i := range bl {
			out[i/2].Merge(&bl[i])
		}
		s.blocks[k] = out
	}
	s.blockLen *= 2
}

// finished — итерация нагрузочного workflow завершилась в секунду sec.
func (s *series) finished(workflow string, sec int) {
	s.total++
	x := s.sec(sec)
	x.total++
	if k, ok := s.wfPos[workflow]; ok {
		s.done[k]++
		x.tx[k]++
	}
}

// timeline дописывает ряды в точки timeline и возвращает их списки; без рядов — nil. Последняя точка забирает
// и итерации, завершившиеся после последней секунды с запросами.
func (s *series) timeline(points []TimelinePoint, steps []Step) *TimelineSeries {
	if len(points) == 0 || len(s.ops) == 0 && len(s.wf) == 0 {
		return nil
	}
	for i := range points {
		p := &points[i]
		from, to := int(p.TS), int(p.TS+p.Seconds)
		if i == len(points)-1 {
			to = max(to, len(s.secs))
		}
		var total int64
		p.Tx, p.OpSent, p.OpFailed, p.OpP95Ms = make([]int64, len(s.wf)), make([]int64, len(s.ops)), make([]int64, len(s.ops)), make([]float64, len(s.ops))
		for t := from; t < min(to, len(s.secs)); t++ {
			x := &s.secs[t]
			total += x.total
			for k := range s.wf {
				p.Tx[k] += x.tx[k]
			}
			for k := range s.ops {
				p.OpSent[k] += x.sent[k]
				p.OpFailed[k] += x.failed[k]
			}
		}
		p.TxTotal = ptr(total)
		for k := range s.ops {
			// p95 — по блокам, пересекающимся с точкой: начало блока < конца точки и конец блока > начала.
			var h histogram.Histogram
			for b := from / s.blockLen; b < len(s.blocks[k]) && b*s.blockLen < to; b++ {
				h.Merge(&s.blocks[k][b])
			}
			p.OpP95Ms[k] = quantileMs(&h, 0.95)
		}
	}
	ts := &TimelineSeries{Workflows: append([]string{}, s.wf...), Operations: []string{}}
	for _, step := range s.ops {
		ts.Operations = append(ts.Operations, steps[step].Name)
	}
	return ts
}

// LiveTransaction — итерации одной транзакции с начала нагрузки.
type LiveTransaction struct {
	Workflow   string `json:"workflow"`
	Iterations int64  `json:"iterations"`
}

// LiveOperation — операция в снимке: с начала нагрузки и p95 ответов последних секунд (`recent_p95_ms`).
type LiveOperation struct {
	Operation   string  `json:"operation"`
	Sent        int64   `json:"sent"`
	Failed      int64   `json:"failed"`
	RecentP95Ms float64 `json:"recent_p95_ms"`
	P50Ms       float64 `json:"p50_ms"`
	P95Ms       float64 `json:"p95_ms"`
	P99Ms       float64 `json:"p99_ms"`
	MaxMs       float64 `json:"max_ms"`
	// Reasons — провалы по причине с начала нагрузки: статус HTTP, исход сессии (media, timeout, closed…). Снимок и
	// кадр несут до LiveReasons ключей (CapReasons).
	Reasons map[string]int64 `json:"reasons,omitempty"`
}

// LiveReasons — причин провала операции в снимке.
const LiveReasons = 4

// CapReasons — до LiveReasons частых причин, остальные — other.
func CapReasons(reasons map[string]int64) map[string]int64 { return capCounts(reasons, LiveReasons) }

// LiveSeries — ряды снимка хода.
type LiveSeries struct {
	TransactionsTotal int64
	Transactions      []LiveTransaction
	Operations        []LiveOperation
	// MediaFailed — провалы медиаучастников по причине (token, connect, ice, disconnected, no_media).
	MediaFailed map[string]int64
}

// Live — ряды для снимка Worker: транзакции и операции с начала нагрузки, p95 операции — по ответам последних
// recent секунд до секунды sec (не включая её; 0 — ответов не было).
func (c *Collector) Live(sec, recent int) LiveSeries {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := LiveSeries{TransactionsTotal: c.ser.total}
	for k, id := range c.ser.wf {
		out.Transactions = append(out.Transactions, LiveTransaction{Workflow: id, Iterations: c.ser.done[k]})
	}
	for k, step := range c.ser.ops {
		st := &c.steps[step]
		var window histogram.Histogram
		for slot, at := range c.ser.ringSec {
			if at >= 0 && at >= sec-recent && at < sec {
				window.Merge(&c.ser.ring[slot][k])
			}
		}
		op := LiveOperation{Operation: c.cfg.Steps[step].Name, Sent: st.requests, Failed: st.failed,
			RecentP95Ms: quantileMs(&window, 0.95), P50Ms: quantileMs(&st.actual, 0.5), P95Ms: quantileMs(&st.actual, 0.95),
			P99Ms: quantileMs(&st.actual, 0.99)}
		if st.actual.Count > 0 {
			op.MaxMs = r3(st.actual.Max / 1000)
		}
		if len(st.reasons) > 0 {
			op.Reasons = maps.Clone(st.reasons)
		}
		out.Operations = append(out.Operations, op)
	}
	if len(c.x.media.failed) > 0 {
		out.MediaFailed = maps.Clone(c.x.media.failed)
	}
	return out
}
