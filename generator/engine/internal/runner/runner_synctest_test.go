//go:build go1.25

package runner

import (
	"math"
	"math/rand/v2"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/simtarget"
	"capacitylab.dev/engine/internal/summary"
)

// Сквозные прогоны собранного движка (job → dispatch → workflow → httpc → stop → summary) в пузыре
// testing/synctest (design.md, «Симуляция длинных прогонов в псевдовремени»): цель и Worker — in-memory
// simtarget, часы виртуальные, часы прогона идут доли секунды. Собираются только Go ≥ 1.25 (CI).

const soakSeconds = 10_800

// soakTarget — задержка плавно растёт с 80 ms до 180 ms за 3 часа, шум ±5 ms.
func soakTarget(seed uint64) *simtarget.Target {
	target := simtarget.New(seed)
	target.Latency = func(elapsed time.Duration, _ int, rng *rand.Rand) time.Duration {
		base := 80 + 100*elapsed.Seconds()/soakSeconds
		ms := math.Max(1, base+rng.NormFloat64()*5)
		return time.Duration(ms * float64(time.Millisecond))
	}
	return target
}

// quarters — средняя медиана таймлайна по четвертям прогона.
func quarters(points []summary.TimelinePoint, total float64) [4]float64 {
	var sum [4]float64
	var n [4]int
	for _, p := range points {
		q := min(int(4*p.TS/total), 3)
		sum[q] += p.MedMs
		n[q]++
	}
	var out [4]float64
	for i := range out {
		if n[i] > 0 {
			out[i] = sum[i] / float64(n[i])
		}
	}
	return out
}

func TestSoakThreeHoursDrift(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		raw := buildJob(t, planSpec{phases: []phase{{id: "soak", duration: soakSeconds, from: 5, to: 5}}})
		out := runJob(t, raw, soakTarget(11), soakSeconds+120, Options{})
		if out.code != job.ExitOK || out.exitCode() != "0" || out.results != 1 {
			t.Fatalf("code %d, exit %q, reason %q, results %d", out.code, out.exitCode(), out.reason(), out.results)
		}
		s := out.summary
		if s.Requests != 54_000 || s.FailedRate != 0 {
			t.Fatalf("requests %d, failed %v", s.Requests, s.FailedRate)
		}
		if n := len(s.Timeline); n == 0 || n > 300 {
			t.Fatalf("timeline %d points", n)
		}
		if out.bytes > summary.MaxBytes {
			t.Fatalf("summary %d bytes", out.bytes)
		}
		q := quarters(s.Timeline, soakSeconds)
		if !(q[0] < q[1] && q[1] < q[2] && q[2] < q[3]) || q[0] < 80 || q[0] > 110 || q[3] < 150 || q[3] > 190 {
			t.Fatalf("quarters %v", q)
		}
		if d := out.at.Sub(out.started); d > (soakSeconds+120)*time.Second {
			t.Fatalf("summary after %v", d)
		}
	})
}

// Тот же soak с MAX_SECONDS в час: нагрузка обрывается ровно в срок, сводка часа уходит с исходом обрыва.
func TestSoakHonoursMaxSeconds(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		raw := buildJob(t, planSpec{phases: []phase{{id: "soak", duration: soakSeconds, from: 5, to: 5}}})
		out := runJob(t, raw, soakTarget(12), 3600, Options{})
		if out.code != job.ExitOK || out.exitCode() != "1" || out.reason() != "max_seconds reached" {
			t.Fatalf("code %d, exit %q, reason %q", out.code, out.exitCode(), out.reason())
		}
		if d := out.at.Sub(out.started); d < time.Hour || d > time.Hour+time.Second {
			t.Fatalf("summary after %v", d)
		}
		if s := out.summary; s.Requests < 17_990 || s.Requests > 18_000 || s.DurationS < 3599 || s.DurationS > 3601 {
			t.Fatalf("requests %d, duration %v", s.Requests, s.DurationS)
		}
	})
}

