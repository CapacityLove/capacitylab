package schedule

import (
	"math"
	"testing"
	"time"
)

// ticks — все тики фазы курсором по порядку.
func ticks(t *testing.T, c *Cursor) []time.Duration {
	t.Helper()
	out := make([]time.Duration, 0, c.Planned())
	for k := int64(0); ; k++ {
		at, ok := c.At(k)
		if !ok {
			return out
		}
		out = append(out, at)
	}
}

func TestPoissonHoldHasExponentialGaps(t *testing.T) {
	// 60 s × 100 it/s: те же 6 000 тиков, что у равномерных, интервалы со средним 10 ms и CV ≈ 1.
	p := Phase{ID: "s", DurationSeconds: 60, StartRateMilli: 100_000, RateMilli: 100_000}
	got := ticks(t, NewCursor(p, Seed("run-1", "w"), true))
	if len(got) != 6_000 {
		t.Fatalf("planned %d, want 6000", len(got))
	}
	var sum, sq float64
	perSecond := make([]int, 60)
	for i, at := range got {
		if at < 0 || at >= 60*time.Second {
			t.Fatalf("tick %d at %v is outside the phase", i, at)
		}
		perSecond[int(at/time.Second)]++
		if i == 0 {
			continue
		}
		gap := (at - got[i-1]).Seconds()
		if gap < 0 {
			t.Fatalf("tick %d before tick %d", i, i-1)
		}
		sum += gap
		sq += gap * gap
	}
	n := float64(len(got) - 1)
	mean := sum / n
	cv := math.Sqrt(sq/n-mean*mean) / mean
	if math.Abs(mean-0.01) > 0.0005 || math.Abs(cv-1) > 0.05 {
		t.Fatalf("mean gap %v s, CV %v", mean, cv)
	}
	// Счёт за секунду гуляет около 100 (дисперсия пуассоновская, ≈ 100), а не стоит ровно на 100.
	var v float64
	for _, x := range perSecond {
		v += float64((x - 100) * (x - 100))
	}
	if v /= 60; v < 50 || v > 200 {
		t.Fatalf("per-second variance %v, counts %v", v, perSecond)
	}
}

func TestPoissonIsDeterministicByRunAndPhase(t *testing.T) {
	p := Phase{ID: "s", DurationSeconds: 10, StartRateMilli: 50_000, RateMilli: 50_000}
	a := ticks(t, NewCursor(p, Seed("run-1", "w"), true))
	b := ticks(t, NewCursor(p, Seed("run-1", "w"), true))
	for i := range a {
		if a[i] != b[i] {
			t.Fatalf("tick %d: %v and %v for the same run", i, a[i], b[i])
		}
	}
	differ := func(x, y []time.Duration) bool {
		same := 0
		for i := range x {
			if x[i] == y[i] {
				same++
			}
		}
		return same < len(x)/100
	}
	if !differ(a, ticks(t, NewCursor(p, Seed("run-2", "w"), true))) {
		t.Fatal("another run got the same tick times")
	}
	if !differ(a, ticks(t, NewCursor(p, Seed("run-1", "other"), true))) {
		t.Fatal("another workflow got the same tick times")
	}
	q := p
	q.ID = "s2"
	if !differ(a, ticks(t, NewCursor(q, Seed("run-1", "w"), true))) {
		t.Fatal("another phase got the same tick times")
	}
}

func TestPoissonCursorGoesBack(t *testing.T) {
	p := Phase{ID: "s", DurationSeconds: 5, StartRateMilli: 20_000, RateMilli: 20_000}
	c := NewCursor(p, 7, true)
	all := ticks(t, c)
	for _, k := range []int64{50, 3, 99, 0} {
		if at, ok := c.At(k); !ok || at != all[k] {
			t.Fatalf("tick %d after a step back: %v, want %v", k, at, all[k])
		}
	}
}

func TestPoissonRampFollowsTheRate(t *testing.T) {
	// 0 → 200 it/s за 20 s: N(t) = 5t², всего 2 000; в первой половине — четверть тиков.
	p := Phase{StartsAfterSeconds: 30, DurationSeconds: 20, StartRateMilli: 0, RateMilli: 200_000}
	got := ticks(t, NewCursor(p, Seed("run-1", "w"), true))
	if len(got) != 2_000 {
		t.Fatalf("planned %d", len(got))
	}
	quarter := [4]int{}
	for _, at := range got {
		if at < 30*time.Second || at >= 50*time.Second {
			t.Fatalf("tick at %v outside the phase", at)
		}
		quarter[int((at-30*time.Second)/(5*time.Second))]++
	}
	// Ожидание по четвертям: 125, 375, 625, 875.
	for i, want := range []float64{125, 375, 625, 875} {
		if math.Abs(float64(quarter[i])-want) > 4*math.Sqrt(want) {
			t.Fatalf("quarters %v", quarter)
		}
	}
	// Спуск 200 → 0: зеркально.
	down := Phase{DurationSeconds: 20, StartRateMilli: 200_000, RateMilli: 0}
	got = ticks(t, NewCursor(down, Seed("run-1", "w"), true))
	first := 0
	for _, at := range got {
		if at < 10*time.Second {
			first++
		}
	}
	if len(got) != 2_000 || math.Abs(float64(first)-1500) > 4*math.Sqrt(1500) {
		t.Fatalf("down ramp: %d ticks, %d in the first half", len(got), first)
	}
}
