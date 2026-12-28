package search

import (
	"context"
	"testing"
	"time"
)

func newPauseRun(rooms bool) (*Run, *[]string) {
	c := &Config{From: 2000, To: 16000, Precision: 0.1, HoldMax: 120 * time.Second, Stages: 8, Rooms: rooms, Shares: map[string]float64{"w": 1}}
	var assigned []string
	r := NewRun(c, func(i int, rps float64, at time.Time) { assigned = append(assigned, StageID(i)) }, nil)
	return r, &assigned
}

func TestPauseCleanDrainEndsAtThreeSeconds(t *testing.T) {
	r, _ := newPauseRun(false)
	t0 := time.Unix(1000, 0)
	r.Begin(t0)
	r.Decide(0, Pass, t0)
	t1 := t0.Add(20 * time.Second)
	r.Decide(1, Fail, t1)
	if !r.Pausing() {
		t.Fatal("expected async pause")
	}
	select {
	case <-r.ready[2]:
		t.Fatal("next stage assigned before pause ended")
	default:
	}
	for _, s := range []struct {
		at       time.Duration
		inFlight int64
	}{{2 * time.Second, 0}, {3 * time.Second, 0}} {
		d := r.TickPause(t1.Add(s.at), s.inFlight)
		if s.at < 3*time.Second && d != nil {
			t.Fatalf("finished early at %v", s.at)
		}
		if s.at == 3*time.Second {
			if d == nil || d.PauseS != 3 || d.RecoveryTimeout {
				t.Fatalf("decision %+v", d)
			}
		}
	}
	if r.Pausing() || r.End() != "" {
		t.Fatalf("pausing %v end %q", r.Pausing(), r.End())
	}
	select {
	case <-r.ready[2]:
	default:
		t.Fatal("next stage not assigned after pause")
	}
}

func TestPauseWaitsForDrainAndFlagsTimeoutAtPauseMax(t *testing.T) {
	r, _ := newPauseRun(false)
	t0 := time.Unix(2000, 0)
	r.Begin(t0)
	r.Decide(0, Pass, t0)
	t1 := t0.Add(20 * time.Second)
	r.Decide(1, Fail, t1)
	for elapsed := 1; elapsed < 30; elapsed++ {
		if d := r.TickPause(t1.Add(time.Duration(elapsed)*time.Second), 4); d != nil {
			t.Fatalf("finished while in flight at %d s: %+v", elapsed, d)
		}
	}
	d := r.TickPause(t1.Add(30*time.Second), 4)
	if d == nil || d.PauseS != 30 || !d.RecoveryTimeout {
		t.Fatalf("timeout decision: %+v", d)
	}
}

func TestPauseStopClosesDoneWithoutNextReady(t *testing.T) {
	r, _ := newPauseRun(false)
	t0 := time.Unix(3000, 0)
	r.Begin(t0)
	r.Decide(0, Pass, t0)
	t1 := t0.Add(20 * time.Second)
	r.Decide(1, Fail, t1)
	if d := r.TickPause(t1.Add(7*time.Second), 10); d != nil {
		t.Fatal("finished unexpectedly")
	}
	d := r.StopPause(t1.Add(7 * time.Second))
	if d == nil || d.PauseS != 7 || r.End() != EndStopped {
		t.Fatalf("stop decision %+v end %q", d, r.End())
	}
	select {
	case <-r.ready[2]:
		t.Fatal("next stage assigned on stop")
	default:
	}
	if _, _, ok := r.Phases(context.Background(), "w")(2); ok {
		t.Fatal("Phases returned a stage after stop")
	}
}

func TestRoomSearchKeepsFixedTenSecondPause(t *testing.T) {
	r, _ := newPauseRun(true)
	t0 := time.Unix(4000, 0)
	r.Begin(t0)
	r.Decide(0, Pass, t0)
	d := r.Decide(1, Fail, t0.Add(20*time.Second))
	if r.Pausing() || d.PauseS != 10 {
		t.Fatalf("rooms pause: pausing=%v pause=%v", r.Pausing(), d.PauseS)
	}
	select {
	case <-r.ready[2]:
	default:
		t.Fatal("rooms next stage was not scheduled")
	}
}
