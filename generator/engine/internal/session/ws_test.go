package session

import (
	"bufio"
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gorilla/websocket"

	"capacitylab.dev/engine/internal/jsonv"
	"capacitylab.dev/engine/internal/protobuf"
)

// server — цель в памяти: handler ведёт сессию на серверном конце трубы; protocol — пришедший Sec-WebSocket-Protocol.
type server struct {
	handler  func(ws *websocket.Conn)
	mu       sync.Mutex
	protocol string
	dialed   int
}

type hijack struct {
	conn net.Conn
	brw  *bufio.ReadWriter
	h    http.Header
}

func (h *hijack) Header() http.Header         { return h.h }
func (h *hijack) Write(b []byte) (int, error) { return h.conn.Write(b) }
func (h *hijack) WriteHeader(code int) {
	fmt.Fprintf(h.conn, "HTTP/1.1 %d %s\r\nContent-Length: 0\r\n\r\n", code, http.StatusText(code))
}
func (h *hijack) Hijack() (net.Conn, *bufio.ReadWriter, error) { return h.conn, h.brw, nil }

func (s *server) dial(context.Context, string, string) (net.Conn, error) {
	client, conn := net.Pipe()
	s.mu.Lock()
	s.dialed++
	s.mu.Unlock()
	go func() {
		defer conn.Close()
		br := bufio.NewReader(conn)
		req, err := http.ReadRequest(br)
		if err != nil {
			return
		}
		s.mu.Lock()
		s.protocol = req.Header.Get("Sec-WebSocket-Protocol")
		s.mu.Unlock()
		up := websocket.Upgrader{Subprotocols: websocket.Subprotocols(req)}
		ws, err := up.Upgrade(&hijack{conn: conn, brw: bufio.NewReadWriter(br, bufio.NewWriter(conn)), h: http.Header{}}, req, nil)
		if err != nil {
			return
		}
		s.handler(ws)
	}()
	return client, nil
}