// Лестница против цели с очередью: 10 обработчиков по 50 ms держат 200 запросов в секунду. На 400/s очередь
// растёт, p95 выходит за 250 ms, и стоп-условие клиента останавливает прогон на четвёртой ступени.
func TestStaircaseQueueingStopsBySLO(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(21)
		target.Workers = 10
		target.Latency = func(time.Duration, int, *rand.Rand) time.Duration { return 50 * time.Millisecond }
		raw := buildJob(t, planSpec{inFlight: 2000,
			phases: []phase{
				{id: "s1", duration: 30, from: 50, to: 50},
				{id: "s2", after: 30, duration: 30, from: 100, to: 100},
				{id: "s3", after: 60, duration: 30, from: 150, to: 150},
				{id: "s4", after: 90, duration: 60, from: 400, to: 400},
			},
			stop: &summary.StopConditions{WindowSeconds: 5,
				Conditions: []summary.StopCondition{{Label: "p95", Bounds: []summary.Bound{{Metric: summary.MetricLatency, Percentile: 95, MaxMs: 250}}}}},
		})
		out := runJob(t, raw, target, 600, Options{RequestTimeout: 5 * time.Second, StopGrace: time.Second})
		if out.code != job.ExitOK || out.exitCode() != "99" || out.reason() != "slo_stop" {
			t.Fatalf("code %d, exit %q, reason %q", out.code, out.exitCode(), out.reason())
		}
		s := out.summary
		if s.SloStop == nil || s.SloStop.StageID != "s4" || s.TargetStop != nil {
			t.Fatalf("slo stop %+v, target stop %+v", s.SloStop, s.TargetStop)
		}
		if len(s.Stages) != 4 {
			t.Fatalf("stages %d", len(s.Stages))
		}
		for _, st := range s.Stages[:3] {
			if st.LatencyMs.P95 > 100 || st.Planned == nil || *st.Planned != st.Requests {
				t.Fatalf("stage %s: p95 %v ms, planned %v, requests %d", st.ID, st.LatencyMs.P95, st.Planned, st.Requests)
			}
		}
		s4 := s.Stages[3]
		if s4.LatencyMs.P95 <= 250 || s4.Planned == nil || *s4.Planned >= 24_000 {
			t.Fatalf("s4: p95 %v ms, planned %v", s4.LatencyMs.P95, s4.Planned)
		}
		// Остановка — вскоре после первого окна s4: окно 5 s, таймаут запроса 5 s, доработка 1 s. Перегруженная цель
		// отвечает таймаутами с 95-й секунды, и через 10 s сработал бы и target_stop: SLO обязан успеть раньше.
		if d := out.at.Sub(out.started); d < 99*time.Second || d > 104*time.Second {
			t.Fatalf("summary after %v", d)
		}
	})
}

// Ступени короче окна стоп-условия (10 s при окне 20 s) судятся целиком, когда закрываются: лестница против цели
// на 200/s останавливается по SLO на ступени 400/s, а не доходит до конца.
func TestShortStagesStillStopBySLO(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(22)
		target.Workers = 10
		target.Latency = func(time.Duration, int, *rand.Rand) time.Duration { return 50 * time.Millisecond }
		raw := buildJob(t, planSpec{inFlight: 4000,
			phases: []phase{
				{id: "s1", duration: 10, from: 50, to: 50},
				{id: "s2", after: 10, duration: 10, from: 100, to: 100},
				{id: "s3", after: 20, duration: 10, from: 400, to: 400},
				{id: "s4", after: 30, duration: 10, from: 500, to: 500},
				{id: "s5", after: 40, duration: 10, from: 600, to: 600},
			},
			stop: &summary.StopConditions{WindowSeconds: 20,
				Conditions: []summary.StopCondition{{Label: "p95", Bounds: []summary.Bound{{Metric: summary.MetricLatency, Percentile: 95, MaxMs: 250}}}}},
		})
		out := runJob(t, raw, target, 600, Options{sample: calm, RequestTimeout: 30 * time.Second, StopGrace: time.Second})
		s := out.summary
		if out.reason() != "slo_stop" || s.SloStop == nil || s.SloStop.StageID != "s3" {
			t.Fatalf("reason %q, slo stop %+v", out.reason(), s.SloStop)
		}
	})
}

