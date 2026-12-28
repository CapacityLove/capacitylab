//go:build go1.25

package runner

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/simtarget"
	"capacitylab.dev/engine/internal/summary"
)

// Ряды снимка хода (live-series, задача 2).

// seriesJob — поиск по плану с workflow «browse» (шаги op1…op4) и «buy» (op5…op7).
func seriesJob(t *testing.T) []byte {
	raw := searchJob(t, 10, 80, 0.2)
	var job map[string]any
	if err := json.Unmarshal(raw, &job); err != nil {
		t.Fatal(err)
	}
	p := job["plan"].(map[string]any)
	base := p["operations"].([]any)[0].(map[string]any)
	w := p["workflows"].([]any)[0].(map[string]any)
	step := w["program"].(map[string]any)["steps"].([]any)[0].(map[string]any)
	var ops []any
	stepsOf := func(from, to int) []any {
		var out []any
		for i := from; i <= to; i++ {
			s := map[string]any{}
			for k, v := range step {
				s[k] = v
			}
			s["stepId"], s["operationId"] = fmt.Sprintf("s%d", i), fmt.Sprintf("op%d", i)
			out = append(out, s)
		}
		return out
	}
	for i := 1; i <= 7; i++ {
		o := map[string]any{}
		for k, v := range base {
			o[k] = v
		}
		o["id"] = fmt.Sprintf("op%d", i)
		ops = append(ops, o)
	}
	p["operations"] = ops
	browse, buy := map[string]any{}, map[string]any{}
	for k, v := range w {
		browse[k], buy[k] = v, v
	}
	browse["id"], buy["id"] = "browse", "buy"
	browse["program"] = map[string]any{"id": "browse", "name": "browse", "steps": stepsOf(1, 4)}
	buy["program"] = map[string]any{"id": "buy", "name": "buy", "steps": stepsOf(5, 7)}
	p["workflows"] = []any{browse, buy}
	out, err := json.Marshal(job)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// Scenario: A search sends its breakdown.
func TestSnapshotSearchSendsItsBreakdown(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(1)
		target.Workers = 50
		target.Latency = noisy(20)
		w := &simtarget.Worker{Job: seriesJob(t), Token: "run-token"}
		out := runWith(t, w, target, 3600, Options{sample: calm, RequestTimeout: 30 * time.Second})
		if out.summary.Search == nil {
			t.Fatalf("no search: code %d, reason %q", out.code, out.reason())
		}
		var prev *job.Snapshot
		closed := 0
		for _, raw := range w.Snapshots() {
			var s job.Snapshot
			if err := json.Unmarshal(raw, &s); err != nil {
				t.Fatal(err)
			}
			if len(raw) > job.SnapshotMax || len(s.Transactions) != 2 || len(s.Operations) != 7 ||
				s.Transactions[0].Workflow != "browse" || s.Operations[6].Operation != "op7" {
				t.Fatalf("snapshot %s", raw)
			}
			if prev != nil {
				for i := range s.Transactions {
					if s.Transactions[i].Iterations < prev.Transactions[i].Iterations {
						t.Fatalf("transactions went down: %s", raw)
					}
				}
				for i := range s.Operations {
					if s.Operations[i].Sent < prev.Operations[i].Sent {
						t.Fatalf("requests went down: %s", raw)
					}
				}
				if s.TransactionsTotal < prev.TransactionsTotal {
					t.Fatalf("total went down: %s", raw)
				}
			}
			for _, st := range s.Stages {
				if len(st.Steps) != 7 {
					t.Fatalf("stage %s without steps of 7 operations: %s", st.ID, raw)
				}
				for j, x := range st.Steps {
					if x[0] > 0 && x[2] <= 0 {
						t.Fatalf("stage %s operation %d: %v", st.ID, j, x)
					}
				}
				closed++
			}
			prev = &s
		}
		if prev == nil || closed == 0 || prev.TransactionsTotal == 0 || prev.Operations[0].Sent == 0 || prev.Operations[0].P95Ms <= 0 {
			t.Fatalf("last snapshot %+v, closed stages %d", prev, closed)
		}
		var sum int64
		for _, tx := range prev.Transactions {
			sum += tx.Iterations
		}
		if sum != prev.TransactionsTotal {
			t.Fatalf("transactions %d, total %d", sum, prev.TransactionsTotal)
		}
	})
}

