//go:build go1.25

package runner

import (
	"context"
	"io"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/simtarget"
	"capacitylab.dev/engine/internal/summary"
	"capacitylab.dev/engine/internal/verdict"
)

// Полка не закрывается pass, пока SLO ещё не проверено по открытым потокам и ответам WebSocket (#688, #689).

// Порог first_event (30 s) длиннее минимума полки (20 s): к минимуму зависшие потоки ещё не просрочены.
func TestAdaptiveHoldWaitsForSlowFirstEventBound(t *testing.T) {
	for _, tc := range []struct {
		name string
		hang int64 // зависает каждый hang-й поток; 0 — ни один
		end  string
	}{{"healthy", 0, holdPass}, {"every fifth hangs", 5, holdFail}} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var seq atomic.Int64
				target := sseSimTarget{handle: func(ctx context.Context, _ *http.Request, w io.Writer) {
					if tc.hang > 0 && seq.Add(1)%tc.hang == 0 {
						sleepCtx(ctx, 300*time.Second)
						return
					}
					if !sleepCtx(ctx, 300*time.Millisecond) {
						return
					}
					_, _ = io.WriteString(w, sseTokenChunk+sseDoneChunk)
				}}
				conds := []summary.StopCondition{{Label: "SLO", Bounds: []summary.Bound{{Metric: summary.MetricFirstEvent, Percentile: 95, MaxMs: 30_000}}}}
				raw := sseHoldJob(t, 12, 20, 120, &summary.StopConditions{WindowSeconds: 3600, Conditions: conds},
					[]any{op("chat", "POST", "/chat", []any{200}, m{"prompt": "hi"})},
					[]any{step("ask", "chat", m{"stream": "sse"})})
				out := runJob(t, raw, target, 600, Options{sample: calm, StopGrace: time.Second})
				st := out.summary.Stages[0]
				if holdOf(t, st) != tc.end {
					t.Fatalf("closed %s at %.1f s, want %s", holdOf(t, st), st.DurationS, tc.end)
				}
				// Не раньше перехода (5 s) и порога (30 s), но и не до hold.max.
				if st.DurationS < 35 || st.DurationS > 60 {
					t.Fatalf("closed at %.1f s", st.DurationS)
				}
			})
		})
	}
}

// Ответы учитываются по ходу сессии: полка не ждёт конца сессий и не закрывается pass, пока часть ходов без ответа.
func TestAdaptiveHoldJudgesRepliesOfOpenSessions(t *testing.T) {
	hold := m{"holdMs": 60_000} // сессия длиннее полки
	for _, tc := range []struct {
		name  string
		msgs  []any
		delay time.Duration
		hang  int64 // каждая hang-я сессия отвечает через 50 s; 0 — ни одна
		bound float64
		end   string
		after float64
	}{
		{"fast", []any{m{"reply": m{"contains": "hello"}, "timeoutMs": 60_000}, hold}, 20 * time.Millisecond, 0, 500, holdPass, 20},
		{"slow", []any{m{"reply": m{"contains": "hello"}, "timeoutMs": 60_000}, hold}, 900 * time.Millisecond, 0, 500, holdFail, 5},
		{"every fifth waits past the bound", []any{m{"reply": m{"contains": "hello"}, "timeoutMs": 60_000}}, 20 * time.Millisecond, 5, 500, holdFail, 5},
		{"every fifth waits, the bound is not reached yet", []any{m{"reply": m{"contains": "hello"}, "timeoutMs": 60_000}}, 20 * time.Millisecond, 5, 30_000, holdFail, 35},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				conds := []summary.StopCondition{{Label: "SLO", Bounds: []summary.Bound{{Metric: summary.MetricReply, Percentile: 95, MaxMs: tc.bound}}}}
				raw := featureJob(t, []any{op("ws", "GET", "/ws", []any{101}, []any{"hello", nil})},
					[]any{flow("chat", "load", 20, 120, nil, wsStep(tc.msgs, nil))},
					m{"adaptiveHold": m{"minSeconds": 20}, "stopConditions": &summary.StopConditions{WindowSeconds: 3600, Conditions: conds}})
				quick, late := &simtarget.WS{ReplyDelay: tc.delay}, &simtarget.WS{ReplyDelay: 50 * time.Second}
				var seq atomic.Int64
				dial := func(ctx context.Context, network, addr string) (net.Conn, error) {
					if tc.hang > 0 && seq.Add(1)%tc.hang == 0 {
						return late.Dial(ctx, network, addr)
					}
					return quick.Dial(ctx, network, addr)
				}
				out := runJob(t, raw, simtarget.New(41), 600, Options{sample: calm, StopGrace: time.Second, DialSession: dial})
				st := out.summary.Stages[0]
				if holdOf(t, st) != tc.end || st.DurationS < tc.after || st.DurationS > tc.after+25 {
					t.Fatalf("closed %s at %.1f s, code %d, logs %v", holdOf(t, st), st.DurationS, out.code, out.logs)
				}
				// Сессии оборвала остановка прогона, но их ответы и просроченные ходы в сводке остались: по ней исход тот же.
				want := map[string]verdict.Outcome{holdPass: verdict.Pass, holdFail: verdict.Fail}[tc.end]
				for _, operations := range [][]string{nil, {"ws"}} {
					saved := conds[0]
					saved.Operations = operations
					if v := verdict.Stage(st, verdict.Options{Conditions: []summary.StopCondition{saved}}); v.Outcome != want {
						t.Fatalf("operations %v: saved verdict %+v", operations, v)
					}
				}
			})
		})
	}
}

