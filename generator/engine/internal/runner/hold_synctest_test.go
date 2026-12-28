//go:build go1.25

package runner

import (
	"math"
	"math/rand/v2"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/simtarget"
	"capacitylab.dev/engine/internal/summary"
	"capacitylab.dev/engine/internal/verdict"
)

// Ступень нужной длины (design.md, «Возможности движка: ступень нужной длины») в пузыре testing/synctest на simtarget.

// sloP95 — SLO p95 < ms; окно стоп-условия длиннее прогона, чтобы ступень решал вердикт, а не остановка.
func sloP95(ms float64) *summary.StopConditions {
	return &summary.StopConditions{WindowSeconds: 3600,
		Conditions: []summary.StopCondition{{Label: "p95", Bounds: []summary.Bound{{Metric: summary.MetricLatency, Percentile: 95, MaxMs: ms}}}}}
}

// jitter — задержка ms ± 5%.
func jitter(ms float64) func(time.Duration, int, *rand.Rand) time.Duration {
	return func(_ time.Duration, _ int, rng *rand.Rand) time.Duration {
		return time.Duration(ms * (1 + 0.05*(2*rng.Float64()-1)) * float64(time.Millisecond))
	}
}

// calm — самоконтроль без задержки планировщика: тесты ступени не зависят от загрузки машины, на которой идут.
func calm() summary.SelfSample { return summary.SelfSample{} }

func holdOf(t *testing.T, st summary.StageSummary) string {
	t.Helper()
	if st.AdaptiveHold == nil {
		t.Fatalf("stage %s: no adaptive_hold", st.ID)
	}
	return st.AdaptiveHold.End
}

// Здоровая цель: каждая полка по 60 s закрывается pass на hold.min (20 s), разгоны идут как в плане, а прогон
// короче плана на сэкономленное.
func TestAdaptiveHoldClosesStablePassAtMin(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(31)
		target.Latency = jitter(20)
		raw := buildJob(t, planSpec{holdMin: 20, stop: sloP95(250), phases: []phase{
			{id: "r1", duration: 10, from: 0, to: 20},
			{id: "h1", after: 10, duration: 60, from: 20, to: 20},
			{id: "r2", after: 70, duration: 10, from: 20, to: 40},
			{id: "h2", after: 80, duration: 60, from: 40, to: 40},
		}})
		out := runJob(t, raw, target, 600, Options{sample: calm})
		if out.code != job.ExitOK || out.exitCode() != "0" {
			t.Fatalf("code %d, exit %q, reason %q", out.code, out.exitCode(), out.reason())
		}
		s := out.summary
		if len(s.Stages) != 4 || s.Stages[0].AdaptiveHold != nil || s.Stages[2].AdaptiveHold != nil {
			t.Fatalf("stages %+v", s.Stages)
		}
		for _, i := range []int{1, 3} {
			st := s.Stages[i]
			if holdOf(t, st) != "pass" || st.DurationS < 20 || st.DurationS > 22 || st.AdaptiveHold.MinS != 20 || st.AdaptiveHold.MaxS != 60 {
				t.Fatalf("stage %s: %+v, duration %v", st.ID, st.AdaptiveHold, st.DurationS)
			}
			if p := *st.Planned; math.Abs(float64(p)-st.TargetRPS*st.DurationS) > st.TargetRPS {
				t.Fatalf("stage %s: planned %d over %v s", st.ID, p, st.DurationS)
			}
		}
		if r2 := s.Stages[2]; r2.DurationS != 10 || *r2.Planned != 300 {
			t.Fatalf("r2 after the cut: duration %v, planned %d", r2.DurationS, *r2.Planned)
		}
		if s.DurationS > 70 || s.DurationS < 60 {
			t.Fatalf("run %v s", s.DurationS)
		}
	})
}

