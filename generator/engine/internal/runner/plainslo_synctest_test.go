//go:build go1.25

package runner

import (
	"math/rand/v2"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/simtarget"
	"capacitylab.dev/engine/internal/summary"
)

// Регрессия живого прогона: лестница `--start-rps 50 --stages 50:10s,150:10s,300:10s,300:30s` без --adaptive-hold
// и стоп-условие `p95: 200ms, errors: 5%` (окно 20 s) на всё или на workflow; цель держит 200 it/s, таймаут запроса
// штатный (60 s). Окно ждало таймаут запроса после своего конца, и на минутной лестнице по ходу прогона не
// проверялось ни одно: прогон доходил до конца с кодом 0, и Worker отбрасывал slo_stop. Теперь окно проверяется,
// когда на его запросы пришли ответы: прогон останавливается на ступени 300/s, slo_stop называет stage_3 и p95.
func TestPlainLadderStopsBySLO(t *testing.T) {
	for _, tc := range []struct {
		name      string
		workflows []string
	}{{"unscoped", nil}, {"workflow scoped", []string{"w"}}} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				target := simtarget.New(41)
				target.Workers = 5
				target.Latency = func(time.Duration, int, *rand.Rand) time.Duration { return 25 * time.Millisecond }
				raw := buildJob(t, planSpec{inFlight: 1200,
					phases: []phase{
						{id: "stage_1", duration: 10, from: 50, to: 50},
						{id: "stage_2", after: 10, duration: 10, from: 50, to: 150},
						{id: "stage_3", after: 20, duration: 10, from: 150, to: 300},
						{id: "stage_4", after: 30, duration: 30, from: 300, to: 300},
					},
					stop: &summary.StopConditions{WindowSeconds: 20, Conditions: []summary.StopCondition{
						{Label: "stub", Bounds: []summary.Bound{{Metric: summary.MetricLatency, Percentile: 95, MaxMs: 200}}, ErrorRatio: 0.05, Workflows: tc.workflows}}},
				})
				out := runJob(t, raw, target, 600, Options{sample: calm})
				s := out.summary
				if out.reason() != "slo_stop" || out.exitCode() != "99" || s.SloStop == nil || s.SloStop.StageID != "stage_3" ||
					len(s.SloStop.Breached) != 1 || !strings.HasPrefix(s.SloStop.Breached[0], "stub: p95 ") {
					t.Fatalf("reason %q, exit %q, slo stop %+v", out.reason(), out.exitCode(), s.SloStop)
				}
				// Ответы stage_3 приходят за секунды после её конца (30 s): остановка в начале stage_4, а не в конце плана.
				if s.DurationS > 40 {
					t.Fatalf("stopped after %v s", s.DurationS)
				}
			})
		})
	}
}

// Здоровая цель на той же лестнице: окна проверяются по ходу, но остановки нет, прогон доходит до конца.
func TestPlainLadderHealthyRunsToEnd(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(42)
		target.Latency = func(time.Duration, int, *rand.Rand) time.Duration { return 25 * time.Millisecond }
		raw := buildJob(t, planSpec{inFlight: 1200,
			phases: []phase{
				{id: "stage_1", duration: 10, from: 50, to: 50},
				{id: "stage_2", after: 10, duration: 10, from: 50, to: 150},
				{id: "stage_3", after: 20, duration: 10, from: 150, to: 300},
				{id: "stage_4", after: 30, duration: 30, from: 300, to: 300},
			},
			stop: &summary.StopConditions{WindowSeconds: 20, Conditions: []summary.StopCondition{
				{Label: "stub", Bounds: []summary.Bound{{Metric: summary.MetricLatency, Percentile: 95, MaxMs: 200}}, ErrorRatio: 0.05, Workflows: []string{"w"}}}},
		})
		out := runJob(t, raw, target, 600, Options{sample: calm})
		if out.reason() != "" || out.exitCode() != "0" || out.summary.SloStop != nil || out.summary.DurationS < 60 {
			t.Fatalf("reason %q, exit %q, slo stop %+v, duration %v", out.reason(), out.exitCode(), out.summary.SloStop, out.summary.DurationS)
		}
	})
}

// Со ступенью нужной длины окна не судят только разгон прямо перед полкой: хвостовой разгон после последней полки
// судят, как без полок, и его провал останавливает прогон по slo_stop на нём.
func TestAdaptiveHoldTrailingRampStopsBySLO(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(43)
		target.Workers = 5
		target.Latency = func(time.Duration, int, *rand.Rand) time.Duration { return 25 * time.Millisecond }
		raw := buildJob(t, planSpec{holdMin: 20, inFlight: 1200,
			phases: []phase{
				{id: "h1", duration: 30, from: 50, to: 50},
				{id: "tail", after: 30, duration: 20, from: 50, to: 600},
			},
			stop: &summary.StopConditions{WindowSeconds: 20, Conditions: []summary.StopCondition{
				{Label: "stub", Bounds: []summary.Bound{{Metric: summary.MetricLatency, Percentile: 95, MaxMs: 200}}}}},
		})
		out := runJob(t, raw, target, 600, Options{sample: calm})
		s := out.summary
		if out.reason() != "slo_stop" || out.exitCode() != "99" || s.SloStop == nil || s.SloStop.StageID != "tail" {
			t.Fatalf("reason %q, exit %q, slo stop %+v", out.reason(), out.exitCode(), s.SloStop)
		}
	})
}
