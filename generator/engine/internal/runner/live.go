package runner

import (
	"math"
	"time"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/summary"
	"capacitylab.dev/engine/internal/verdict"
)

// Живой ход (design.md, «Реализация (задача 20)»): закрытая полка нужной длины или ступень поиска уходит в снимке
// Worker с вердиктом verdict.Stage, который движок уже вынес по ходу полки. Источник правды — сводка.
const liveLimit = 16 // последних закрытых ступеней в снимке: Worker копит их по id

// seriesStepsOf — операции рядов: операции плана по его порядку, вызванные шагами нагрузочных workflow, до 16.
func seriesStepsOf(p *plan.Plan, stepIndex map[string]int) []int {
	called := map[string]bool{}
	for i := range p.Workflows {
		w := &p.Workflows[i]
		if w.Role == "background" {
			continue
		}
		for _, st := range w.Program.Steps {
			called[st.OperationID] = true
		}
		if w.Program.Program != nil {
			for _, sw := range w.Program.Program.Workflows {
				for _, n := range sw.Steps {
					if n.Kind == "request" && n.Request != nil {
						called[n.Request.OperationID] = true
					}
				}
			}
		}
	}
	var out []int
	for _, op := range p.Operations {
		if i, ok := stepIndex[op.ID]; ok && called[op.ID] && len(out) < summary.SeriesStepsMax {
			out = append(out, i)
		}
	}
	return out
}

// closeLive — полка s закрылась в момент now с вердиктом v ("" — без вердикта, target_stop поиска). Под h.mu.
func (h *hold) closeLive(s *holdStage, now time.Time, v verdict.Outcome) {
	p95 := 0.0
	if s.total.Samples[summary.MetricLatency].Hist.Count > 0 {
		p95 = math.Round(math.Max(0, s.total.Samples[summary.MetricLatency].Hist.Quantile(0.95))) / 1000
	}
	var firstP95 *float64
	if s.total.Samples[summary.MetricFirstEvent].Hist.Count > 0 {
		f := math.Round(math.Max(0, s.total.Samples[summary.MetricFirstEvent].Hist.Quantile(0.95))) / 1000
		firstP95 = &f
	}
	ms := func(d time.Duration) float64 { return float64(d.Milliseconds()) / 1000 } // секунды, три знака
	h.live = append(h.live, job.LiveStage{ID: s.id, StartS: ms(s.start.Sub(h.runStart)), DurationS: ms(min(now.Sub(s.start), s.max)),
		RPS: s.rate, Requests: s.total.Requests, Failed: s.total.Failed, P95Ms: p95, FirstEventP95Ms: firstP95, Verdict: string(v), End: s.end, Steps: h.liveSteps(s)})
}

// decided — решение поиска по ступени, закрытой последней. Под h.mu.
func (h *hold) decided(d summary.SearchDecision) {
	if n := len(h.live); n > 0 && h.live[n-1].ID == d.Stage {
		h.live[n-1].Decision = &d
	}
}

// liveStages — последние закрытые ступени для снимка; nil — полок нет или ни одна не закрылась.
func (h *hold) liveStages() []job.LiveStage {
	if h == nil {
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]job.LiveStage(nil), h.live[max(0, len(h.live)-liveLimit):]...)
}

// liveSteps — [запросы, ошибки, p95 мс] операций рядов полки s. Под h.mu.
func (h *hold) liveSteps(s *holdStage) [][3]float64 {
	if len(h.seriesSteps) == 0 {
		return nil
	}
	out := make([][3]float64, 0, len(h.seriesSteps))
	for _, j := range h.seriesSteps {
		if j < 0 || j >= len(s.steps) {
			out = append(out, [3]float64{})
			continue
		}
		x := &s.steps[j]
		p95 := 0.0
		if x.Samples[summary.MetricLatency].Hist.Count > 0 {
			p95 = math.Round(math.Max(0, x.Samples[summary.MetricLatency].Hist.Quantile(0.95))) / 1000
		}
		out = append(out, [3]float64{float64(x.Requests), float64(x.Failed), p95})
	}
	return out
}

// liveStages — закрытые ступени снимка: поиска комнат или полок нужной длины.
func (r *runner) liveStages() []job.LiveStage {
	if r.rooms != nil {
		return r.rooms.liveStages()
	}
	return r.hold.liveStages()
}
