//go:build go1.25

package dispatch

import (
	"context"
	"slices"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/schedule"
)

// intendedOf — плановые моменты отправленных тиков (от start), по возрастанию.
func intendedOf(t *testing.T, cfg Config) ([]time.Duration, []StageStats) {
	t.Helper()
	var mu sync.Mutex
	var out []time.Duration
	cfg.Iterate = func(_ context.Context, tk Tick) {
		mu.Lock()
		out = append(out, tk.Intended.Sub(cfg.Start))
		mu.Unlock()
		time.Sleep(5 * time.Millisecond)
	}
	stats := Run(context.Background(), cfg)
	slices.Sort(out)
	return out, stats
}

// Пуассоновские интервалы: тот же план, все тики отправлены в свои случайные моменты, а промежутки между ними не
// становятся ни задержкой отправки, ни ожиданием слота.
func TestPoissonHoldSendsEveryTickOnTime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := schedule.Phase{ID: "s", DurationSeconds: 60, StartRateMilli: 100_000, RateMilli: 100_000}
		seed := schedule.Seed("run-1", "w")
		got, stats := intendedOf(t, Config{Phases: []schedule.Phase{p}, Start: time.Now(), Poisson: true, Seed: seed})
		st := stats[0]
		checkAccounting(t, st)
		if st.Planned != 6_000 || st.Sent != 6_000 || st.LimitedByInFlight {
			t.Fatalf("%+v", st)
		}
		if st.DispatchDelay.Max != 0 || st.SlotWait.Max != 0 {
			t.Fatalf("dispatch delay max %v µs, slot wait max %v µs", st.DispatchDelay.Max, st.SlotWait.Max)
		}
		c := schedule.NewCursor(p, seed, true)
		for k, at := range got {
			if want, _ := c.At(int64(k)); at != want {
				t.Fatalf("tick %d sent for %v, schedule says %v", k, at, want)
			}
		}
		// Повтор того же прогона — те же моменты.
		again, _ := intendedOf(t, Config{Phases: []schedule.Phase{p}, Start: time.Now(), Poisson: true, Seed: seed})
		if !slices.Equal(got, again) {
			t.Fatal("a repeat of the run planned other tick times")
		}
	})
}

// Части прогона строят один поток и берут из него свои номера: вместе — ровно тики целого прогона, без повторов.
func TestPoissonSegmentsSplitOneStream(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := schedule.Phase{ID: "s", DurationSeconds: 30, StartRateMilli: 0, RateMilli: 200_000}
		seed := schedule.Seed("run-1", "w")
		// Каждая часть — свой прогон с начала: моменты сравниваются от его старта.
		whole, _ := intendedOf(t, Config{Phases: []schedule.Phase{p}, Start: time.Now(), Poisson: true, Seed: seed})
		var parts []time.Duration
		for _, mine := range []func(int64) bool{
			func(k int64) bool { return k%3 == 0 },
			func(k int64) bool { return k%3 != 0 },
		} {
			got, stats := intendedOf(t, Config{Phases: []schedule.Phase{p}, Start: time.Now(), Poisson: true, Seed: seed, Owns: mine})
			checkAccounting(t, stats[0])
			parts = append(parts, got...)
		}
		slices.Sort(parts)
		if len(whole) != 3_000 || !slices.Equal(parts, whole) {
			t.Fatalf("parts sent %d ticks, the whole run %d; equal %v", len(parts), len(whole), slices.Equal(parts, whole))
		}
	})
}

// Частота на лету (поиск ёмкости): фазы из Next — тоже пуассоновские, каждая со своим потоком.
func TestPoissonPhasesFromNext(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		rates := []int64{50_000, 100_000}
		next := func(i int) (schedule.Phase, time.Time, bool) {
			if i >= len(rates) {
				return schedule.Phase{}, time.Time{}, false
			}
			return schedule.Phase{ID: []string{"s1", "s2"}[i], DurationSeconds: 20, StartRateMilli: rates[i], RateMilli: rates[i]},
				start.Add(time.Duration(i) * 20 * time.Second), true
		}
		got, stats := intendedOf(t, Config{Phases: make([]schedule.Phase, 2), Start: start, Poisson: true, Seed: 1, Next: next})
		if stats[0].Sent != 1_000 || stats[1].Sent != 2_000 || len(got) != 3_000 {
			t.Fatalf("%+v %+v", stats[0], stats[1])
		}
		uniform := 0
		for k, at := range got[:1_000] {
			if at == time.Duration(k)*20*time.Millisecond {
				uniform++
			}
		}
		if uniform > 10 {
			t.Fatalf("%d of 1000 ticks of the first stage sit on the uniform grid", uniform)
		}
	})
}
