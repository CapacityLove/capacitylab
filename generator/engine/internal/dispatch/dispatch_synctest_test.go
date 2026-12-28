//go:build go1.25

package dispatch

import (
	"context"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/schedule"
)

// Тесты в пузыре testing/synctest: часы виртуальные, минута прогона идёт миллисекунды. Собираются
// только Go ≥ 1.25 (CI); локальный Go 1.22 их пропускает.

func TestConstantStageSendsEveryTick(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		stats := Run(context.Background(), Config{
			Phases:  []schedule.Phase{{ID: "s", DurationSeconds: 60, StartRateMilli: 300_000, RateMilli: 300_000}},
			Start:   time.Now(),
			Iterate: func(context.Context, Tick) { time.Sleep(5 * time.Millisecond) },
		})
		st := stats[0]
		checkAccounting(t, st)
		if st.Planned != 18_000 || st.Sent != 18_000 || st.LimitedByInFlight {
			t.Fatalf("%+v", st)
		}
		if st.DispatchDelay.Max != 0 || st.SlotWait.Max != 0 {
			t.Fatalf("dispatch delay max %v µs, slot wait max %v µs", st.DispatchDelay.Max, st.SlotWait.Max)
		}
	})
}

func TestSlowTargetIsLimitedByInFlightNotByGenerator(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		p := schedule.Phase{ID: "s", DurationSeconds: 60, StartRateMilli: 300_000, RateMilli: 300_000}
		var mu sync.Mutex
		wrongIntended := 0
		stats := Run(context.Background(), Config{
			Phases:   []schedule.Phase{p},
			Start:    start,
			InFlight: 1000,
			Iterate: func(_ context.Context, tk Tick) {
				off, _ := schedule.NewCursor(p, 0, false).At(tk.Index)
				if !tk.Intended.Equal(start.Add(off)) {
					mu.Lock()
					wrongIntended++
					mu.Unlock()
				}
				time.Sleep(20 * time.Second)
			},
		})
		st := stats[0]
		checkAccounting(t, st)
		// 1000 слотов по 20 s за 60 s — около 3000 отправок; остальное не получило слота.
		if st.Planned != 18_000 || st.Sent < 2_900 || st.Sent > 3_100 || st.UnsentSlot != st.Planned-st.Sent ||
			st.UnsentDispatch != 0 || !st.LimitedByInFlight {
			t.Fatalf("%+v", st)
		}
		if st.SlotWait.Max < 10e6 {
			t.Fatalf("slot wait max %v µs", st.SlotWait.Max)
		}
		if st.DispatchDelay.Max != 0 {
			t.Fatalf("dispatch delay max %v µs: slot wait counted as the generator's lateness", st.DispatchDelay.Max)
		}
		if wrongIntended != 0 {
			t.Fatalf("%d ticks got an intended start other than their tick time", wrongIntended)
		}
	})
}

func TestIntendedLatencyStartsAtTheTick(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var intended, actual time.Duration
		Run(context.Background(), Config{
			Phases: []schedule.Phase{{ID: "s", DurationSeconds: 1, StartRateMilli: 1000, RateMilli: 1000}},
			Start:  time.Now(),
			Iterate: func(_ context.Context, tk Tick) {
				time.Sleep(40 * time.Millisecond) // первый шаг ушёл через 40 ms после тика
				sent := time.Now()
				time.Sleep(10 * time.Millisecond) // ответ за 10 ms
				intended, actual = time.Since(tk.Intended), time.Since(sent)
			},
		})
		if intended != 50*time.Millisecond || actual != 10*time.Millisecond {
			t.Fatalf("intended %v, actual %v", intended, actual)
		}
	})
}

func TestRampStageCounts(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		stats := Run(context.Background(), Config{
			Phases: []schedule.Phase{
				{ID: "ramp", DurationSeconds: 10, StartRateMilli: 0, RateMilli: 10_000},
				{ID: "hold", StartsAfterSeconds: 10, DurationSeconds: 10, StartRateMilli: 10_000, RateMilli: 10_000},
			},
			Start:   time.Now(),
			Iterate: func(context.Context, Tick) { time.Sleep(time.Second) },
		})
		for i, want := range []int64{50, 100} {
			st := stats[i]
			checkAccounting(t, st)
			if st.Planned != want || st.Sent != want {
				t.Fatalf("%+v, want %d", st, want)
			}
		}
	})
}

func TestSlotFreeingAtPhaseEndLeavesTicksUnsentSlot(t *testing.T) {
	// Слот освобождается ровно в конце фазы: в пузыре таймер конца фазы и освобождение готовы одновременно, порядок
	// случаен — повторяем, чтобы поймать оба. Итерация, разбуженная первой, на другом P успевает отдать слот до таймера.
	for range 20 {
		synctest.Test(t, func(t *testing.T) {
			stats := Run(context.Background(), Config{
				Phases:   []schedule.Phase{{ID: "s", DurationSeconds: 2, StartRateMilli: 2000, RateMilli: 2000}},
				Start:    time.Now(),
				InFlight: 1,
				Iterate:  func(context.Context, Tick) { time.Sleep(2 * time.Second) },
			})
			st := stats[0]
			checkAccounting(t, st)
			if st.Planned != 4 || st.Sent != 1 || st.UnsentSlot != 3 || st.UnsentDispatch != 0 || !st.LimitedByInFlight {
				t.Fatalf("%+v", st)
			}
		})
	}
}

