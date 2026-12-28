package schedule

import (
	"testing"
	"time"
)

func TestConstantPhaseIsAnEqualStep(t *testing.T) {
	p := Phase{ID: "s", DurationSeconds: 60, StartRateMilli: 300_000, RateMilli: 300_000}
	if got := Planned(p); got != 18_000 {
		t.Fatalf("planned %d, want 18000", got)
	}
	for _, k := range []int64{0, 1, 2, 299, 17_999} {
		at, ok := uniformAt(p, k)
		want := time.Duration(k) * time.Second / 300
		if !ok || absDiff(at, want) > time.Microsecond {
			t.Fatalf("tick %d at %v, want %v", k, at, want)
		}
	}
	if _, ok := uniformAt(p, 18_000); ok {
		t.Fatal("a tick at the phase end belongs to no phase")
	}
}

func TestFractionalRateRoundsThePlanUp(t *testing.T) {
	// 0,5 it/s × 5 s = 2,5 итерации: тики в 0, 2 и 4 s.
	p := Phase{DurationSeconds: 5, StartRateMilli: 500, RateMilli: 500}
	if got := Planned(p); got != 3 {
		t.Fatalf("planned %d, want 3", got)
	}
	at, _ := uniformAt(p, 2)
	if at != 4*time.Second {
		t.Fatalf("third tick at %v", at)
	}
}

func TestRampFollowsTheIntegralOfTheRate(t *testing.T) {
	// 0 → 10 it/s за 10 s: N(t) = t²/2, всего 50 итераций.
	p := Phase{StartsAfterSeconds: 30, DurationSeconds: 10, StartRateMilli: 0, RateMilli: 10_000}
	if got := Planned(p); got != 50 {
		t.Fatalf("planned %d, want 50", got)
	}
	at, _ := uniformAt(p, 32)
	if absDiff(at, 38*time.Second) > time.Microsecond {
		t.Fatalf("tick 32 at %v, want 38s (30 s offset + √64)", at)
	}
	prev := time.Duration(-1)
	for k := int64(0); k < 50; k++ {
		at, ok := uniformAt(p, k)
		if !ok || at <= prev || at >= 40*time.Second {
			t.Fatalf("tick %d at %v after %v", k, at, prev)
		}
		prev = at
	}
}

func TestFallingRampAndZeroRate(t *testing.T) {
	p := Phase{DurationSeconds: 10, StartRateMilli: 10_000, RateMilli: 0}
	if got := Planned(p); got != 50 {
		t.Fatalf("planned %d, want 50", got)
	}
	last, _ := uniformAt(p, 49)
	if last >= 10*time.Second || last < 8*time.Second {
		t.Fatalf("last tick of a falling ramp at %v", last)
	}
	if got := Planned(Phase{DurationSeconds: 10}); got != 0 {
		t.Fatalf("zero rate planned %d", got)
	}
}

func uniformAt(p Phase, k int64) (time.Duration, bool) { return NewCursor(p, 0, false).At(k) }

func absDiff(a, b time.Duration) time.Duration {
	if a > b {
		return a - b
	}
	return b - a
}
