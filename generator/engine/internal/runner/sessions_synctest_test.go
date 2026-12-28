//go:build go1.25

package runner

import (
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/simtarget"
)

// Бюджет сессий и срок MAX_SECONDS (живой прогон 0d0704fa): сессии WebSocket идут по пределу
// плана; остановка посреди удержания закрывает сессии и
// записывает их исходом aborted.

// sessionJob — 200 сессий/с 100 s, каждая держится 300 s: к концу расписания открыто 20 000 сессий. inFlight —
// предел плана (maxInFlight).
func sessionJob(t *testing.T, inFlight int) []byte {
	t.Helper()
	ops := []any{op("ws", "GET", "/ws", []any{101}, []any{"hello", nil})}
	f := flow("chat", "load", 200, 100, nil, wsStep([]any{
		m{"reply": m{"contains": "hello"}, "timeoutMs": 5000}, m{"holdMs": 300_000}}, nil))
	f["maxInFlight"] = inFlight
	return featureJob(t, ops, []any{f}, nil)
}

// 20 000 сессий по 300 s одновременно: предел плана пускает все, срок MAX_SECONDS (расписание +
// удержание + минута, как считает Worker) покрывает удержание, исходы сессий — в сводке и ступени.
func TestTwentyThousandSessionsHeld(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ws := &simtarget.WS{ReplyDelay: 20 * time.Millisecond}
		out := runFeature(t, sessionJob(t, 25_000), simtarget.New(43), ws, 100+300+60)
		if out.code != job.ExitOK || out.exitCode() != "0" {
			t.Fatalf("code %d, exit %q, reason %q", out.code, out.exitCode(), out.reason())
		}
		s := out.summary
		w := s.Websocket
		if s.UnsentSlot != 0 || w == nil || w.Sessions != 20_000 || w.Endings["done"] != 20_000 || len(w.Endings) != 1 {
			t.Fatalf("unsent_slot %d, websocket %+v", s.UnsentSlot, w)
		}
		if w.SessionMs.Med < 300_000 || s.FailedRate != 0 {
			t.Fatalf("session %+v, failed %v", w.SessionMs, s.FailedRate)
		}
		if _, peak, open, _, _ := ws.Stats(); peak < 19_900 || open != 0 {
			t.Fatalf("peak %d, open %d", peak, open)
		}
		if st := s.Stages[0].Websocket; st == nil || st.Endings["done"] != 20_000 {
			t.Fatalf("stage websocket %+v", st)
		}
	})
}

// Предел плана 2 500 (явный --max-vus) держится и для сессий: остальные тики — unsent_slot.
func TestSessionsCappedByPlan(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ws := &simtarget.WS{ReplyDelay: 20 * time.Millisecond}
		out := runFeature(t, sessionJob(t, 2500), simtarget.New(44), ws, 100+300+60)
		s := out.summary
		if w := s.Websocket; w == nil || w.Sessions != 2500 || s.UnsentSlot != 17_500 {
			t.Fatalf("unsent_slot %d, websocket %+v", s.UnsentSlot, s.Websocket)
		}
	})
}

// Срок MAX_SECONDS посреди удержания: открытые сессии WebSocket и потоки SSE закрываются и идут в сводку исходом
// aborted, а не пропадают; запросами и ошибками они не становятся.
func TestAbortMidHoldRecordsAborted(t *testing.T) {
	t.Run("websocket", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			ws := &simtarget.WS{ReplyDelay: 20 * time.Millisecond}
			ops := []any{op("ws", "GET", "/ws", []any{101}, []any{"hello", nil})}
			raw := featureJob(t, ops, []any{flow("chat", "load", 50, 10, nil, wsStep([]any{
				m{"reply": m{"contains": "hello"}, "timeoutMs": 5000}, m{"holdMs": 300_000}}, nil))}, nil)
			out := runFeature(t, raw, simtarget.New(45), ws, 60)
			if out.results != 1 || out.exitCode() != "1" || out.reason() != "max_seconds reached" {
				t.Fatalf("results %d, exit %q %q", out.results, out.exitCode(), out.reason())
			}
			s := out.summary
			w := s.Websocket
			if w == nil || w.Sessions != 0 || w.Endings["aborted"] != 500 || s.Requests != 0 {
				t.Fatalf("websocket %+v, requests %d", w, s.Requests)
			}
			if st := s.Stages[0].Websocket; st == nil || st.Endings["aborted"] != 500 {
				t.Fatalf("stage websocket %+v", st)
			}
			// Цель замечает закрытое соединение своей горутиной: дождаться её, прежде чем считать открытые (#679).
			synctest.Wait()
			if _, _, open, _, _ := ws.Stats(); open != 0 {
				t.Fatalf("open %d", open)
			}
		})
	})
	t.Run("stream", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			ops := []any{op("chat", "POST", "/chat", []any{200}, m{"prompt": "hi"})}
			raw := featureJob(t, ops, []any{sseFlow(0, 0)}, nil)
			sse := &simtarget.SSE{Every: time.Second, Events: 1000}
			out := runFeature(t, raw, realtimeTarget{http: simtarget.New(46), sse: sse}, nil, 60)
			st := out.summary.Stream
			if out.reason() != "max_seconds reached" || st == nil || st.Requests != 0 || st.Endings["aborted"] != 100 {
				t.Fatalf("reason %q, stream %+v", out.reason(), st)
			}
		})
	})
}