// Хвост последней ступени, не кратный окну (30 s при окне 20 s: окна 20 и 10 s), тоже судится: задержка выходит
// за порог только в последние 10 s прогона — slo_stop на этой ступени с кодом 99 (иначе Worker отбросит slo_stop),
// хотя последнее окно кончается вместе с нагрузкой и таймаут запроса штатный (60 s).
func TestLastStageTailStopsBySLO(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(23)
		target.Latency = func(elapsed time.Duration, _ int, _ *rand.Rand) time.Duration {
			if elapsed >= 51*time.Second {
				return 500 * time.Millisecond
			}
			return 20 * time.Millisecond
		}
		raw := buildJob(t, planSpec{
			phases: []phase{
				{id: "s1", duration: 30, from: 50, to: 50},
				{id: "s2", after: 30, duration: 30, from: 50, to: 50},
			},
			stop: &summary.StopConditions{WindowSeconds: 20,
				Conditions: []summary.StopCondition{{Label: "p95", Bounds: []summary.Bound{{Metric: summary.MetricLatency, Percentile: 95, MaxMs: 250}}}}},
		})
		out := runJob(t, raw, target, 600, Options{sample: calm, StopGrace: time.Second})
		s := out.summary
		if out.reason() != "slo_stop" || out.exitCode() != "99" || s.SloStop == nil || s.SloStop.StageID != "s2" || len(s.SloStop.Breached) != 1 {
			t.Fatalf("reason %q, slo stop %+v", out.reason(), s.SloStop)
		}
	})
}

// Цель перестаёт принимать соединения с 60-й секунды: target_stop после ≥ 10 запросов без ответа подряд за ≥ 10 s.
func TestTargetFaultStopsTheRun(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(31)
		target.Down = func(elapsed time.Duration) bool { return elapsed >= 60*time.Second }
		raw := buildJob(t, planSpec{phases: []phase{{id: "s", duration: 180, from: 20, to: 20}}})
		out := runJob(t, raw, target, 600, Options{})
		if out.code != job.ExitOK || out.exitCode() != "99" || out.reason() != "target_stop: no_response" {
			t.Fatalf("code %d, exit %q, reason %q", out.code, out.exitCode(), out.reason())
		}
		s := out.summary
		if s.TargetStop == nil || s.TargetStop.Reason != "no_response" || s.SloStop != nil {
			t.Fatalf("target stop %+v, slo stop %+v", s.TargetStop, s.SloStop)
		}
		if n := failures(s, "no_response"); n < 10 {
			t.Fatalf("no_response %d", n)
		}
		if d := out.at.Sub(out.started); d < 70*time.Second || d > 72*time.Second {
			t.Fatalf("summary after %v", d)
		}
		if s.Requests > 72*20 {
			t.Fatalf("requests %d: load went on after the stop", s.Requests)
		}
	})
}

// Сбой на 30 ms и ответы по 20 s — не повод останавливать прогон: ответы между отказами рвут серию, а
// медленные ответы в пути детектор не видит.
func TestShortBlipAndSlowTargetDoNotStop(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(41)
		target.Down = func(elapsed time.Duration) bool {
			return elapsed >= 30*time.Second && elapsed < 30*time.Second+30*time.Millisecond
		}
		target.Latency = func(elapsed time.Duration, _ int, _ *rand.Rand) time.Duration {
			if elapsed >= 40*time.Second && elapsed < 41*time.Second {
				return 20 * time.Second
			}
			return 10 * time.Millisecond
		}
		raw := buildJob(t, planSpec{phases: []phase{{id: "s", duration: 60, from: 100, to: 100}}})
		out := runJob(t, raw, target, 600, Options{})
		if out.code != job.ExitOK || out.exitCode() != "0" || out.reason() != "" {
			t.Fatalf("code %d, exit %q, reason %q", out.code, out.exitCode(), out.reason())
		}
		s := out.summary
		if s.TargetStop != nil || s.Requests != 6000 {
			t.Fatalf("target stop %+v, requests %d", s.TargetStop, s.Requests)
		}
		if n := failures(s, "no_response"); n < 1 || n > 5 {
			t.Fatalf("no_response %d", n)
		}
		if s.LatencyMs.Max < 19_000 {
			t.Fatalf("max latency %v ms: slow answers were not waited for", s.LatencyMs.Max)
		}
	})
}

