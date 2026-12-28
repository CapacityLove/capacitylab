//go:build go1.25

package runner

import (
	"fmt"
	"math/rand/v2"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/simtarget"
	"capacitylab.dev/engine/internal/summary"
)

// Поиск комнат (openspec/changes/room-search) в пузыре testing/synctest: комната из 2 мест, каждое после барьера
// отвечает ходом {"type":"move"} на каждый ping сервера (раз в секунду) и меряет эхо хода.

type gameOpts struct {
	from, to         int
	holdMin, holdMax int64
	gameMs           int64
	login            int // статус логина, который ждёт место; 0 — без логина
	slo              []any
	units            m     // как сценарий называет комнату (`search.units` плана); nil — нет
	startEveryMs     int64 // темп старта комнат (`search.roomStartEveryMs`); 0 — раз в секунду
}

func gameJob(t *testing.T, g gameOpts) []byte {
	t.Helper()
	steps := []any{}
	ops := []any{op("ws", "GET", "/ws", []any{101}, nil)}
	if g.login != 0 {
		ops = append(ops, op("login", "POST", "/login", []any{g.login}, nil))
		steps = append(steps, step("login", "login", nil))
	}
	steps = append(steps, step("play", "ws", m{"websocket": m{
		"messages": []any{m{"barrier": "seated", "timeoutMs": 60_000}, m{"holdMs": g.gameMs}},
		"answers": []any{m{"when": m{"pointer": "/type", "equals": "ping"}, "value": m{"type": "move"},
			"reply": m{"match": m{"pointer": "/type", "equals": "move"}, "timeoutMs": 3000}}}}}))
	f := flow("game", "load", 1, g.holdMax, nil, steps...)
	f["room"] = m{"size": 2}
	f["maxInFlight"] = 2 * g.to
	slo := g.slo
	if slo == nil {
		slo = []any{m{"label": "reply_p95<800ms", "bounds": []any{m{"metric": "reply", "percentile": 95, "maxMs": 800}}},
			m{"label": "errors<5%", "errorRatio": 0.05}}
	}
	sp := m{"fromMilli": g.from * 1000, "toMilli": g.to * 1000, "precision": 0.1, "unit": "rooms"}
	if g.units != nil {
		sp["units"] = g.units
	}
	if g.startEveryMs > 0 {
		sp["roomStartEveryMs"] = g.startEveryMs
	}
	return featureJob(t, ops, []any{f}, m{
		"adaptiveHold":   m{"minSeconds": g.holdMin},
		"search":         sp,
		"stopConditions": m{"windowSeconds": 10, "conditions": slo},
	})
}

func roomTrail(s *summary.Search) string {
	var b strings.Builder
	for _, d := range s.Decisions {
		fmt.Fprintf(&b, "%s@%d(%gs):%s ", d.Stage, d.Level, d.StartS, d.Outcome)
	}
	return b.String()
}

func runGame(t *testing.T, raw []byte, target *simtarget.Target, ws *simtarget.WS) (outcome, *summary.Search) {
	t.Helper()
	if target == nil {
		target = simtarget.New(61)
	}
	out := runJob(t, raw, target, 4*3600, Options{StopGrace: time.Second, sample: calm, DialSession: ws.Dial, RequestTimeout: 300 * time.Second})
	s := searchOf(t, out)
	for _, d := range s.Decisions {
		if d.Judged != nil {
			t.Logf("%s: %+v hist %v", d.Stage, *d.Judged, d.Judged.ReplyHist != nil)
		}
	}
	if testing.Verbose() {
		t.Log(strings.Join(out.logs, "\n"))
	}
	return out, s
}

// Scenario: A server breaks at 7 games — эхо хода 100 ms до 6 партий (12 сессий) и 2 s с 7-й.
func TestRoomSearchServerBreaksAt7Games(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ws := &simtarget.WS{Push: time.Second, Delay: func(open int) time.Duration {
			if open > 12 {
				return 2 * time.Second
			}
			return 100 * time.Millisecond
		}}
		out, s := runGame(t, gameJob(t, gameOpts{from: 2, to: 16, holdMin: 60, holdMax: 180, gameMs: 3_600_000,
			units: m{"one": "game", "many": "games"}}), nil, ws)
		t.Log(roomTrail(s))
		if u := s.UnitNames; u == nil || u.One != "game" || u.Many != "games" {
			t.Fatalf("unit names %+v", u)
		}
		if s.Unit != "rooms" || s.LastPass == nil || s.FirstFail == nil || *s.LastPass != 6 || *s.FirstFail != 7 || s.End != "precision" {
			t.Fatalf("end %s %v…%v: %s", s.End, s.LastPass, s.FirstFail, roomTrail(s))
		}
		// Scenario: Going down cancels without failing — 8 → 6: 2 новейшие комнаты (4 сессии) отменены, не провал.
		if w := out.summary.Websocket; w == nil || w.Endings["cancelled"] < 4 || w.Messages == 0 || s.Decisions[3].Judged.RoomsFailed != 0 {
			t.Fatalf("websocket %+v, stage of 6 %+v", w, s.Decisions[3].Judged)
		}
		if p := s.Decisions[2].PauseS; p != 10 {
			t.Fatalf("pause after the failed stage %v", p)
		}
		want := []int64{2, 4, 8, 6, 7}
		for i, d := range s.Decisions {
			if i >= len(want) || d.Level != want[i] || d.RPS != 0 || d.Judged == nil {
				t.Fatalf("decisions: %s", roomTrail(s))
			}
		}
	})
}