// Деградирующая ступень: 10 обработчиков по 50 ms держат 200/s, на 400/s очередь растёт, и ступень закрывается fail
// сразу после перехода, не дожидаясь стабильности. SLO ступени — стоп-условия прогона: прогон останавливается
// по slo_stop на ней в момент закрытия, следующая (выше) ступень не начинается.
func TestAdaptiveHoldFailsDegradingStageAtOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(32)
		target.Workers = 10
		target.Latency = jitter(50)
		raw := buildJob(t, planSpec{holdMin: 20, inFlight: 4000, stop: sloP95(250), phases: []phase{
			{id: "over", duration: 120, from: 400, to: 400},
			{id: "next", after: 120, duration: 60, from: 800, to: 800},
		}})
		out := runJob(t, raw, target, 900, Options{sample: calm, RequestTimeout: 30 * time.Second, StopGrace: time.Second})
		s := out.summary
		if out.code != job.ExitOK || out.reason() != "slo_stop" || s.SloStop == nil || s.SloStop.StageID != "over" || len(s.Stages) != 2 {
			t.Fatalf("code %d, reason %q, slo stop %+v", out.code, out.reason(), s.SloStop)
		}
		over := s.Stages[0]
		if holdOf(t, over) != "fail" || over.DurationS > 15 {
			t.Fatalf("over: %+v after %v s", over.AdaptiveHold, over.DurationS)
		}
		if next := s.Stages[1]; next.AdaptiveHold != nil || next.Requests != 0 || *next.Planned != 0 {
			t.Fatalf("next started: %+v, requests %d, planned %d", next.AdaptiveHold, next.Requests, *next.Planned)
		}
		// Остановка в момент закрытия: доработка 1 s, а не таймаут запроса 30 s окна SLO.
		if d := out.at.Sub(out.started); d > time.Duration(over.DurationS+3)*time.Second {
			t.Fatalf("summary after %v, stage closed at %v s", d, over.DurationS)
		}
	})
}

// Провал, которого окна SLO по ответам не видят: 2 итерации в полёте по 200 ms дают 10/s из 100/s, ответы быстрее
// SLO, но тики ждут слота. SLO шага судит intended (с ожиданием слота, как тики без слота), окно стоп-условия — время
// ответа. Вердикт ступени проваливает её и останавливает прогон сам.
func TestAdaptiveHoldSlotWaitFailStops(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(37)
		target.Latency = jitter(200)
		stop := &summary.StopConditions{WindowSeconds: 3600, Conditions: []summary.StopCondition{
			{Label: "get p95", Bounds: []summary.Bound{{Metric: summary.MetricLatency, Percentile: 95, MaxMs: 250}}, Operations: []string{"get"}}}}
		raw := buildJob(t, planSpec{holdMin: 20, inFlight: 2, stop: stop, phases: []phase{
			{id: "h1", duration: 60, from: 100, to: 100},
			{id: "h2", after: 60, duration: 60, from: 200, to: 200},
		}})
		out := runJob(t, raw, target, 600, Options{sample: calm, StopGrace: time.Second})
		s := out.summary
		if out.reason() != "slo_stop" || s.SloStop == nil || s.SloStop.StageID != "h1" || len(s.SloStop.Breached) != 1 {
			t.Fatalf("reason %q, slo stop %+v", out.reason(), s.SloStop)
		}
		h1 := s.Stages[0]
		if holdOf(t, h1) != "fail" || h1.DurationS > 15 || h1.LatencyMs.P99 > 250 {
			t.Fatalf("h1: %+v after %v s, p99 %v", h1.AdaptiveHold, h1.DurationS, h1.LatencyMs.P99)
		}
		if h2 := s.Stages[1]; h2.Requests != 0 {
			t.Fatalf("h2 sent %d", h2.Requests)
		}
	})
}

