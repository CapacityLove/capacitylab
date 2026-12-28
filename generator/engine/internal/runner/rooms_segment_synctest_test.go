//go:build go1.25

package runner

import (
	"fmt"
	"math"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/simtarget"
)

// Scenario: Rooms from several regions. Каждой части хватает слотов на свои целые комнаты, как бы ни делился план:
// ни одна комната не пропущена из-за нехватки слота. maxInFlight — на весь прогон, как его считает
// компилятор (openInFlightOf): частота × (удержание + 4 с) × размер.
func TestEveryPartHasSlotsForItsRooms(t *testing.T) {
	const size, holdS, durationS = 10, 60, 300
	for _, c := range []struct {
		rateMilli int
		weights   []int
	}{
		{500, []int{1}}, {500, []int{95, 5}}, {500, []int{60, 30, 10}}, {500, []int{1, 1, 1, 1, 1, 1, 1}},
		{250, []int{1, 1, 1}}, {100, []int{99, 1}}, {500, []int{47, 53}}, {500, []int{33, 67}}, {2000, []int{47, 53}},
	} {
		t.Run(fmt.Sprint(c.rateMilli, c.weights), func(t *testing.T) {
			total, sequence := 0, "0"
			for _, w := range c.weights {
				total += w
			}
			sum := 0
			for _, w := range c.weights {
				sum += w
				sequence += fmt.Sprintf(",%d/%d", sum, total)
			}
			at := 0
			for part, w := range c.weights {
				synctest.Test(t, func(t *testing.T) {
					f := flow("game", "load", 1, durationS, nil,
						step("chat", "ws", m{"websocket": m{"messages": []any{m{"holdMs": holdS * 1000}}}}))
					ph := f["phases"].([]any)[0].(m)
					ph["startRateMilli"], ph["rateMilli"] = c.rateMilli, c.rateMilli
					f["room"] = m{"size": size}
					f["maxInFlight"] = int(math.Ceil(float64(c.rateMilli*(holdS+4))/1000)) * size
					extra := m{}
					if len(c.weights) > 1 {
						extra["executionSegment"] = fmt.Sprintf("%d/%d:%d/%d", at, total, at+w, total)
						extra["executionSegmentSequence"] = sequence
					}
					raw := featureJob(t, roomOps(200), []any{f}, extra)
					ws := &simtarget.WS{ReplyDelay: 10 * time.Millisecond}
					out := runFeature(t, raw, simtarget.New(1), ws, durationS+2*holdS)
					st := out.summary.Stages[0]
					if st.UnsentSlot != nil && *st.UnsentSlot != 0 {
						t.Errorf("часть %d: без слота %d из %d комнат", part, *st.UnsentSlot, *st.Planned)
					}
				})
				at += w
			}
		})
	}
}