func spec(t *testing.T, text string) *Spec {
	t.Helper()
	var raw jsonv.Raw
	if err := raw.UnmarshalJSON([]byte(text)); err != nil {
		t.Fatal(err)
	}
	s, err := ParseSpec(raw)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func open(t *testing.T, srv *server, s *Spec, body string, env Env) *WSResult {
	t.Helper()
	res, err := Websocket(context.Background(), Dialer{Dial: srv.dial}, "http://target.test/ws", http.Header{}, []byte(body), s, env)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func noRoom() Env { return Env{Seat: -1} }

// tableCodec — `codec` шага со схемой стенда.
func tableCodec(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile("../../testdata/protobuf/table.v1.codec.json")
	if err != nil {
		t.Fatal(err)
	}
	return `{"protobuf":` + string(raw) + `}`
}

func parse(t *testing.T, text string) any {
	t.Helper()
	v, err := jsonv.Parse([]byte(text))
	if err != nil {
		t.Fatal(err)
	}
	return v
}

// load-websocket, «The speaker nominates on its own turn»: место из capture, ход — только своему месту.
func TestSpeakerNominatesOnItsOwnTurn(t *testing.T) {
	codec := tableCodec(t)
	s := spec(t, `{"codec":`+codec+`,
		"capture":[{"when":{"pointer":"/role_assignment","present":true},"set":{"my_seat":"/role_assignment/seat_number"}}],
		"answers":[{"when":[{"pointer":"/phase_change/phase","equals":"GAME_PHASE_SPEAKING"},
			{"pointer":"/phase_change/current_speaker_seat","equals":"$session.my_seat"}],
			"value":{"nominate":{"target_seat":{"$random":{"min":1,"max":10}}}}}],
		"messages":[{"expect":{"pointer":"/game_end","present":true},"timeoutMs":5000}]}`)
	for seat, nominates := range map[int]bool{3: true, 5: false} {
		var got []string
		srv := &server{handler: func(ws *websocket.Conn) {
			pb := s.Codec
			for _, msg := range []string{
				fmt.Sprintf(`{"role_assignment":{"seat_number":%d,"role":"ROLE_CITIZEN"}}`, seat),
				`{"phase_change":{"phase":"GAME_PHASE_SPEAKING","current_speaker_seat":3}}`,
			} {
				frame, err := pb.Encode(pb.Receive, parse(t, msg))
				if err != nil {
					t.Error(err)
					return
				}
				_ = ws.WriteMessage(websocket.BinaryMessage, frame)
			}
			_ = ws.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
			if kind, data, err := ws.ReadMessage(); err == nil && kind == websocket.BinaryMessage {
				doc, _ := pb.Decode(pb.Send, data)
				got = append(got, jsonv.MustStringify(doc))
			}
			end, _ := pb.Encode(pb.Receive, parse(t, `{"game_end":{}}`))
			_ = ws.WriteMessage(websocket.BinaryMessage, end)
			_, _, _ = ws.ReadMessage()
		}}
		res := open(t, srv, s, `[null]`, noRoom())
		if res.End != Done {
			t.Fatalf("seat %d: end %s", seat, res.End)
		}
		if nominates != (len(got) == 1 && strings.Contains(got[0], `"nominate"`)) {
			t.Fatalf("seat %d: sent %v", seat, got)
		}
	}
}

// load-websocket, «A capture while waiting at the barrier»: кадр, пришедший на барьере, всё равно записан.
func TestCaptureWhileWaitingAtTheBarrier(t *testing.T) {
	s := spec(t, `{"capture":[{"when":{"pointer":"/type","equals":"role"},"set":{"role":"/role"}}],
		"answers":[{"when":{"pointer":"/type","equals":"ask"},"value":{"role":"$session.role"}}],
		"messages":[{"barrier":"seated","timeoutMs":5000},{"expect":{"contains":"bye"},"timeoutMs":5000}]}`)
	release := make(chan struct{})
	var answer string
	srv := &server{handler: func(ws *websocket.Conn) {
		_ = ws.WriteMessage(websocket.TextMessage, []byte(`{"type":"role","role":"ROLE_RIVAL"}`))
		time.Sleep(150 * time.Millisecond)
		close(release)
		_ = ws.WriteMessage(websocket.TextMessage, []byte(`{"type":"ask"}`))
		if _, data, err := ws.ReadMessage(); err == nil {
			answer = string(data)
		}
		_ = ws.WriteMessage(websocket.TextMessage, []byte(`bye`))
		_, _, _ = ws.ReadMessage()
	}}
	env := Env{Seat: 1, Barrier: func(string) <-chan struct{} { return release }}
	res := open(t, srv, s, `[]`, env)
	if res.End != Done || answer != `{"role":"ROLE_RIVAL"}` {
		t.Fatalf("end %s, answer %q", res.End, answer)
	}
}

// load-websocket, «The rivals of a room shares one target»: seed из $room.id и круга даёт одно число.
func TestRivalsShareOneTarget(t *testing.T) {
	template := parse(t, `{"night_move_select":{"target_seat":{"$random":{"min":1,"max":10,
		"seed":["$room.id","$message#/phase_change/round_number"]}}}}`)
	pick := func(room string, round int) any {
		st := &state{vars: map[string]any{}, values: map[string]any{"$room.id": room}}
		f := &Frame{Decoded: true, Doc: parse(t, fmt.Sprintf(`{"phase_change":{"round_number":%d}}`, round))}
		v, ok := st.render(template, f)
		if !ok {
			t.Fatal("render")
		}
		if v, ok = draw(v); !ok {
			t.Fatal("draw")
		}
		got, _ := jsonv.ResolvePointer(v, "/night_move_select/target_seat")
		return got
	}
	first := pick("room-1", 2)
	for range 3 {
		if pick("room-1", 2) != first {
			t.Fatal("three members of one room drew different targets")
		}
	}
	differs := false
	for round := 3; round < 20; round++ {
		differs = differs || pick("room-1", round) != first
	}
	if !differs {
		t.Fatal("another round never draws another target")
	}
}

// load-websocket, «A token in the subprotocol»: значение итерации целиком; не token — refused без рукопожатия.
func TestTokenInTheSubprotocol(t *testing.T) {
	s := spec(t, `{"subprotocol":["bearer","$steps.login.outputs.token"],"messages":[{"holdMs":10}]}`)
	srv := &server{handler: func(ws *websocket.Conn) { _, _, _ = ws.ReadMessage() }}
	res := open(t, srv, s, `[]`, Env{Seat: -1, Values: map[string]any{"$steps.login.outputs.token": "eyJabc.def-1"}})
	if res.End != Done || srv.protocol != "bearer, eyJabc.def-1" {
		t.Fatalf("end %s, protocol %q", res.End, srv.protocol)
	}
	bad := &server{handler: func(*websocket.Conn) {}}
	res = open(t, bad, s, `[]`, Env{Seat: -1, Values: map[string]any{"$steps.login.outputs.token": "a b"}})
	if res.End != Refused || bad.dialed != 0 {
		t.Fatalf("a token with a space: end %s, dialed %d", res.End, bad.dialed)
	}
}

// load-websocket, «A delayed answer after the session ended»: отложенный ответ закрытой сессии не уходит.
func TestDelayedAnswerAfterTheSessionEnded(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := spec(t, `{"answers":[{"when":{"contains":"go"},"value":"late","after":{"minMs":5000,"maxMs":5000}}],
			"messages":[{"holdMs":1000}]}`)
		got := 0
		srv := &server{handler: func(ws *websocket.Conn) {
			_ = ws.WriteMessage(websocket.TextMessage, []byte("go"))
			for {
				if _, data, err := ws.ReadMessage(); err != nil {
					return
				} else if string(data) == "late" {
					got++
				}
			}
		}}
		res := open(t, srv, s, `[]`, noRoom())
		time.Sleep(10 * time.Second)
		synctest.Wait()
		if res.End != Done || got != 0 || res.AnswerSkipped != 0 {
			t.Fatalf("end %s, late answers %d", res.End, got)
		}
	})
}