// Ползущая задержка: 20 ms растут на 5% в секунду и за 60 s не доходят до 800 ms. Вердикт pass, но окна не
// стабильны: ступень идёт до hold.max и закрывается «не определено (нестабильна)».
func TestAdaptiveHoldCreepingLatencyIsUnstable(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(33)
		target.Latency = func(elapsed time.Duration, _ int, _ *rand.Rand) time.Duration {
			return time.Duration(20 * math.Pow(1.05, elapsed.Seconds()) * float64(time.Millisecond))
		}
		raw := buildJob(t, planSpec{holdMin: 20, stop: sloP95(800), phases: []phase{{id: "h", duration: 60, from: 30, to: 30}}})
		out := runJob(t, raw, target, 300, Options{sample: calm})
		s := out.summary
		if out.code != job.ExitOK || len(s.Stages) != 1 {
			t.Fatalf("code %d, reason %q", out.code, out.reason())
		}
		if st := s.Stages[0]; holdOf(t, st) != "unstable" || st.AdaptiveHold.UnstableReason != "queue_runaway" || st.DurationS >= 60 || st.LatencyMs.P99 >= 800 {
			t.Fatalf("h: %+v, duration %v, p99 %v", st.AdaptiveHold, st.DurationS, st.LatencyMs.P99)
		}
	})
}

// Быстрая цель на живой проверке (21a, прогон 2): 20 it/s, ответы ~2 ms с логнормальным шумом, SLO p95 < 800 ms. p95
// окна из ~100 ответов гуляет больше ±10% от среднего, хотя до порога в сотни раз дальше: прежде ступень шла до
// hold.max и закрывалась «нестабильна». Пол полосы (1% порога, 8 ms) закрывает её pass на hold.min.
func TestAdaptiveHoldFastNoisyTargetPassesAtMin(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(42)
		target.Latency = func(_ time.Duration, _ int, rng *rand.Rand) time.Duration {
			ms := 1.5 * math.Exp(0.3*rng.NormFloat64())
			if rng.Float64() < 0.05 {
				ms += 2 + 6*rng.Float64() // редкие задержки сети и планировщика
			}
			return time.Duration(ms * float64(time.Millisecond))
		}
		raw := buildJob(t, planSpec{holdMin: 20, stop: sloP95(800), phases: []phase{{id: "s1", duration: 60, from: 20, to: 20}}})
		out := runJob(t, raw, target, 300, Options{sample: calm})
		if st := out.summary.Stages[0]; holdOf(t, st) != "pass" || st.DurationS < 20 || st.DurationS > 25 || st.LatencyMs.P95 > 10 {
			t.Fatalf("s1: %+v, duration %v, p95 %v", st.AdaptiveHold, st.DurationS, st.LatencyMs.P95)
		}
	})
}

// 2 it/s: окно растягивается до 25 s (50 ответов), минимум 73 ответа набирается к ~42 s, а три окна — к ~80 s:
// ступень в 180 s закрывается pass около 80-й секунды.
func TestAdaptiveHoldTwoIterationsPerSecond(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(34)
		target.Latency = jitter(10)
		raw := buildJob(t, planSpec{holdMin: 20, stop: sloP95(800), phases: []phase{{id: "slow", duration: 180, from: 2, to: 2}}})
		out := runJob(t, raw, target, 600, Options{sample: calm})
		s := out.summary
		if out.code != job.ExitOK || len(s.Stages) != 1 {
			t.Fatalf("code %d, reason %q", out.code, out.reason())
		}
		if st := s.Stages[0]; holdOf(t, st) != "pass" || st.DurationS < 80 || st.DurationS > 90 {
			t.Fatalf("slow: %+v, duration %v", st.AdaptiveHold, st.DurationS)
		}
	})
}

// Без SLO ступень закрывается по минимуму ответов и стабильности (pass), а fail сразу не бывает.
func TestAdaptiveHoldWithoutSLO(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(35)
		target.Latency = jitter(10)
		raw := buildJob(t, planSpec{holdMin: 20, phases: []phase{{id: "h", duration: 60, from: 20, to: 20}}})
		out := runJob(t, raw, target, 300, Options{sample: calm})
		if st := out.summary.Stages[0]; holdOf(t, st) != "pass" || st.DurationS < 20 || st.DurationS > 22 {
			t.Fatalf("h: %+v, duration %v", st.AdaptiveHold, st.DurationS)
		}
	})
}

