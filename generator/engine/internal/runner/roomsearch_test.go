package runner

import (
	"testing"
	"time"

	"capacitylab.dev/engine/internal/search"
	"capacitylab.dev/engine/internal/summary"
)

// Scenario: A failing slot is not restarted in a loop — пауза слота 1, 2, 4… s, не больше 30 s.
func TestRoomSlotBackoff(t *testing.T) {
	want := []time.Duration{1, 2, 4, 8, 16, 30, 30, 30}
	for i, w := range want {
		if got := slotBackoff(i); got != w*time.Second {
			t.Fatalf("backoff after %d failures: %v, want %v", i, got, w*time.Second)
		}
	}
}

// Scenario: Quiet replies far under the objective are stable — 40, 46 и 38 ms при цели 800 ms устойчивы; те же
// числа около цели (400, 460, 380) — расходятся больше чем на 10 %.
func TestRoomWindowsStable(t *testing.T) {
	if !RoomWindowsStable([]float64{40, 46, 38}, 800) {
		t.Fatal("quiet windows under half the objective are not stable")
	}
	if RoomWindowsStable([]float64{400, 460, 380}, 800) {
		t.Fatal("windows over half the objective that disagree by more than 10% are stable")
	}
	if !RoomWindowsStable([]float64{900, 500, 505, 498}, 800) || RoomWindowsStable([]float64{40, 46}, 800) {
		t.Fatal("stability is judged by the last three windows")
	}
}

// Scenario: A move of a failed stage does not fail the next one — ход, отправленный до рассадки открытой ступени
// (на прежней), её не судит; ход после рассадки — судит, пока ступень открыта.
func TestRoomMoveBelongsToStageItWasSentIn(t *testing.T) {
	seated := time.Unix(1000, 0)
	rs := &roomSearch{st: &roomStage{i: 1, level: 6, start: seated.Add(-20 * time.Second), seated: seated}, c: &search.Config{}}
	lr := &liveRoom{rs: rs, warmAt: seated.Add(-time.Minute)}
	if lr.judged(seated.Add(-time.Second)) != nil {
		t.Fatal("a move sent before the stage was seated is judged by it")
	}
	if lr.judged(seated.Add(time.Second)) == nil {
		t.Fatal("a move sent after seating is not judged")
	}
	rs.ended = true
	if lr.judged(seated.Add(time.Second)) != nil {
		t.Fatal("a closed search still judges moves")
	}
	if (&liveRoom{rs: &roomSearch{st: rs.st}}).judged(seated.Add(time.Second)) != nil {
		t.Fatal("a room that has not warmed up is judged")
	}
}

// status --wait: закрытая ступень поиска комнат идёт в живой ход с уровнем в комнатах, названием единицы и решением
// без выборки (гистограмма не для снимка).
func TestRoomSearchLiveStage(t *testing.T) {
	t0 := time.Unix(1_000, 0)
	rs := &roomSearch{start: t0, names: &summary.UnitNames{One: "game", Many: "games"}}
	st := &roomStage{i: 1, level: 4, start: t0.Add(30 * time.Second), unanswered: 1, failed: 2}
	st.reply.Record(50_000)
	st.reply.Record(70_000)
	next := int64(8)
	d := summary.SearchDecision{Stage: "s2", Level: 4, Outcome: "pass", NextLevel: &next, Judged: &summary.RoomStage{}}
	rs.closeLive(st, d, t0.Add(150*time.Second))
	got := rs.liveStages()
	if len(got) != 1 {
		t.Fatalf("live stages %d", len(got))
	}
	l := got[0]
	if l.RPS != 4 || l.Requests != 3 || l.Failed != 2 || l.DurationS != 120 || l.StartS != 30 || l.End != "pass" ||
		l.Decision == nil || l.Decision.Judged != nil || *l.Decision.NextLevel != 8 || l.Units == nil || l.Units.Many != "games" {
		t.Fatalf("live stage %+v decision %+v", l, l.Decision)
	}
}

// Ревью PR 445: комната, павшая до прогрева на рассаженной ступени, идёт в правило комнат, а провалы рассадки в
// паузе перед ступенью не копятся в «три подряд».
func TestRoomFailuresBeforeWarmUpCount(t *testing.T) {
	now := time.Now()
	rs := &roomSearch{st: &roomStage{i: 1, level: 8, start: now.Add(-time.Minute), seated: now.Add(-30 * time.Second)}}
	for range 2 {
		if !rs.end(&liveRoom{rs: rs}, true) {
			t.Fatal("search ended after two failures")
		}
	}
	if rs.st.roomsFail != 2 || rs.seatFails != 2 {
		t.Fatalf("roomsFail %d seatFails %d, want 2 and 2", rs.st.roomsFail, rs.seatFails)
	}
	paused := &roomSearch{st: &roomStage{i: 2, level: 6, start: now.Add(10 * time.Second)}}
	for range 3 {
		paused.end(&liveRoom{rs: paused}, true)
	}
	if paused.seatFails != 0 || paused.st.roomsFail != 0 {
		t.Fatalf("failures in the pause counted: seatFails %d roomsFail %d", paused.seatFails, paused.st.roomsFail)
	}
}