// Scenario: A wide scenario fits the snapshot.
func TestSnapshotWideScenarioFits(t *testing.T) {
	// id из API: до 128 символов любых, в том числе <>&.
	long := func(prefix string, i int) string {
		return fmt.Sprintf("%s%02d", prefix, i) + strings.Repeat("<ж&", 40)
	}
	var ops []summary.LiveOperation
	for i := range 16 {
		ops = append(ops, summary.LiveOperation{Operation: long("op", i), Sent: 1_000_000_000, Failed: 1_000_000,
			RecentP95Ms: 12345.678, P50Ms: 12345.678, P95Ms: 12345.678, P99Ms: 12345.678, MaxMs: 12345.678})
	}
	var txs []summary.LiveTransaction
	for i := range 8 {
		txs = append(txs, summary.LiveTransaction{Workflow: long("w", i), Iterations: 1_000_000_000})
	}
	var stages []job.LiveStage
	for i := range 20 {
		id := long("stage", i)
		d := summary.SearchDecision{Stage: id, StartS: float64(i * 60), RPS: 10, Outcome: "pass"}
		steps := make([][3]float64, 16)
		for j := range steps {
			steps[j] = [3]float64{1_000_000, 10_000, 12345.678}
		}
		stages = append(stages, job.LiveStage{ID: id, StartS: float64(i * 60), DurationS: 60, RPS: 10, Requests: 150, P95Ms: 21.5,
			Verdict: "pass", End: "pass", Decision: &d, Steps: steps})
	}
	b, err := job.Snapshot{Schema: "capacitylab.progress/2", ElapsedS: 1200, Iterations: 9, InFlight: 3, Sent: 7, Failed: 1,
		Stages: stages, TransactionsTotal: 8_000_000_000, Transactions: txs, Operations: ops}.Line()
	var got job.Snapshot
	if err != nil || len(b) > job.SnapshotMax || json.Unmarshal(b, &got) != nil {
		t.Fatalf("%d bytes, %v", len(b), err)
	}
	if len(got.Operations) != 16 || len(got.Transactions) != 8 || got.Sent != 7 || got.Failed != 1 || got.Iterations != 9 || got.InFlight != 3 {
		t.Fatalf("%s", b)
	}
	// Сначала теряют steps старые ступени: у последней из оставшихся steps на месте, если хоть одна поместилась.
	n := len(got.Stages)
	if n == 0 || got.Stages[n-1].ID != stages[19].ID || len(got.Stages[n-1].Steps) != 16 || n < 20 && len(got.Stages[0].Steps) != 0 {
		t.Fatalf("stages %d: %s", n, b)
	}
	// Без переполнения steps остаются у всех ступеней.
	small, _ := job.Snapshot{Stages: stages[:2]}.Line()
	var few job.Snapshot
	if json.Unmarshal(small, &few) != nil || len(few.Stages) != 2 || len(few.Stages[0].Steps) != 16 || len(few.Stages[1].Steps) != 16 {
		t.Fatalf("%s", small)
	}
	if len(stages[0].Steps) != 16 {
		t.Fatal("Line changed the caller's stages")
	}
}

// Операции рядов: только вызываемые нагрузочными workflow (плоские и структурные шаги), по порядку плана, до 16.
func TestSeriesStepsOf(t *testing.T) {
	p := &plan.Plan{}
	index := map[string]int{}
	for i := range 20 {
		id := fmt.Sprintf("op%02d", i)
		p.Operations = append(p.Operations, plan.Operation{ID: id})
		index[id] = i
	}
	p.Workflows = []plan.Workflow{
		{ID: "bg", Role: "background", Program: plan.Program{Steps: []plan.Step{{OperationID: "op00"}}}},
		{ID: "flat", Program: plan.Program{Steps: []plan.Step{{OperationID: "op05"}, {OperationID: "op02"}}}},
		{ID: "tree", Program: plan.Program{Program: &plan.Structured{Workflows: map[string]plan.StructuredWorkflow{
			"x": {Steps: []plan.Node{{Kind: "request", Request: &plan.Step{OperationID: "op01"}}, {Kind: "wait"}}}}}}},
	}
	if got := fmt.Sprint(seriesStepsOf(p, index)); got != "[1 2 5]" {
		t.Fatalf("%s", got)
	}
	var all []plan.Step
	for i := range 20 {
		all = append(all, plan.Step{OperationID: fmt.Sprintf("op%02d", 19-i)})
	}
	p.Workflows = []plan.Workflow{{ID: "wide", Program: plan.Program{Steps: all}}}
	if got := seriesStepsOf(p, index); len(got) != summary.SeriesStepsMax || got[0] != 0 || got[15] != 15 {
		t.Fatalf("%v", got)
	}
}