// Scenario: A stage is judged only once it is full — 4 новых комнаты садятся 2 минуты (логин 120 s): hold.min идёт
// от рассадки всех 8, ступень 8 не проходит по ответам старых 4 раньше.
func TestRoomSearchStageJudgedOnlyOnceFull(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(62)
		logins := 0
		var late []time.Duration
		target.Latency = func(at time.Duration, _ int, _ *rand.Rand) time.Duration {
			logins++
			if logins > 8 {
				late = append(late, at)
				return 120 * time.Second
			}
			return 10 * time.Millisecond
		}
		ws := &simtarget.WS{Push: time.Second, ReplyDelay: 50 * time.Millisecond}
		_, s := runGame(t, gameJob(t, gameOpts{from: 4, to: 8, holdMin: 30, holdMax: 120, gameMs: 3_600_000, login: 200}), target, ws)
		t.Log(roomTrail(s))
		if len(s.Decisions) != 2 || s.End != "holds_to" {
			t.Fatalf("end %s: %s", s.End, roomTrail(s))
		}
		d := s.Decisions[1]
		if d.Outcome != "pass" || d.Judged.SeatedS == nil || *d.Judged.SeatedS < 120 {
			t.Fatalf("stage of 8 seated at %v: %s", d.Judged.SeatedS, roomTrail(s))
		}
		// Scenario: A step up does not storm the logins — 4 новых комнаты стартуют по одной в секунду.
		if len(late) < 8 || late[7]-late[0] < 3*time.Second {
			t.Fatalf("logins of the new rooms at %v", late)
		}
	})
}

// Scenario: Slow seating is not judged, refused seating is — сервер отвечает 503 на каждый логин: ступень падает на
// третьей подряд комнате, павшей до прогрева, а не через 3 минуты рассадки.
func TestRoomSearchRefusedSeatingFails(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(63)
		target.Status = func(time.Duration, *rand.Rand) int { return 503 }
		ws := &simtarget.WS{Push: time.Second, ReplyDelay: 50 * time.Millisecond}
		_, s := runGame(t, gameJob(t, gameOpts{from: 4, to: 8, holdMin: 30, holdMax: 120, gameMs: 3_600_000, login: 200}), target, ws)
		d := s.Decisions[0]
		if s.End != "below_from" || d.Outcome != "fail" || d.Judged.SeatedS != nil || s.Decisions[len(s.Decisions)-1].StartS != 0 {
			t.Fatalf("end %s: %s %+v", s.End, roomTrail(s), d.Judged)
		}
		if d.Judged.Requests < 3 || d.Judged.Failed != d.Judged.Requests {
			t.Fatalf("errors sample %+v", d.Judged)
		}
	})
}

// Scenario: Games that fall apart fail the stage — каждая партия разваливается через 60 s после рассадки (сервер
// закрывает сессии): правило комнат проваливает ступень без цели errors.
func TestRoomSearchGamesFallApart(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ws := &simtarget.WS{Push: time.Second, ReplyDelay: 50 * time.Millisecond, CloseAfter: 60 * time.Second}
		_, s := runGame(t, gameJob(t, gameOpts{from: 4, to: 8, holdMin: 90, holdMax: 120, gameMs: 3_600_000,
			slo: []any{m{"label": "reply_p95<800ms", "bounds": []any{m{"metric": "reply", "percentile": 95, "maxMs": 800}}}}}), nil, ws)
		d := s.Decisions[0]
		if d.Outcome != "fail" || d.Judged.RoomsFailed < 2 {
			t.Fatalf("%s %+v", roomTrail(s), d.Judged)
		}
	})
}

// Scenario: Unanswered moves fail the reply objective — сервер не отвечает на каждый второй ход, отвеченные — 50 ms.
func TestRoomSearchUnansweredMovesFail(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ws := &simtarget.WS{Push: time.Second, ReplyDelay: 50 * time.Millisecond, Drop: true}
		_, s := runGame(t, gameJob(t, gameOpts{from: 8, to: 8, holdMin: 60, holdMax: 120, gameMs: 3_600_000}), nil, ws)
		d := s.Decisions[0]
		if d.Outcome != "fail" || d.Judged.Unanswered == 0 {
			t.Fatalf("%s %+v", roomTrail(s), d.Judged)
		}
	})
}

// Живая проверка 16..48 на a real game: комнаты ступени стартуют с темпом сценария (раз в 10 s), а не раз в секунду, и
// лимит рассадки 3 минуты идёт от старта последней — 8 комнат садятся за 70 s + логин и ступень проходит.
func TestRoomSearchStartsAtScenarioPace(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(64)
		var logins []time.Duration
		target.Latency = func(at time.Duration, _ int, _ *rand.Rand) time.Duration {
			logins = append(logins, at)
			return 10 * time.Millisecond
		}
		ws := &simtarget.WS{Push: time.Second, ReplyDelay: 50 * time.Millisecond}
		_, s := runGame(t, gameJob(t, gameOpts{from: 8, to: 8, holdMin: 30, holdMax: 120, gameMs: 3_600_000, login: 200, startEveryMs: 10_000}), target, ws)
		if s.End != "holds_to" || s.Decisions[0].Outcome != "pass" {
			t.Fatalf("end %s: %s", s.End, roomTrail(s))
		}
		// Логины места одной комнаты идут вместе; первые логины комнат — раз в 10 s: восьмая комната стартует на 70-й секунде.
		if len(logins) < 8 || logins[len(logins)-1]-logins[0] < 60*time.Second {
			t.Fatalf("logins at %v", logins)
		}
	})
}