// Ход, который оборвался между двумя порогами, широкий порог не нарушил.
func TestTwoReplyBoundsKeepTheWideOneHonest(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		conds := []summary.StopCondition{{Label: "narrow", Bounds: []summary.Bound{{Metric: summary.MetricReply, Percentile: 95, MaxMs: 500}}}, {Label: "wide", Bounds: []summary.Bound{{Metric: summary.MetricReply, Percentile: 95, MaxMs: 5000}}}}
		msgs := []any{m{"reply": m{"contains": "hello"}, "timeoutMs": 60_000}, m{"holdMs": 60_000}}
		raw := featureJob(t, []any{op("ws", "GET", "/ws", []any{101}, []any{"hello", nil})},
			[]any{flow("chat", "load", 20, 60, nil, wsStep(msgs, nil))},
			m{"adaptiveHold": m{"minSeconds": 20}, "stopConditions": &summary.StopConditions{WindowSeconds: 3600, Conditions: conds}})
		ws := &simtarget.WS{ReplyDelay: 3 * time.Second}
		out := runJob(t, raw, simtarget.New(41), 600, Options{sample: calm, StopGrace: time.Second, DialSession: ws.Dial})
		v := verdict.Stage(out.summary.Stages[0], verdict.Options{Conditions: conds})
		if len(v.Conditions) != 2 || v.Conditions[0].Outcome != verdict.Fail || v.Conditions[1].Good != v.Conditions[1].N {
			t.Fatalf("saved verdict %+v", v)
		}
	})
}

// Выше предела цель принимает сессии, но молчит, или отвечает на рукопожатие 503: ступень провалена, и поиск делит дальше, а не
// кончается «мало данных».
func TestSearchBisectsWhenWebsocketStopsAnswering(t *testing.T) {
	for _, mode := range []string{"silent", "refused"} {
		t.Run(mode, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				conds := []summary.StopCondition{{Label: "SLO", Bounds: []summary.Bound{{Metric: summary.MetricReply, Percentile: 95, MaxMs: 500}}}}
				raw := featureJob(t, []any{op("ws", "GET", "/ws", []any{101}, []any{"hello"})},
					[]any{flow("chat", "load", 10, 60, nil, wsStep([]any{m{"reply": m{"contains": "hello"}, "timeoutMs": 5000}}, nil))},
					m{"adaptiveHold": m{"minSeconds": 20}, "search": &plan.Search{FromMilli: 10_000, ToMilli: 80_000, Precision: 0.1},
						"stopConditions": &summary.StopConditions{WindowSeconds: 3600, Conditions: conds}})
				quick, silent := &simtarget.WS{ReplyDelay: 20 * time.Millisecond}, &simtarget.WS{StopReading: true}
				refusing := &simtarget.WS{Refuse: 503}
				var mu sync.Mutex
				var last time.Time
				dial := func(ctx context.Context, network, addr string) (net.Conn, error) {
					mu.Lock()
					gap := time.Since(last)
					last = time.Now()
					mu.Unlock()
					if gap > 38*time.Millisecond { // реже ~26 сессий в секунду
						return quick.Dial(ctx, network, addr)
					}
					if mode == "refused" {
						return refusing.Dial(ctx, network, addr)
					}
					return silent.Dial(ctx, network, addr)
				}
				out := runJob(t, raw, simtarget.New(41), 900, Options{sample: calm, StopGrace: time.Second, DialSession: dial})
				sr := out.summary.Search
				if sr == nil || sr.End != "precision" || sr.LastPass == nil || *sr.LastPass < 20 || sr.FirstFail == nil || *sr.FirstFail > 40 {
					t.Fatalf("search %+v, logs %v", sr, out.logs)
				}
			})
		})
	}
}

// reply_pXX сессий WebSocket судится по ходу полки и по итоговой сводке, целиком и по шагу.
func TestAdaptiveHoldJudgesWebsocketReplies(t *testing.T) {
	for _, tc := range []struct {
		name  string
		delay time.Duration
		ops   []string
		end   string
		want  verdict.Outcome
	}{
		{"fast", 20 * time.Millisecond, nil, holdPass, verdict.Pass},
		{"slow", 900 * time.Millisecond, nil, holdFail, verdict.Fail},
		{"fast step", 20 * time.Millisecond, []string{"ws"}, holdPass, verdict.Pass},
		{"slow step", 900 * time.Millisecond, []string{"ws"}, holdFail, verdict.Fail},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				conds := []summary.StopCondition{{Label: "SLO", Bounds: []summary.Bound{{Metric: summary.MetricReply, Percentile: 95, MaxMs: 500}}, Operations: tc.ops}}
				raw := featureJob(t, []any{op("ws", "GET", "/ws", []any{101}, []any{"hello"})},
					[]any{flow("chat", "load", 20, 60, nil, wsStep([]any{m{"reply": m{"contains": "hello"}, "timeoutMs": 5000}}, nil))},
					m{"adaptiveHold": m{"minSeconds": 20}, "stopConditions": &summary.StopConditions{WindowSeconds: 3600, Conditions: conds}})
				out := runJob(t, raw, simtarget.New(41), 300, Options{sample: calm, StopGrace: time.Second,
					DialSession: (&simtarget.WS{ReplyDelay: tc.delay}).Dial})
				if out.code != job.ExitOK {
					t.Fatalf("code %d, reason %q, logs %v", out.code, out.reason(), out.logs)
				}
				st := out.summary.Stages[0]
				if holdOf(t, st) != tc.end {
					t.Fatalf("closed %s at %.1f s, want %s", holdOf(t, st), st.DurationS, tc.end)
				}
				v := verdict.Stage(st, verdict.Options{Conditions: conds})
				if v.Outcome != tc.want || len(v.Conditions) != 1 {
					t.Fatalf("saved stage verdict %+v", v)
				}
			})
		})
	}
}
