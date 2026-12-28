//go:build go1.25

package runner

import (
	"context"
	"encoding/json"
	"math/rand/v2"
	"net/http"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/simtarget"
	"capacitylab.dev/engine/internal/summary"
)

// pathTimes — когда к цели уходили запросы каждого пути и сколько из них не дошло до ответа.
type pathTimes struct {
	next    http.RoundTripper
	mu      sync.Mutex
	at      map[string][]time.Time
	dropped int
}

func (p *pathTimes) RoundTrip(req *http.Request) (*http.Response, error) {
	p.mu.Lock()
	p.at[req.URL.Path] = append(p.at[req.URL.Path], time.Now())
	p.mu.Unlock()
	res, err := p.next.RoundTrip(req)
	if err != nil {
		p.mu.Lock()
		p.dropped++
		p.mu.Unlock()
	}
	return res, err
}

// twoStepSearchJob — поиск, итерация которого шлёт /, ждёт pause секунд и шлёт /second.
func twoStepSearchJob(t *testing.T, pause int) []byte {
	t.Helper()
	raw := buildJob(t, planSpec{holdMin: 20, stop: sloP95(5000), inFlight: 4000,
		search: &plan.Search{FromMilli: 10_000, ToMilli: 100_000, Precision: 0.1}, phases: []phase{{id: "h", duration: 60, from: 10, to: 10}}})
	var j map[string]any
	if err := json.Unmarshal(raw, &j); err != nil {
		t.Fatal(err)
	}
	p := j["plan"].(map[string]any)
	p["operations"] = append(p["operations"].([]any), m{"id": "second", "method": "GET", "path": "/second", "headers": m{},
		"expectedStatuses": []any{200}, "responseChecks": []any{}, "businessRefusals": []any{}})
	program := p["workflows"].([]any)[0].(map[string]any)["program"].(map[string]any)
	program["steps"] = append(program["steps"].([]any), m{"stepId": "second", "operationId": "second", "parameters": []any{},
		"replacements": []any{}, "client": m{"pause": m{"beforeMinMs": pause * 1000, "beforeMaxMs": pause * 1000}}, "successCriteria": []any{m{"left": "$statusCode", "op": "==", "right": 200}}, "outputs": m{}})
	out, err := json.Marshal(j)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// Координатор закрыл ступень провалом посреди многошаговых итераций на двух машинах (#756): до срока команды ступень
// идёт как шла, после него её итерации новых шагов не шлют, а запрос в полёте доходит до ответа.
func TestCutStageStopsTheStepsOfAFailedStage(t *testing.T) {
	for part := range 2 {
		synctest.Test(t, func(t *testing.T) {
			target := simtarget.New(uint64(part + 1))
			// Не кратно шагу тиков (100 мс): ни один второй шаг не приходится ровно на момент обрыва.
			target.Latency = func(time.Duration, int, *rand.Rand) time.Duration { return 1530 * time.Millisecond }
			seen := &pathTimes{next: target, at: map[string][]time.Time{}}
			start := time.Now()
			cut := start.Add(30 * time.Second)
			commands := make(chan job.CoordCommand, 8)
			commands <- job.CoordCommand{Type: "stage", StageID: "s1", TotalRateMilli: 10_000, EffectiveAt: start}
			stop := make(chan struct{})
			go func() {
				// Команда приходит раньше своего срока, как от координатора.
				time.Sleep(time.Until(cut.Add(-2 * time.Second)))
				commands <- job.CoordCommand{Type: "cut_stage", StageID: "s1", EffectiveAt: cut, End: "fail", CancelStreams: true}
				commands <- job.CoordCommand{Type: "stage", StageID: "s2", Index: 1, TotalRateMilli: 5_000, EffectiveAt: cut.Add(20 * time.Second)}
				time.Sleep(time.Until(cut.Add(21 * time.Second)))
				close(stop)
			}()
			load := Load(Options{sample: calm, NewRoundTripper: func() http.RoundTripper { return seen }})
			raw, _, reason := load(context.Background(), twoStepSearchJob(t, 8),
				job.Control{Coordinated: true, CoordCommands: commands, Stop: stop, Publish: func(job.Snapshot) {}})
			var s summary.Summary
			if err := json.Unmarshal(raw, &s); err != nil || len(s.Stages) == 0 {
				t.Fatalf("part %d: %v, reason %q, stages %+v", part, err, reason, s.Stages)
			}
			in := func(path string, from, to time.Time) (n int) {
				for _, at := range seen.at[path] {
					if !at.Before(from) && at.Before(to) {
						n++
					}
				}
				return n
			}
			if n := in("/second", cut, cut.Add(20*time.Second)); n != 0 {
				t.Errorf("part %d: %d second steps of the failed stage after its cut", part, n)
			}
			for _, path := range []string{"/", "/second"} {
				if n := in(path, cut.Add(-2*time.Second), cut); n < 15 {
					t.Errorf("part %d: %s: only %d requests in the last 2 s of the stage", part, path, n)
				}
			}
			if seen.dropped > 5 {
				t.Errorf("part %d: %d requests in flight were cut", part, seen.dropped)
			}
		})
	}
}
