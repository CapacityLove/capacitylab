//go:build go1.25

package runner

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/media"
	"capacitylab.dev/engine/internal/simtarget"
)

// tableMedia — LiveKit из подделки: у каждого участника neighbours соседей шлют пакет каждые 20 ms; silentFor > 0 —
// соседи участника с этим номером молчат.
type tableMedia struct {
	neighbours int
	silentFor  int64
	joined     atomic.Int64
	mu         sync.Mutex
	urls       []string
	tokens     []string
}

type tableConn struct{ cancel context.CancelFunc }

func (c *tableConn) BytesOut() int64    { return 1000 }
func (c *tableConn) RTT() time.Duration { return 20 * time.Millisecond }
func (c *tableConn) Close()             { c.cancel() }

func (f *tableMedia) Connect(ctx context.Context, url, token string, o media.Options, ev media.Events) (media.Conn, error) {
	n := f.joined.Add(1)
	f.mu.Lock()
	f.urls, f.tokens = append(f.urls, url), append(f.tokens, token)
	f.mu.Unlock()
	cctx, cancel := context.WithCancel(context.Background())
	for i := range f.neighbours {
		id := fmt.Sprintf("TR_%d_%d", n, i)
		ev.Published(id)
		ev.Subscribed(id)
		go func() {
			seq := uint16(0)
			for {
				select {
				case <-cctx.Done():
					return
				case <-time.After(20 * time.Millisecond):
				}
				if n == f.silentFor {
					continue
				}
				seq++
				ev.Packet(id, seq, uint32(seq)*960, 48000, 80, time.Now())
			}
		}()
	}
	return &tableConn{cancel: cancel}, nil
}

// tokenTarget — цель, которая отвечает токеном LiveKit и запоминает путь и Authorization запросов токена.
type tokenTarget struct {
	http.RoundTripper
	mu   sync.Mutex
	auth []string
}

func (t *tokenTarget) RoundTrip(req *http.Request) (*http.Response, error) {
	if strings.HasSuffix(req.URL.Path, "/livekit-token") {
		t.mu.Lock()
		t.auth = append(t.auth, req.URL.Path+" "+req.Header.Get("Authorization"))
		t.mu.Unlock()
	}
	return t.RoundTripper.RoundTrip(req)
}

// mediaRoomFlow — стол из 3: место 0 создаёт лобби, сессия игры каждого шлёт hello и по его эху (событие игры)
// открывает медиа с токеном лобби, затем держит игру 20 s.
func mediaRoomFlow() m {
	f := flow("game", "load", 1, 5, nil,
		step("create", "create", m{"seats": []any{0}, "outputs": m{"lobby": "$statusCode"}}),
		step("chat", "ws", m{
			"parameters": []any{m{"in": "header", "name": "Authorization", "value": "Bearer player"}},
			"websocket": m{
				"media": m{"when": m{"contains": "hello"}, "livekit": m{
					"tokenPath":    []any{"/api/lobbies/", "$room.steps.create.outputs.lobby", "/livekit-token"},
					"tokenPointer": "/token", "urlPointer": "/url", "host": "lk.example.com", "publish": "speech"}},
				"messages": []any{
					m{"reply": m{"contains": "hello"}, "timeoutMs": 5000},
					m{"barrier": "seated", "timeoutMs": 60_000}, m{"holdMs": 20_000}}}}))
	f["room"] = m{"size": 3}
	f["maxInFlight"] = 30
	return f
}

func runMedia(t *testing.T, f *tableMedia, target http.RoundTripper, maxSeconds int) outcome {
	t.Helper()
	ws := &simtarget.WS{ReplyDelay: 10 * time.Millisecond}
	ops := []any{op("create", "POST", "/lobby", []any{200}, nil), op("ws", "GET", "/ws", []any{101}, []any{"hello", nil, nil})}
	return runJob(t, featureJob(t, ops, []any{mediaRoomFlow()}, nil), target, maxSeconds,
		Options{StopGrace: time.Second, DialSession: ws.Dial, Media: f})
}

func tokenSim() *tokenTarget {
	sim := simtarget.New(61)
	sim.Body = `{"token":"t-secret","url":"wss://lk.example.com","video":{"width":640}}`
	return &tokenTarget{RoundTripper: sim}
}

// Scenario: Ten players join the table's media (стол из 3): медиа открывается внутри сессии по событию игры, токен —
// GET лобби с авторизацией сессии; конец сессии закрывает медиа cancelled; в сводке — подключение, пакеты, треки.
func TestTenPlayersJoinTheTablesMedia(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f, target := &tableMedia{neighbours: 2}, tokenSim()
		out := runMedia(t, f, target, 5+60)
		md, w := out.summary.Media, out.summary.Websocket
		if md == nil || md.Participants != 15 || md.Cancelled != 15 || len(md.Failed) != 0 || md.Step != "chat" {
			t.Fatalf("media %+v", md)
		}
		if w == nil || w.Endings["done"] != 15 {
			t.Fatalf("websocket %+v", w)
		}
		if md.Tracks.Expected != 30 || md.Tracks.Received != 30 || md.Packets == 0 || md.FirstMs.P95 <= 0 || md.InKbps <= 0 ||
			md.Loss != 0 || md.RTTMs == nil || *md.RTTMs != 20 {
			t.Fatalf("media %+v", md)
		}
		if len(target.auth) != 15 || target.auth[0] != "/api/lobbies/200/livekit-token Bearer player" {
			t.Fatalf("token requests %v", target.auth)
		}
		if f.tokens[0] != "t-secret" || f.urls[0] != "wss://lk.example.com" || out.summary.Stages[0].Media == nil {
			t.Fatalf("token %v url %v", f.tokens[0], f.urls[0])
		}
		if raw, _ := json.Marshal(out.summary); !strings.Contains(string(raw), `"media":{`) || strings.Contains(string(raw), "t-secret") {
			t.Fatalf("summary leaks the token or lacks media")
		}
	})
}

// Scenario: A silent subscription is a failure: соседи одного участника молчат — через 10 s его сессия кончается
// media (no_media), комната отменяется, медиа остальных кончается cancelled.
func TestASilentSubscriptionFailsTheRoom(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &tableMedia{neighbours: 2, silentFor: 1}
		out := runMedia(t, f, tokenSim(), 5+60)
		md, w := out.summary.Media, out.summary.Websocket
		if md == nil || md.Failed[media.FailNoMedia] != 1 || md.Cancelled < 2 {
			t.Fatalf("media %+v", md)
		}
		if w == nil || w.Endings["media"] != 1 || w.Endings["cancelled"] < 2 {
			t.Fatalf("websocket %+v", w)
		}
	})
}