// load-websocket, «A timeout in minutes»: ожидание до 20 мин, партия кончается на 11-й минуте.
func TestTimeoutInMinutes(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := spec(t, `{"messages":[{"expect":{"pointer":"/game_end","present":true},"timeoutMs":1200000}]}`)
		srv := &server{handler: func(ws *websocket.Conn) {
			time.Sleep(11 * time.Minute)
			_ = ws.WriteMessage(websocket.TextMessage, []byte(`{"game_end":{"winner":"town"}}`))
			_, _, _ = ws.ReadMessage()
		}}
		if res := open(t, srv, s, `[]`, noRoom()); res.End != Done || res.Session < 11*time.Minute {
			t.Fatalf("end %s after %s", res.End, res.Session)
		}
	})
}

// load-websocket, «Rejected moves are visible» и «An answer is measured».
func TestAnswersAreMeasuredAndRejectionsCounted(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s2 := spec(t, `{"tally":{"errors":{"pointer":"/error","present":true}},
			"answers":[{"when":{"pointer":"/turn","present":true},"value":{"move":"$message#/turn"},
				"reply":{"match":{"pointer":"/ack","present":true},"timeoutMs":2000}}],
			"messages":[{"expect":{"contains":"end"},"timeoutMs":60000}]}`)
		srv := &server{handler: func(ws *websocket.Conn) {
			for turn := 1; turn <= 4; turn++ {
				_ = ws.WriteMessage(websocket.TextMessage, []byte(fmt.Sprintf(`{"turn":%d}`, turn)))
				if _, _, err := ws.ReadMessage(); err != nil {
					return
				}
				switch turn {
				case 1, 2:
					time.Sleep(40 * time.Millisecond)
					_ = ws.WriteMessage(websocket.TextMessage, []byte(`{"ack":true}`))
				case 3:
					_ = ws.WriteMessage(websocket.TextMessage, []byte(`{"error":{"code":409}}`))
					time.Sleep(3 * time.Second) // ответа на ход нет
				case 4:
					_ = ws.WriteMessage(websocket.TextMessage, []byte(`{"error":{"code":409}}`))
				}
			}
			_ = ws.WriteMessage(websocket.TextMessage, []byte("end"))
			_, _, _ = ws.ReadMessage()
		}}
		res := open(t, srv, s2, `[]`, noRoom())
		if res.End != Done || res.Tally["errors"] != 2 || len(res.Replies) != 2 || res.Replies[0] != 40*time.Millisecond {
			t.Fatalf("end %s, tally %v, replies %v", res.End, res.Tally, res.Replies)
		}
		// Ход 3 без ответа за 2 s; срок хода 4 не истёк к концу сессии — не считается.
		if res.AnswerUnanswered != 1 {
			t.Fatalf("unanswered %d", res.AnswerUnanswered)
		}
	})
}

// Кодек в сессии: сообщение тела — бинарным кадром, ответ сопоставляется по раскодированному кадру; текстовый
// кадр при кодеке — undecoded.
func TestProtobufSessionFrames(t *testing.T) {
	s := spec(t, `{"codec":`+tableCodec(t)+`,"messages":[{"reply":{"pointer":"/request_id","equals":1},"timeoutMs":5000}]}`)
	var pb *protobuf.Schema = s.Codec
	var got string
	srv := &server{handler: func(ws *websocket.Conn) {
		kind, data, err := ws.ReadMessage()
		if err != nil || kind != websocket.BinaryMessage {
			return
		}
		doc, _ := pb.Decode(pb.Send, data)
		got = jsonv.MustStringify(doc)
		_ = ws.WriteMessage(websocket.TextMessage, []byte(`{"request_id":1}`))
		ack, _ := pb.Encode(pb.Receive, parse(t, `{"request_id":1,"request_ack":{}}`))
		_ = ws.WriteMessage(websocket.BinaryMessage, ack)
		_, _, _ = ws.ReadMessage()
	}}
	res := open(t, srv, s, `[{"request_id":1,"join_lobby":{"lobby_id":"L-1"}}]`, noRoom())
	if res.End != Done || res.Undecoded != 1 || res.Received != 2 || len(res.Replies) != 1 {
		t.Fatalf("%+v", res)
	}
	if !strings.Contains(got, `"lobby_id":"L-1"`) {
		t.Fatalf("server got %s", got)
	}
}

