package runner

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"math/rand"
	"strings"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/search"
	"capacitylab.dev/engine/internal/stop"
	"capacitylab.dev/engine/internal/summary"
)

// Сводка сборщика почти у предела размера, а блок поиска в остаток не помещается: сводка грубеет ещё на шаг, но
// ответ поиска не теряет.
func TestSearchBlockSurvivesAFullSummary(t *testing.T) {
	stages := []summary.Stage{{ID: "s1", Duration: time.Minute}}
	steps := make([]summary.Step, 64)
	for i := range steps {
		steps[i] = summary.Step{Name: fmt.Sprintf("step%d", i), Method: "GET", Path: "/" + strings.Repeat("p", 200)}
	}
	collect := func(filler int) *summary.Collector {
		col := summary.New(summary.Config{Stages: stages, Steps: steps, Capabilities: []string{strings.Repeat("c", filler)}})
		rng := rand.New(rand.NewSource(1))
		for i := range steps {
			for k := range 400 {
				d := time.Duration(math.Exp(rng.Float64()*math.Log(1e5)) * float64(time.Microsecond) * 100)
				col.Record(summary.Request{Step: i, At: time.Duration(k) * 100 * time.Millisecond, Intended: d, Actual: d, Status: 200})
			}
		}
		return col
	}
	_, full, err := collect(0).Build(nil, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	col := collect(summary.MaxBytes - len(full) - 500) // сборщику остаётся 500 байт до предела
	c := &search.Config{From: 1000, To: 4000, Rooms: true, Stages: 4}
	r := &runner{o: Options{Logf: func(string) {}}, col: col, stages: stages, stageIndex: map[string]int{"s1": 0}, det: stop.New()}
	r.rooms = &roomSearch{r: r, c: c, alg: search.New(c), ended: true}
	for i := range 8 {
		r.rooms.decisions = append(r.rooms.decisions, summary.SearchDecision{Stage: search.StageID(i), StartS: float64(i) * 65,
			Level: int64(i + 1), Outcome: string(search.Pass)})
	}

	body, outcome, reason := r.conclude(context.Background(), nil, time.Minute)
	if outcome != job.Completed {
		t.Fatalf("исход %v: %s", outcome, reason)
	}
	var got summary.Summary
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatal(err)
	}
	if got.Search == nil || len(got.Search.Decisions) != 8 {
		t.Fatalf("блок search пропал: %+v", got.Search)
	}
	if len(body) > summary.MaxBytes {
		t.Fatalf("сводка %d байт больше предела %d", len(body), summary.MaxBytes)
	}
}
