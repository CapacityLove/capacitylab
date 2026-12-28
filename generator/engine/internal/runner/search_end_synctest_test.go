//go:build go1.25

package runner

import (
	"context"
	"io"
	"net/http"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/summary"
)

// Поиск кончился на выдержавшей ступени: её итерации доделывают паузы и следующие шаги, закрываются только открытые потоки.
func TestSearchEndLetsThePassedStageFinish(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var second atomic.Int64
		target := sseSimTarget{handle: func(ctx context.Context, req *http.Request, w io.Writer) {
			if req.URL.Path == "/second" {
				second.Add(1)
				_, _ = io.WriteString(w, `{}`)
				return
			}
			sleepCtx(ctx, 100*time.Millisecond)
			_, _ = io.WriteString(w, sseTokenChunk+sseDoneChunk)
		}}
		conds := []summary.StopCondition{{Label: "SLO", Bounds: []summary.Bound{{Metric: summary.MetricFirstEvent, Percentile: 95, MaxMs: 2000}}}}
		ops := []any{op("chat", "POST", "/chat", []any{200}, m{"prompt": "hi"}), op("second", "GET", "/second", []any{200}, nil)}
		steps := []any{step("ask", "chat", m{"stream": "sse"}),
			step("second", "second", m{"client": m{"pause": m{"beforeMinMs": 8000, "beforeMaxMs": 8000}}})}
		out := runJob(t, sseSearchJob(t, 10, 20, 0.1, 20, 60, &summary.StopConditions{WindowSeconds: 3600, Conditions: conds}, ops, steps),
			target, 600, Options{sample: calm})
		if end := searchOf(t, out).End; end != "holds_to" {
			t.Fatalf("search ended with %s", end)
		}
		last := out.summary.Stages[len(out.summary.Stages)-1]
		// Поток последнего тика может быть открыт в момент конца поиска.
		if last.BusinessOperations < *last.Planned-3 {
			t.Errorf("stage %s: %d of %d iterations finished, %d second steps in the run", last.ID, last.BusinessOperations, *last.Planned, second.Load())
		}
	})
}