// Барьер, который не дождался, — room_wait; элемент чужого места пропускается.
func TestBarrierTimeoutAndSeats(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := spec(t, `{"messages":[{"timeoutMs":1000,"seats":[0]},{"barrier":"seated","timeoutMs":60000}]}`)
		var first string
		srv := &server{handler: func(ws *websocket.Conn) {
			if _, data, err := ws.ReadMessage(); err == nil {
				first = string(data)
			}
		}}
		never := make(chan struct{})
		res := open(t, srv, s, `["start"]`, Env{Seat: 2, Barrier: func(string) <-chan struct{} { return never }})
		if res.End != RoomWait || Failure(res.End) != "room_wait" || first != "" {
			t.Fatalf("end %s, seat 2 sent %q", res.End, first)
		}
	})
}

// ws-named-moves, «Moves are measured by name»: ход join (сообщение) и ходы skip_speech и night_move (answer) — каждый по
// своему имени, а общие reply и answer_unanswered шага держат все.
func TestMovesAreMeasuredByName(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := spec(t, `{"answers":[
			{"name":"skip_speech","when":{"pointer":"/speak","present":true},"value":{"skip":1},
				"reply":{"match":{"pointer":"/ack","equals":"skip"},"timeoutMs":5000}},
			{"name":"night_move","when":{"pointer":"/night","present":true},"value":{"kill":1},
				"reply":{"match":{"pointer":"/ack","equals":"kill"},"timeoutMs":5000}}],
			"messages":[{"name":"join","reply":{"contains":"joined"},"timeoutMs":5000},
				{"expect":{"contains":"end"},"timeoutMs":60000}]}`)
		srv := &server{handler: func(ws *websocket.Conn) {
			_, _, _ = ws.ReadMessage()
			_ = ws.WriteMessage(websocket.TextMessage, []byte(`"joined"`))
			_ = ws.WriteMessage(websocket.TextMessage, []byte(`{"speak":1}`))
			_, _, _ = ws.ReadMessage()
			time.Sleep(50 * time.Millisecond)
			_ = ws.WriteMessage(websocket.TextMessage, []byte(`{"ack":"skip"}`))
			for night := 0; night < 2; night++ {
				_ = ws.WriteMessage(websocket.TextMessage, []byte(`{"night":1}`))
				_, _, _ = ws.ReadMessage()
				if night == 0 {
					time.Sleep(2 * time.Second)
					_ = ws.WriteMessage(websocket.TextMessage, []byte(`{"ack":"kill"}`))
				} else {
					time.Sleep(6 * time.Second) // без ответа в срок
				}
			}
			_ = ws.WriteMessage(websocket.TextMessage, []byte(`{"night":0,"x":"end"}`))
			_, _, _ = ws.ReadMessage()
		}}
		res := open(t, srv, s, `[{"join":1}]`, noRoom())
		if res.End != Done {
			t.Fatalf("end %s", res.End)
		}
		skip, kill, join := res.Moves["skip_speech"], res.Moves["night_move"], res.Moves["join"]
		if skip == nil || skip.Sent != 1 || len(skip.Replies) != 1 || skip.Replies[0] != 50*time.Millisecond {
			t.Fatalf("skip_speech %+v", skip)
		}
		if kill == nil || kill.Sent != 3 || len(kill.Replies) != 1 || kill.Replies[0] != 2*time.Second || kill.Unanswered != 1 {
			t.Fatalf("night_move %+v", kill)
		}
		if join == nil || join.Sent != 1 || len(join.Replies) != 1 {
			t.Fatalf("join %+v", join)
		}
		if len(res.Replies) != 3 || res.AnswerUnanswered != 1 {
			t.Fatalf("step replies %v unanswered %d", res.Replies, res.AnswerUnanswered)
		}
	})
}

// ws-named-moves, «A name without a reply is refused» (движок): имя без reply — engine_feature.
func TestMoveNameNeedsReply(t *testing.T) {
	if _, err := ParseSpec(jsonv.Raw{Set: true, V: parse(t, `{"messages":[{"name":"start","timeoutMs":1000,"expect":{"contains":"x"}}]}`)}); err == nil {
		t.Fatal("a name without a reply is accepted")
	}
}
