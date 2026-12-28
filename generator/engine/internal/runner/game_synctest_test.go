//go:build go1.25

package runner

import (
	"encoding/json"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/simtarget"
	"capacitylab.dev/engine/internal/summary"
)

// game-series, «The engine writes game series per second»: 5 комнат по 3 места, каждое место шлёт ход hi с ответом
// через 10 ms — timeline несёт комнаты и участников в игре, 15 ходов, принятые сообщения и p95 ответа общий и по
// ходу hi; снимок хода — блок game.
func TestRoomRunWritesGameSeries(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := flow("game", "load", 1, 5, nil,
			step("create", "create", m{"seats": []any{0}, "outputs": m{"lobby": "$statusCode"}}),
			step("chat", "ws", m{"websocket": m{"messages": []any{
				m{"name": "hi", "reply": m{"contains": "hello"}, "timeoutMs": 5000},
				m{"barrier": "seated", "timeoutMs": 60_000}, m{"holdMs": 3000}}}}))
		f["room"] = m{"size": 3}
		f["maxInFlight"] = 30
		ops := []any{op("create", "POST", "/lobby", []any{200}, nil), op("ws", "GET", "/ws", []any{101}, []any{"hello", nil, nil})}
		w := &simtarget.Worker{Job: featureJob(t, ops, []any{f}, nil), Token: "run-token"}
		ws := &simtarget.WS{ReplyDelay: 10 * time.Millisecond}
		out := runWith(t, w, simtarget.New(7), 5+60, Options{StopGrace: time.Second, DialSession: ws.Dial})
		s := out.summary
		if s.TimelineSeries == nil || !slices.Equal(s.TimelineSeries.Moves, []string{"hi"}) {
			t.Fatalf("timeline_series %+v", s.TimelineSeries)
		}
		var rooms, players, sent, messages int64
		reply := 0.0
		for _, p := range s.Timeline {
			if p.Rooms == nil || p.Players == nil || p.MovesSent == nil || p.Messages == nil || p.ReplyP95Ms == nil {
				t.Fatalf("point without game series %+v", p)
			}
			rooms, players = max(rooms, *p.Rooms), max(players, *p.Players)
			sent += *p.MovesSent
			messages += *p.Messages
			if len(p.MoveP95Ms) != 1 || p.MoveP95Ms[0] != *p.ReplyP95Ms {
				t.Fatalf("move p95 %v vs reply %v", p.MoveP95Ms, *p.ReplyP95Ms)
			}
			reply = max(reply, *p.ReplyP95Ms)
		}
		// Комната живёт ~3 s при старте раз в секунду: в игре одновременно 3–4 комнаты.
		if rooms < 3 || rooms > 4 || players != 3*rooms || sent != 15 || messages < 15 {
			t.Fatalf("rooms %d, players %d, moves %d, messages %d", rooms, players, sent, messages)
		}
		if reply < 9 || reply > 20 {
			t.Fatalf("reply p95 %v ms", reply)
		}
		_, last, _ := w.Progress()
		var snap struct {
			Game *summary.LiveGame `json:"game"`
		}
		if err := json.Unmarshal(last, &snap); err != nil || snap.Game == nil || snap.Game.MovesSent != 15 ||
			len(snap.Game.Moves) != 1 || snap.Game.Moves[0].Name != "hi" || snap.Game.Moves[0].Sent != 15 || snap.Game.Messages < 15 {
			t.Fatalf("snapshot game %+v (%v): %s", snap.Game, err, last)
		}
	})
}