func TestUnsentDispatchWhenTheLoopIsLateWithAFreeSlot(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		// Фаза уже кончилась к запуску цикла: слоты свободны, все тики — unsent_dispatch.
		time.Sleep(2 * time.Second)
		stats := Run(context.Background(), Config{
			Phases:  []schedule.Phase{{ID: "s", DurationSeconds: 1, StartRateMilli: 10_000, RateMilli: 10_000}},
			Start:   start,
			Iterate: func(context.Context, Tick) {},
		})
		st := stats[0]
		checkAccounting(t, st)
		if st.Planned != 10 || st.UnsentDispatch != 10 || st.LimitedByInFlight {
			t.Fatalf("%+v", st)
		}
	})
}

// Редкая фаза (0.3/s): её последний тик раньше конца фазы; закрытие после него всё равно сдвигает следующую.
func TestCutAfterLastRareTickShiftsTheNextOne(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		cuts := NewCuts()
		var mu sync.Mutex
		var firstOfB time.Time
		go func() {
			time.Sleep(8 * time.Second)
			cuts.Close("a", time.Now())
		}()
		stats := Run(context.Background(), Config{
			Phases: []schedule.Phase{
				{ID: "a", DurationSeconds: 10, StartRateMilli: 300, RateMilli: 300},
				{ID: "b", StartsAfterSeconds: 10, DurationSeconds: 2, StartRateMilli: 300, RateMilli: 300},
			},
			Start: start,
			Cuts:  cuts,
			Iterate: func(_ context.Context, tk Tick) {
				mu.Lock()
				if tk.Stage == "b" && firstOfB.IsZero() {
					firstOfB = tk.Intended
				}
				mu.Unlock()
			},
		})
		checkAccounting(t, stats[0])
		checkAccounting(t, stats[1])
		if !firstOfB.Equal(start.Add(8 * time.Second)) {
			t.Fatalf("first b tick at %v, want 8s", firstOfB.Sub(start))
		}
	})
}

// Фаза, закрытая досрочно (ступень нужной длины), больше не планирует тиков, а следующая начинается в момент
// закрытия, а не по расписанию.
func TestCutPhaseShiftsTheNextOne(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		cuts := NewCuts()
		var mu sync.Mutex
		var firstOfB time.Time
		go func() {
			time.Sleep(3 * time.Second)
			cuts.Close("a", time.Now())
		}()
		stats := Run(context.Background(), Config{
			Phases: []schedule.Phase{
				{ID: "a", DurationSeconds: 10, StartRateMilli: 10_000, RateMilli: 10_000},
				{ID: "b", StartsAfterSeconds: 10, DurationSeconds: 2, StartRateMilli: 10_000, RateMilli: 10_000},
			},
			Start: start,
			Cuts:  cuts,
			Iterate: func(_ context.Context, tk Tick) {
				mu.Lock()
				if tk.Stage == "b" && firstOfB.IsZero() {
					firstOfB = tk.Intended
				}
				mu.Unlock()
			},
		})
		checkAccounting(t, stats[0])
		checkAccounting(t, stats[1])
		// Тик ровно в момент закрытия (3 s) достаётся фазе a, если цикл проснулся раньше закрытия.
		if (stats[0].Planned != 30 && stats[0].Planned != 31) || stats[1].Planned != 20 || !firstOfB.Equal(start.Add(3*time.Second)) {
			t.Fatalf("a %+v, b %+v, b from %v", stats[0].Planned, stats[1].Planned, firstOfB.Sub(start))
		}
		if d := time.Since(start); d != 4900*time.Millisecond { // последний тик b
			t.Fatalf("ran %v", d)
		}
	})
}

// Момент закрытия назначают заранее (общая граница частей): до него фаза идёт в своём темпе, занятые слоты ждут как
// обычно, а следующая начинается ровно в нём.
func TestFutureCutKeepsThePaceUntilItsMoment(t *testing.T) {
	for _, slots := range []int{0, 1} {
		synctest.Test(t, func(t *testing.T) {
			start := time.Now()
			cuts := NewCuts()
			var mu sync.Mutex
			sent := map[string][]time.Duration{}
			go func() {
				time.Sleep(3 * time.Second)
				cuts.Close("a", start.Add(6*time.Second))
			}()
			stats := Run(context.Background(), Config{
				Phases: []schedule.Phase{
					{ID: "a", DurationSeconds: 10, StartRateMilli: 10_000, RateMilli: 10_000},
					{ID: "b", StartsAfterSeconds: 10, DurationSeconds: 2, StartRateMilli: 10_000, RateMilli: 10_000},
				},
				Start: start, Cuts: cuts, InFlight: slots,
				Iterate: func(_ context.Context, tk Tick) {
					mu.Lock()
					sent[tk.Stage] = append(sent[tk.Stage], time.Since(start))
					mu.Unlock()
					if slots == 1 {
						time.Sleep(150 * time.Millisecond)
					}
				},
			})
			checkAccounting(t, stats[0])
			checkAccounting(t, stats[1])
			second := 0
			for _, at := range sent["a"] {
				if at >= 3*time.Second && at < 4*time.Second {
					second++
				}
			}
			want := 10
			if slots == 1 {
				want = 7 // 1 с / 150 мс
			}
			if second < want-1 || second > want || stats[0].Planned != 60 || sent["b"][0] < 6*time.Second || sent["b"][0] > 6200*time.Millisecond {
				t.Fatalf("slots %d: %d in the second of the command, a %+v, b from %v", slots, second, stats[0], sent["b"][0])
			}
		})
	}
}
