//go:build go1.25

package runner

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/simtarget"
	"capacitylab.dev/engine/internal/summary"
)

// Команды координатора дошли позже срока (потерянный ответ, #729): часть закрывает ступень и начинает следующую тем же
// моментом, что и остальные, — границы и план ступеней у неё те же, а просроченные тики уходят сразу.
func TestCoordinatedPartCatchesUpAfterALateCommand(t *testing.T) {
	part := func(t *testing.T, late time.Duration) summary.Summary {
		var s summary.Summary
		synctest.Test(t, func(t *testing.T) {
			target := simtarget.New(7)
			target.Latency = jitter(20)
			start := time.Now()
			commands := make(chan job.CoordCommand, 8)
			commands <- job.CoordCommand{Type: "stage", StageID: "s1", TotalRateMilli: 10_000, EffectiveAt: start}
			stop := make(chan struct{})
			go func() {
				edge := start.Add(30 * time.Second)
				time.Sleep(time.Until(edge.Add(late)))
				commands <- job.CoordCommand{Type: "cut_stage", StageID: "s1", EffectiveAt: edge, End: "pass"}
				commands <- job.CoordCommand{Type: "stage", StageID: "s2", Index: 1, TotalRateMilli: 20_000, EffectiveAt: edge}
				time.Sleep(time.Until(start.Add(58 * time.Second)))
				commands <- job.CoordCommand{Type: "cut_stage", StageID: "s2", EffectiveAt: start.Add(60 * time.Second), End: "pass"}
				time.Sleep(3 * time.Second)
				close(stop)
			}()
			load := Load(Options{sample: calm, NewRoundTripper: func() http.RoundTripper { return target }})
			raw, _, reason := load(context.Background(), searchJob(t, 10, 100, 0.1),
				job.Control{Coordinated: true, CoordCommands: commands, Stop: stop, Publish: func(job.Snapshot) {}})
			if err := json.Unmarshal(raw, &s); err != nil || len(s.Stages) != 2 {
				t.Fatalf("late %v: %v, reason %q, stages %+v", late, err, reason, s.Stages)
			}
		})
		return s
	}
	onTime, late := part(t, -time.Second), part(t, 1500*time.Millisecond)
	for i := range onTime.Stages {
		a, b := onTime.Stages[i], late.Stages[i]
		if a.ID != b.ID || a.DurationS != b.DurationS || a.TargetRPS != b.TargetRPS {
			t.Errorf("stage %s: on time %v s at %v/s, late %v s at %v/s", a.ID, a.DurationS, a.TargetRPS, b.DurationS, b.TargetRPS)
		}
	}
	if a, b := onTime.Stages[1], late.Stages[1]; *a.Planned != *b.Planned || a.Requests != b.Requests || a.Requests != 600 {
		t.Errorf("s2: on time %d planned, %d sent; late %d planned, %d sent", *a.Planned, a.Requests, *b.Planned, b.Requests)
	}
	// Лишнее — только тики прежней частоты, отправленные до прихода команды.
	if extra := late.Stages[0].Requests - onTime.Stages[0].Requests; extra < 0 || extra > 16 {
		t.Errorf("s1: the late part sent %d requests more", extra)
	}
}
