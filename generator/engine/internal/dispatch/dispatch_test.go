package dispatch

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/schedule"
)

// Короткие тесты на настоящих часах: проверяют учёт без testing/synctest (локальный Go старше 1.25).
// Ступени в секундах, поэтому фаза — 1 s.

func checkAccounting(t *testing.T, st StageStats) {
	t.Helper()
	if st.Planned != st.Sent+st.UnsentDispatch+st.UnsentSlot {
		t.Fatalf("%s: planned %d != sent %d + unsent_dispatch %d + unsent_slot %d",
			st.ID, st.Planned, st.Sent, st.UnsentDispatch, st.UnsentSlot)
	}
	if uint64(st.Sent) != st.DispatchDelay.Count || uint64(st.Sent) != st.SlotWait.Count {
		t.Fatalf("%s: histograms %d/%d for %d sent", st.ID, st.DispatchDelay.Count, st.SlotWait.Count, st.Sent)
	}
}

func TestRealClockFastTargetSendsEveryTick(t *testing.T) {
	var ran atomic.Int64
	stats := Run(context.Background(), Config{
		Phases:  []schedule.Phase{{ID: "s", DurationSeconds: 1, StartRateMilli: 200_000, RateMilli: 200_000}},
		Start:   time.Now(),
		Iterate: func(context.Context, Tick) { ran.Add(1) },
	})
	st := stats[0]
	checkAccounting(t, st)
	// Реальные часы под нагрузкой CI: последний тик может опоздать за конец фазы (unsent_dispatch).
	// Точное «все 200» проверяет synctest-тест.
	if st.Planned != 200 || st.Sent < 195 || ran.Load() != st.Sent || st.UnsentSlot != 0 || st.LimitedByInFlight {
		t.Fatalf("planned %d sent %d ran %d limited %v", st.Planned, st.Sent, ran.Load(), st.LimitedByInFlight)
	}
}

func TestRealClockSlowTargetHitsInFlightLimit(t *testing.T) {
	stats := Run(context.Background(), Config{
		Phases:   []schedule.Phase{{ID: "s", DurationSeconds: 1, StartRateMilli: 100_000, RateMilli: 100_000}},
		Start:    time.Now(),
		InFlight: 2,
		Iterate:  func(context.Context, Tick) { time.Sleep(400 * time.Millisecond) },
	})
	st := stats[0]
	checkAccounting(t, st)
	// Два слота по 400 ms за 1 s: 2 + 2 + 2 отправки, остальное — без слота.
	if st.Planned != 100 || st.Sent < 4 || st.Sent > 8 || st.UnsentSlot != st.Planned-st.Sent || !st.LimitedByInFlight {
		t.Fatalf("%+v", st)
	}
	if st.SlotWait.Max < 100_000 {
		t.Fatalf("slot wait max %v µs", st.SlotWait.Max)
	}
	if st.DispatchDelay.Quantile(0.5) > 20_000 {
		t.Fatalf("dispatch delay p50 %v µs: slot wait leaked into it", st.DispatchDelay.Quantile(0.5))
	}
}

func TestRealClockCancelKeepsAccounting(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	stats := Run(ctx, Config{
		Phases:  []schedule.Phase{{ID: "s", DurationSeconds: 1, StartRateMilli: 200_000, RateMilli: 200_000}},
		Start:   time.Now(),
		Iterate: func(context.Context, Tick) {},
	})
	st := stats[0]
	checkAccounting(t, st)
	if st.Planned < 40 || st.Planned > 80 {
		t.Fatalf("planned %d after 300 ms at 200 it/s", st.Planned)
	}
}