// Таймаут шага: 30% ответов зависают на 10 s, шаг ждёт 500 ms. Зависшие учтены как timeout, ответы между
// ними не дают серии без ответа, и прогон идёт до конца.
func TestRequestTimeouts(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(51)
		target.Latency = func(_ time.Duration, _ int, rng *rand.Rand) time.Duration {
			if rng.Float64() < 0.3 {
				return 10 * time.Second
			}
			return 10 * time.Millisecond
		}
		raw := buildJob(t, planSpec{timeoutMs: 500, phases: []phase{{id: "s", duration: 60, from: 20, to: 20}}})
		out := runJob(t, raw, target, 600, Options{})
		if out.code != job.ExitOK || out.exitCode() != "0" {
			t.Fatalf("code %d, exit %q, reason %q", out.code, out.exitCode(), out.reason())
		}
		s := out.summary
		timeouts := failures(s, "timeout")
		if s.Requests != 1200 || timeouts < 300 || timeouts > 420 || s.Statuses["0"] != timeouts {
			t.Fatalf("requests %d, timeouts %d, statuses %v", s.Requests, timeouts, s.Statuses)
		}
		if s.LatencyMs.Max < 499 || s.LatencyMs.Max > 520 {
			t.Fatalf("max latency %v ms", s.LatencyMs.Max)
		}
		if strings.Contains(out.reason(), "target_stop") || s.TargetStop != nil {
			t.Fatalf("false target stop")
		}
	})
}

// Команда stop посреди прогона (задача 12a): Worker отвечает stop на 30-й снимок, движок прекращает тики,
// дожидается итераций в полёте и досылает сводку того, что успел, за ≤ 10 s с кодом 0.
func TestStopCommandMidRun(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(61)
		target.Latency = func(time.Duration, int, *rand.Rand) time.Duration { return 20 * time.Millisecond }
		raw := buildJob(t, planSpec{phases: []phase{{id: "s", duration: 600, from: 20, to: 20}}})
		w := &simtarget.Worker{Job: raw, Token: "run-token", StopAfter: 30}
		out := runWith(t, w, target, 900, Options{})
		if out.code != job.ExitOK || out.exitCode() != "0" || out.reason() != "stopped" || out.results != 1 {
			t.Fatalf("code %d, exit %q, reason %q, results %d", out.code, out.exitCode(), out.reason(), out.results)
		}
		n, last, stopAt := w.Progress()
		if n < 30 || stopAt.IsZero() || !strings.Contains(string(last), `"schema":"capacitylab.progress/2"`) {
			t.Fatalf("snapshots %d, last %s, stop at %v", n, last, stopAt)
		}
		if d := out.at.Sub(stopAt); d < 0 || d > 10*time.Second {
			t.Fatalf("summary %v after the stop command", d)
		}
		if d := stopAt.Sub(out.started); d < 29*time.Second || d > 32*time.Second {
			t.Fatalf("stop command after %v", d)
		}
		s := out.summary
		if s.Requests < 29*20 || s.Requests > 32*20 || s.FailedRate != 0 || s.TargetStop != nil || s.SloStop != nil {
			t.Fatalf("requests %d, failed %v, target stop %+v, slo stop %+v", s.Requests, s.FailedRate, s.TargetStop, s.SloStop)
		}
	})
}