// Остановка посреди полки: исход stopped, длина — до остановки.
func TestAdaptiveHoldStoppedMidStage(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(36)
		target.Latency = jitter(10)
		raw := buildJob(t, planSpec{holdMin: 50, stop: sloP95(800), phases: []phase{{id: "h", duration: 120, from: 20, to: 20}}})
		out := runWith(t, &simtarget.Worker{Job: raw, Token: "run-token", StopAfter: 15}, target, 600, Options{sample: calm})
		if st := out.summary.Stages[0]; holdOf(t, st) != "stopped" {
			t.Fatalf("h: %+v, reason %q", st.AdaptiveHold, out.reason())
		}
	})
}

// Генератор не успевает (p99 планировщика 12 ms каждую секунду): ступень закрывается «не довёз» на hold.min, а не
// идёт до hold.max и не засчитывается pass.
func TestAdaptiveHoldNotDeliveredWhenSchedulerIsLate(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(38)
		target.Latency = jitter(10)
		raw := buildJob(t, planSpec{holdMin: 20, stop: sloP95(800), phases: []phase{{id: "h", duration: 60, from: 20, to: 20}}})
		late := func() summary.SelfSample { return summary.SelfSample{SchedP99Ms: 12} }
		out := runJob(t, raw, target, 300, Options{sample: late})
		st := out.summary.Stages[0]
		if holdOf(t, st) != "not_delivered" || st.DurationS < 20 || st.DurationS > 21 {
			t.Fatalf("h: %+v, duration %v", st.AdaptiveHold, st.DurationS)
		}
		// Одно опоздание генератора у полки и сводки: вердикт сводки совпадает с тем, чем закрылась полка.
		v := verdict.Stage(st, verdict.Options{Conditions: sloP95(800).Conditions, InvalidSeconds: float64(st.InvalidSeconds)})
		if st.LatenessMs == nil || *st.LatenessMs != 12 || string(v.Outcome) != holdOf(t, st) {
			t.Fatalf("lateness %v, summary verdict %+v", st.LatenessMs, v)
		}
	})
}

// Насыщенная цель на живой проверке (прогон 4ca86f38): 10 обработчиков по 50 ms держат 200/s, полка 400/s после
// разгона, генератор опаздывает на 8 ms каждую секунду (машина занята тысячами итераций в полёте). Задержка выше
// порога в разы больше опоздания генератора — fail по SLO, а не «не довёз»; slo_stop называет полку, а не разгон
// перед ней (окно стоп-условия 20 s разгон в 10 s не судит); planned — частота плана на фактическую длину полки,
// тики без слота — unsent_slot.
func TestAdaptiveHoldSaturatedTargetFailsNotUndelivered(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(39)
		target.Workers = 10
		target.Latency = jitter(50)
		stop := &summary.StopConditions{WindowSeconds: 20,
			Conditions: []summary.StopCondition{{Label: "p95", Bounds: []summary.Bound{{Metric: summary.MetricLatency, Percentile: 95, MaxMs: 200}}}}}
		raw := buildJob(t, planSpec{holdMin: 20, inFlight: 600, stop: stop, phases: []phase{
			{id: "ramp", duration: 10, from: 150, to: 400},
			{id: "hold", after: 10, duration: 60, from: 400, to: 400},
			{id: "next", after: 70, duration: 60, from: 500, to: 500},
		}})
		late := func() summary.SelfSample { return summary.SelfSample{SchedP99Ms: 8} }
		out := runJob(t, raw, target, 900, Options{sample: late, RequestTimeout: 30 * time.Second, StopGrace: time.Second})
		s := out.summary
		if out.reason() != "slo_stop" || s.SloStop == nil || s.SloStop.StageID != "hold" || len(s.SloStop.Breached) != 1 {
			t.Fatalf("reason %q, slo stop %+v", out.reason(), s.SloStop)
		}
		hold := s.Stages[1]
		if holdOf(t, hold) != "fail" || hold.LatenessMs == nil || *hold.LatenessMs != 8 {
			t.Fatalf("hold: %+v, lateness %v", hold.AdaptiveHold, hold.LatenessMs)
		}
		if v := verdict.Stage(hold, verdict.Options{Conditions: stop.Conditions, InvalidSeconds: float64(hold.InvalidSeconds)}); v.Outcome != verdict.Fail || v.NotDelivered == nil {
			t.Fatalf("summary verdict %+v", v)
		}
		if p := float64(*hold.Planned); math.Abs(p-400*hold.DurationS) > 400 || *hold.UnsentSlot == 0 {
			t.Fatalf("hold: planned %v over %v s, unsent slot %d", p, hold.DurationS, *hold.UnsentSlot)
		}
		if next := s.Stages[2]; next.Requests != 0 || *next.Planned != 0 {
			t.Fatalf("next: requests %d, planned %d", next.Requests, *next.Planned)
		}
	})
}

