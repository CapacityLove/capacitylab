package summary

import (
	"testing"
	"time"

	"capacitylab.dev/engine/internal/histogram"
	"capacitylab.dev/engine/internal/session"
)

func TestStreamStatLLMMetricsAndAborted(t *testing.T) {
	var itl histogram.Histogram
	itl.Record(50_000)
	itl.Record(250_000)
	var s streamStat
	s.add(&session.StreamResult{
		End: session.Done, ITL: itl, ITLGaps: 2,
		HasTPOT: true, TPOT: 75 * time.Millisecond,
		Finish: "stop", HasPricing: true, HasCost: true, CostMicros: 153,
	}, time.Second)
	s.add(&session.StreamResult{
		End: session.Timeout, NoTPOT: true, Finish: "length",
		HasPricing: true, NoCost: true,
	}, time.Second)
	out := s.build(7)
	if out == nil || out.ITLGaps == nil || *out.ITLGaps != 2 || out.ITLMs == nil {
		t.Fatalf("itl fields: %+v", out)
	}
	if out.TPOTMs == nil || out.TPOTMs.Med < 70 || out.TPOTMs.Med > 80 || out.TPOTHist == nil {
		t.Fatalf("tpot fields: %+v", out)
	}
	if out.NoTPOT == nil || *out.NoTPOT != 1 {
		t.Fatalf("no_tpot: %+v", out)
	}
	if out.Finish["stop"] != 1 || out.Finish["length"] != 1 {
		t.Fatalf("finish: %+v", out.Finish)
	}
	if out.CostMicros == nil || *out.CostMicros != 153 || out.PricedStreams == nil || *out.PricedStreams != 1 ||
		out.NoCost == nil || *out.NoCost != 1 {
		t.Fatalf("cost: %+v", out)
	}
	op := s.buildOp(7)
	if op == nil || op.TPOTHist != nil || op.TPOTMs == nil {
		t.Fatalf("operation tpot fields: %+v", op)
	}
	before := *out.CostMicros
	s.received(&session.StreamResult{End: session.Aborted, HasTPOT: true, TPOT: time.Second, Finish: "error", HasPricing: true, HasCost: true, CostMicros: 999}, false)
	after := s.build(7)
	if *after.CostMicros != before || after.Finish["error"] != 0 {
		t.Fatalf("aborted changed new metrics: %+v", after)
	}
}

// Поток, оборванный концом прогона, не успел прислать текст или вызов: это не пропуск, пока не просрочено первое событие.
func TestAbortedStreamMissesTextOnlyWhenOverdue(t *testing.T) {
	counts := func(overdue bool) [4]int64 {
		var s streamStat
		for range 5 {
			s.received(&session.StreamResult{End: session.Aborted}, overdue)
		}
		out := s.build(7)
		return [4]int64{out.Requests, *out.NoFirstEvent, *out.NoFirstText, *out.NoFirstTool}
	}
	if got := counts(false); got != [4]int64{} {
		t.Errorf("not overdue: requests, no first event, text, tool = %v", got)
	}
	if got := counts(true); got != [4]int64{0, 5, 5, 5} {
		t.Errorf("overdue: requests, no first event, text, tool = %v", got)
	}
}

func TestFoldFinishDeterministic(t *testing.T) {
	in := map[string]int64{}
	for i := 0; i < 20; i++ {
		in[string(rune('a'+i))] = int64(i + 1)
	}
	out := foldFinish(in)
	if len(out) != 16 {
		t.Fatalf("len=%d want 16: %+v", len(out), out)
	}
	// top 15: counts 20..6 are keys t..f; a..e (1..5) fold into other.
	if out["other"] != 1+2+3+4+5 || out["t"] != 20 || out["f"] != 6 || out["e"] != 0 {
		t.Fatalf("fold result: %+v", out)
	}
	if again := foldFinish(out); len(again) != 16 || again["other"] != 15 {
		t.Fatalf("refold changed: %+v", again)
	}
}

func TestSLOTpotWindowCountsNoTPOTAsViolation(t *testing.T) {
	cfg := StopConditions{WindowSeconds: 20, Conditions: []StopCondition{{Label: "tpot", Bounds: []Bound{{Metric: MetricTPOT, Percentile: 95, MaxMs: 50}}}}}
	e := &sloEval{cfg: cfg, stages: []Stage{{ID: "s1", Start: 0, Duration: 20 * time.Second}}, open: map[winKey][]window{}, checked: map[winKey]bool{}}
	wins := e.windows(0, 0)
	e.record(0, 0, "chat", &Request{Workflow: "wf", Sent: true, Stream: &session.StreamResult{NoTPOT: true}})
	e.check(winKey{0, 0}, wins)
	if e.stop == nil || e.stop.Breached[0][:20] != "tpot: tpot p95 excee" {
		t.Fatalf("expected tpot breach from no_tpot: %+v", e.stop)
	}
	e2 := &sloEval{cfg: cfg, stages: []Stage{{ID: "s1", Start: 0, Duration: 20 * time.Second}}, open: map[winKey][]window{}, checked: map[winKey]bool{}}
	wins2 := e2.windows(0, 0)
	e2.record(0, 0, "chat", &Request{Workflow: "wf", Sent: true, Stream: &session.StreamResult{HasTPOT: true, TPOT: 30 * time.Millisecond}})
	e2.check(winKey{0, 0}, wins2)
	if e2.stop != nil {
		t.Fatalf("fast tpot must not breach: %+v", e2.stop)
	}
}
