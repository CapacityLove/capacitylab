package verdict

import (
	"testing"
	"time"

	"capacitylab.dev/engine/internal/histogram"
	"capacitylab.dev/engine/internal/summary"
)

func tpotStage(samples int, tp time.Duration, noTpot int64) summary.StageSummary {
	var h histogram.Histogram
	for i := 0; i < samples; i++ {
		h.Record(float64(tp) / float64(time.Microsecond))
	}
	return summary.StageSummary{DurationS: 10, StartRPS: 10, TargetRPS: 10, Requests: int64(samples) + noTpot,
		Stream: &summary.StreamSummary{Requests: int64(samples) + noTpot, TPOTHist: summary.Encode(&h, histogram.Scale), NoTPOT: &noTpot}}
}

func TestStageVerdictTPOT(t *testing.T) {
	conds := []summary.StopCondition{{Label: "tpot", Bounds: []summary.Bound{{Metric: summary.MetricTPOT, Percentile: 95, MaxMs: 50}}}}
	pass := Stage(tpotStage(100, 30*time.Millisecond, 0), Options{Conditions: conds})
	if pass.Outcome != Pass {
		t.Fatalf("pass: %+v", pass)
	}
	withNoTpot := Stage(tpotStage(73, 30*time.Millisecond, 1000), Options{Conditions: conds})
	if withNoTpot.Outcome != Fail || withNoTpot.Conditions[0].N != 1073 || withNoTpot.Conditions[0].Good != 73 {
		t.Fatalf("no_tpot must be a violation in denominator: %+v", withNoTpot)
	}
	tooFew := Stage(tpotStage(40, 30*time.Millisecond, 0), Options{Conditions: conds})
	if tooFew.Outcome != TooFew {
		t.Fatalf("too few: %+v", tooFew)
	}
	p50 := []summary.StopCondition{{Label: "tpot", Bounds: []summary.Bound{{Metric: summary.MetricTPOT, Percentile: 50, MaxMs: 50}}}}
	if MinAnswers(p50) != 4 {
		t.Fatalf("p50 min answers=%d, want 4", MinAnswers(p50))
	}
	four := Stage(tpotStage(4, 30*time.Millisecond, 0), Options{Conditions: p50})
	if four.Outcome == TooFew {
		t.Fatalf("p50 with 4 answers must be judged: %+v", four)
	}
}