// Полка, закрытая «не довёз» при занятых слотах: planned — частота плана на её длину до закрытия, а не число
// отправленных; просроченные тики без слота — unsent_slot.
func TestAdaptiveHoldCutCountsTicksWithoutSlot(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(40)
		target.Workers = 10
		target.Latency = jitter(50)
		late := func() summary.SelfSample { return summary.SelfSample{SchedP99Ms: 8} }
		raw := buildJob(t, planSpec{holdMin: 20, inFlight: 100, stop: sloP95(600_000), phases: []phase{
			{id: "h", duration: 60, from: 300, to: 300},
		}})
		out := runJob(t, raw, target, 600, Options{sample: late, RequestTimeout: 30 * time.Second, StopGrace: time.Second})
		h := out.summary.Stages[0]
		if holdOf(t, h) != "not_delivered" || h.DurationS < 20 || h.DurationS > 21 {
			t.Fatalf("h: %+v after %v s", h.AdaptiveHold, h.DurationS)
		}
		// Сводка судит полку так же, как вердикт по ходу: тики без слота не делают цель узким местом.
		if v := verdict.Stage(h, verdict.Options{Conditions: sloP95(600_000).Conditions, InvalidSeconds: float64(h.InvalidSeconds)}); string(v.Outcome) != holdOf(t, h) {
			t.Fatalf("summary verdict %+v, hold %s", v, holdOf(t, h))
		}
		sent := *h.Planned - *h.UnsentSlot - *h.UnsentDispatch
		if p := float64(*h.Planned); math.Abs(p-300*h.DurationS) > 300 || *h.UnsentSlot < 1000 || sent > 4500 {
			t.Fatalf("h: planned %v over %v s, unsent slot %d, sent %d", p, h.DurationS, *h.UnsentSlot, sent)
		}
	})
}

// Полка короче перехода и трёх окон (10 s) стабильной не станет: идёт по расписанию без adaptive_hold.
func TestAdaptiveHoldShortHoldRunsAsWritten(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(41)
		target.Latency = jitter(10)
		raw := buildJob(t, planSpec{holdMin: 20, stop: sloP95(800), phases: []phase{
			{id: "first", duration: 10, from: 20, to: 20},
			{id: "h", after: 10, duration: 60, from: 20, to: 20},
		}})
		out := runJob(t, raw, target, 300, Options{sample: calm})
		s := out.summary
		if s.Stages[0].AdaptiveHold != nil || s.Stages[0].DurationS != 10 || holdOf(t, s.Stages[1]) != "pass" {
			t.Fatalf("first %+v (%v s), h %+v", s.Stages[0].AdaptiveHold, s.Stages[0].DurationS, s.Stages[1].AdaptiveHold)
		}
	})
}
