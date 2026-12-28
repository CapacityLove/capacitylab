//go:build go1.25

package runner

import (
	"net/http"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/simtarget"
)

// urls — цель, которая запоминает запросы.
type urls struct {
	http.RoundTripper
	mu   sync.Mutex
	seen []string
}

func (u *urls) RoundTrip(req *http.Request) (*http.Response, error) {
	u.mu.Lock()
	u.seen = append(u.seen, req.URL.RequestURI())
	u.mu.Unlock()
	return u.RoundTripper.RoundTrip(req)
}

// roomFlow — комнатный сценарий из 3 мест: место 0 создаёт лобби (create), места 1–2 входят в него по
// $room.steps.create.outputs.lobby и держат сессию; все ждут у барьера.
func roomFlow(hold int64) m {
	f := flow("game", "load", 1, 5, nil,
		step("create", "create", m{"seats": []any{0}, "outputs": m{"lobby": "$statusCode"}}),
		step("join", "join", m{"seats": []any{1, 2}, "parameters": []any{
			m{"in": "query", "name": "lobby", "value": "$room.steps.create.outputs.lobby"},
			m{"in": "query", "name": "seat", "value": "$room.seat"}}}),
		step("chat", "ws", m{"websocket": m{"messages": []any{
			m{"barrier": "seated", "timeoutMs": 60_000}, m{"holdMs": hold}}}}))
	f["room"] = m{"size": 3}
	f["maxInFlight"] = 30
	return f
}

func roomOps(createStatus int) []any {
	return []any{op("create", "POST", "/lobby", []any{createStatus}, nil), op("join", "POST", "/join", []any{200}, nil),
		op("ws", "GET", "/ws", []any{101}, []any{"hello", nil})}
}

// Scenario: Each seat is its own user / Seats, shared outputs and barriers: 5 комнат по 3 места — 5 итераций и
// транзакций, 15 сессий; места 1–2 входят в лобби места 0, сессии всех трёх проходят барьер.
func TestRoomsRunSeatsWithSharedOutputs(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := &urls{RoundTripper: simtarget.New(51)}
		ws := &simtarget.WS{ReplyDelay: 10 * time.Millisecond}
		out := runFeature(t, featureJob(t, roomOps(200), []any{roomFlow(2000)}, nil), target, ws, 5+60)
		s := out.summary
		if s.BusinessOperations == nil || *s.BusinessOperations != 5 {
			t.Fatalf("business operations %v", s.BusinessOperations)
		}
		w := s.Websocket
		if w == nil || w.Sessions != 15 || w.Endings["done"] != 15 {
			t.Fatalf("websocket %+v", w)
		}
		if s.RoomMembersMax == nil || *s.RoomMembersMax < 3 {
			t.Fatalf("room_members_max %v", s.RoomMembersMax)
		}
		joins := 0
		for _, u := range target.seen {
			if u == "/join?lobby=200&seat=1" || u == "/join?lobby=200&seat=2" {
				joins++
			}
		}
		if joins != 10 {
			t.Fatalf("joins %d of %v", joins, target.seen)
		}
	})
}

// Scenario: A room ends with its first failure: место 0 получает не тот статус на create — места 1–2, ждущие
// $room.steps.create, останавливаются сразу; сессий и room_wait нет, провал — один запрос на комнату.
func TestRoomFailsWithItsFirstMember(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := &urls{RoundTripper: simtarget.New(52)}
		ws := &simtarget.WS{ReplyDelay: 10 * time.Millisecond}
		start := time.Now()
		out := runFeature(t, featureJob(t, roomOps(201), []any{roomFlow(300_000)}, nil), target, ws, 5+400)
		s := out.summary
		if time.Since(start) > 120*time.Second {
			t.Fatalf("room waited %v", time.Since(start))
		}
		if s.Requests != 5 || s.FailedRate != 1 || s.Websocket != nil {
			t.Fatalf("requests %d, failed %v, websocket %+v", s.Requests, s.FailedRate, s.Websocket)
		}
	})
}

// Scenario: A room ends with its first failure (сессия): место 0 падает после того, как места 1–2 открыли сессии —
// их сессии кончаются cancelled, а не done или timeout.
func TestRoomCancelsOpenSessions(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ws := &simtarget.WS{ReplyDelay: 10 * time.Millisecond}
		f := flow("game", "load", 1, 3, nil,
			step("chat", "ws", m{"seats": []any{1, 2}, "websocket": m{"messages": []any{m{"holdMs": 300_000}}}}),
			step("late", "create", m{"seats": []any{0}}))
		f["room"] = m{"size": 3}
		f["maxInFlight"] = 30
		ops := roomOps(201)
		out := runFeature(t, featureJob(t, ops, []any{f}, nil), simtarget.New(53), ws, 3+400)
		w := out.summary.Websocket
		if w == nil || w.Endings["cancelled"] != 6 || w.Endings["timeout"] != 0 || w.Sessions != 0 {
			t.Fatalf("websocket %+v", w)
		}
	})
}
