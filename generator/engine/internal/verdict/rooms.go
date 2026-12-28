package verdict

import (
	"math"

	"capacitylab.dev/engine/internal/summary"
)

// Вердикт ступени поиска комнат (room-search, roomStageVerdict в shared/analysis/verdict.ts): reply_pXX по ответам на ходы после
// рассадки, где неотвеченный ход — плохой; errors по ответам HTTP и сессиям участников; правило комнат. Время и
// устойчивость ступени ведёт раннер, здесь — только исход по выборке.

// RoomHistScale — scale гистограммы ответов ступени в сводке: по ней же судит движок, чтобы TS совпал.
const RoomHistScale = 5

// RoomsFailShare — доля сыгранных комнат, павших после рассадки, которая проваливает ступень (не меньше двух комнат).
const RoomsFailShare = 0.10

// RoomsFailLimit — сколько павших после рассадки комнат проваливает ступень: max(2, ⌈10 % сыгранных⌉).
func RoomsFailLimit(played int64) int64 {
	return max(2, int64(math.Ceil(RoomsFailShare*float64(played)-1e-9)))
}

// RoomJudged — цели поиска комнат: reply_pXX и errors без `workflows` и `operations`.
func RoomJudged(c summary.StopCondition) bool {
	_, reply := c.Bound(summary.MetricReply)
	return c.Workflows == nil && c.Operations == nil && (reply || c.ErrorRatio > 0)
}

// RoomStage — исход ступени поиска комнат по её выборке: худший из целей и правила комнат.
func RoomStage(st summary.RoomStage, conditions []summary.StopCondition) StageVerdict {
	out := []ConditionVerdict{}
	var errorsAt []int
	reply := false
	add := func(label string, good, n uint64, target float64) {
		out = append(out, ConditionVerdict{Label: label, Outcome: Judge(good, n, target), Good: good, N: n, Target: target})
	}
	for _, c := range conditions {
		if !RoomJudged(c) {
			continue
		}
		if b, ok := c.Bound(summary.MetricReply); ok {
			reply = true
			var good, n uint64
			if st.ReplyHist != nil {
				good, n = CountAtMost(st.ReplyHist, b.MaxMs), total(st.ReplyHist)
			}
			add(c.Label, good, n+uint64(st.Unanswered), b.Target())
		}
		if c.ErrorRatio > 0 {
			add(c.Label, uint64(st.Requests-st.Failed), uint64(st.Requests), 1-c.ErrorRatio)
			errorsAt = append(errorsAt, len(out)-1)
		}
	}
	// Партия держит сессии всю игру: ответов HTTP и концов сессий за ступень мало. Без минимума выборки errors не
	// мешает пройти по reply_pXX (провалить ступень он может всегда); один errors без выборки — too_few.
	if reply {
		for _, i := range errorsAt {
			if out[i].Outcome == TooFew {
				out[i].Outcome = Pass
			}
		}
	}
	if st.RoomsFailed >= RoomsFailLimit(st.RoomsPlayed) {
		out = append(out, ConditionVerdict{Label: "rooms", Outcome: Fail, Good: uint64(st.RoomsPlayed - st.RoomsFailed),
			N: uint64(st.RoomsPlayed), Target: 1 - RoomsFailShare})
	}
	return StageVerdict{Outcome: Worst(out, TooFew), Conditions: out}
}
