package summary

import (
	"bytes"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/dispatch"
	"capacitylab.dev/engine/internal/session"
)

// realtimeSample — прогон с потоком SSE, сессиями WebSocket, кешем, фоном, setup и teardown; одна ступень 20 мин
// (четверти soak). Образец декодирует настоящая схема TS (test/engine-summary-realtime.test.ts).
func realtimeSample(t *testing.T) []byte {
	stages := []Stage{{ID: "soak", Duration: 20 * time.Minute, StartRPS: 1, TargetRPS: 1}}
	steps := []Step{{"ask", "POST", "/chat"}, {"ws", "GET", "/ws"}, {"page", "GET", "/"}}
	c := New(Config{Stages: stages, Steps: steps, Capabilities: []string{"steps.stream", "steps.websocket"}})
	for k := 0; k < 1200; k++ {
		at := time.Duration(k) * time.Second
		lat := time.Duration(800+k/2) * time.Millisecond
		c.Record(Request{Stage: 0, Step: 0, Workflow: "llm", At: at, Actual: lat, Intended: lat, Status: 200,
			Stream: &session.StreamResult{FirstEvent: lat / 8, HasFirst: true, Events: 40, Tokens: 40, End: session.Done}})
		end := session.Done
		if k%100 == 0 {
			end = session.ClosedEarly
		}
		c.Record(Request{Stage: 0, Step: 1, Workflow: "chat", At: at, Actual: 30 * time.Millisecond, Intended: 30 * time.Millisecond,
			Status: 101, Failed: end != session.Done, Reason: session.Failure(end),
			WS: &session.WSResult{Status: 101, Connect: 30 * time.Millisecond, Upgraded: true, Received: 12,
				Replies: []time.Duration{45 * time.Millisecond, 60 * time.Millisecond}, Session: 10 * time.Minute, End: end,
				Step: "ws", Moves: map[string]*session.Move{"vote": {Sent: 2, Unanswered: int64(k % 2), Replies: []time.Duration{60 * time.Millisecond}}}}})
		cache := ""
		if k%3 == 0 {
			cache = "cloudflare"
		}
		c.Record(Request{Stage: 0, Step: 2, Workflow: "llm", At: at, Actual: 20 * time.Millisecond, Intended: 20 * time.Millisecond,
			Status: 200, Cache: cache})
		c.RecordIteration(0)
		if k%10 == 0 {
			c.RecordBackground("poller", 15*time.Millisecond, k%50 == 0)
			c.RecordBackgroundIteration("poller")
		}
	}
	c.SetRoles(&RoleResult{OK: true}, &RoleResult{OK: true})
	stats := []dispatch.StageStats{{ID: "soak", Planned: 1200, Sent: 1200}}
	_, b, err := c.Build(stats, 20*time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	var pretty bytes.Buffer
	if err := json.Indent(&pretty, b, "", " "); err != nil {
		t.Fatal(err)
	}
	return append(pretty.Bytes(), '\n')
}

func TestRealtimeFixture(t *testing.T) {
	got := realtimeSample(t)
	const path = "testdata/summary2-realtime.json"
	if *update {
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("сводка разошлась с %s (%v): go test -run TestRealtimeFixture -update", path, err)
	}
	var s Summary
	if err := json.Unmarshal(got, &s); err != nil {
		t.Fatal(err)
	}
	// ws-named-moves, «Moves are measured by name»: ход vote в сводке прогона и ступени, рядом с общими reply.
	for i, w := range []*WebsocketSummary{s.Websocket, s.Stages[0].Websocket} {
		v := w.Moves["vote"]
		// Гистограмма хода — только у прогона: у ступеней 16 имён × 14 ступеней не влезли бы в сводку.
		if v == nil || v.Step != "ws" || v.Sent != 2400 || v.Replies != 1200 || v.Unanswered != 600 || v.ReplyMs.P95 < 59 || v.ReplyMs.P95 > 61 || (v.ReplyHist == nil) != (i == 1) {
			t.Fatalf("moves %+v", v)
		}
	}
	if s.Stream == nil || s.Stream.Requests != 1200 || s.Stream.Events != 48_000 || s.Stream.OutputTokens != 48_000 {
		t.Fatalf("stream %+v", s.Stream)
	}
	if w := s.Websocket; w == nil || w.Sessions != 1200 || w.Dropped != 12 || w.Messages != 14_400 || w.ReplyMs.Med < 44 {
		t.Fatalf("websocket %+v", w)
	}
	if s.Stages[0].Stream == nil || s.Stages[0].Websocket == nil {
		t.Fatal("stage blocks")
	}
	if len(s.CacheHits) != 1 || s.CacheHits[0].Operation != "page" || s.CacheHits[0].Hits != 400 || s.CacheHits[0].Requests != 1200 {
		t.Fatalf("cache %+v", s.CacheHits)
	}
	if len(s.Background) != 1 || s.Background[0].Iterations != 120 || s.Background[0].FailedRate != 0.2 ||
		*s.BackgroundIterations != 120 || s.Requests != 3600 {
		t.Fatalf("background %+v, requests %d", s.Background, s.Requests)
	}
	if len(s.SoakQuarters) != 4 || s.SoakQuarters[0].Requests != 900 || s.SoakQuarters[3].LatencyMs.P95 <= s.SoakQuarters[0].LatencyMs.P95 {
		t.Fatalf("quarters %+v", s.SoakQuarters)
	}
	if s.Setup == nil || !s.Setup.OK || s.Teardown == nil || !s.Teardown.OK {
		t.Fatal("roles")
	}
}

// Условие остановки по первому событию потока и по ответу WebSocket: окно с медленным первым событием или
// ответом останавливает прогон, время ответа самих запросов при этом в норме.
func TestSloFirstEventAndReply(t *testing.T) {
	stages := []Stage{{ID: "s1", Duration: 60 * time.Second, StartRPS: 10, TargetRPS: 10}}
	steps := []Step{{"ask", "POST", "/chat"}}
	for _, c := range []struct {
		cond StopCondition
		req  func(k int) Request
		want string
	}{
		{StopCondition{Label: "ttft", Bounds: []Bound{{Metric: MetricFirstEvent, Percentile: 95, MaxMs: 500}}}, func(k int) Request {
			return Request{Stream: &session.StreamResult{HasFirst: true, FirstEvent: time.Duration(400+k) * time.Millisecond}}
		}, "ttft: first event p95"},
		{StopCondition{Label: "reply", Bounds: []Bound{{Metric: MetricReply, Percentile: 50, MaxMs: 100}}}, func(k int) Request {
			return Request{WS: &session.WSResult{Replies: []time.Duration{time.Duration(50+2*k) * time.Millisecond}}}
		}, "reply: reply p50"},
		// Каждый десятый поток кончился без первого события, остальные быстры: неответы — нарушения, как в вердикте ступени.
		{StopCondition{Label: "ttft", Bounds: []Bound{{Metric: MetricFirstEvent, Percentile: 95, MaxMs: 500}}}, func(k int) Request {
			return Request{Stream: &session.StreamResult{HasFirst: k%10 != 0, FirstEvent: 100 * time.Millisecond}}
		}, "ttft: first event p95 exceeded (no first event 10 of 100)"},
	} {
		col := New(Config{Stages: stages, Steps: steps, RequestTimeout: time.Second,
			Stop: &StopConditions{WindowSeconds: 10, Conditions: []StopCondition{c.cond}}})
		for k := 0; k < 600; k++ {
			r := c.req(k)
			r.At, r.Actual, r.Status = time.Duration(k)*100*time.Millisecond, 10*time.Millisecond, 200
			col.Record(r)
			if k%10 == 9 {
				col.RecordSecond(k/10, SelfSample{}, 0)
			}
		}
		stop := col.SloStop()
		if stop == nil || !strings.HasPrefix(stop.Breached[0], c.want) {
			t.Fatalf("%s: stop %+v", c.cond.Label, stop)
		}
	}
}

// Комбинированный провал reply_pXX в slostop: 3% неотвеченных + 4% медленных = 7% > 5% нарушают p95<100ms,
// даже когда каждая причина по отдельности меньше 5%; а 3% неотвеченных + 2% медленных = 5% проходят.
func TestSloReplyCombinedUnansweredAndSlow(t *testing.T) {
	stages := []Stage{{ID: "s1", Duration: 30 * time.Second, StartRPS: 10, TargetRPS: 10}}
	steps := []Step{{"mcp", "GET", "/sse"}}
	cond := StopCondition{Label: "reply", Bounds: []Bound{{Metric: MetricReply, Percentile: 95, MaxMs: 100}}}

	run := func(unanswered, slow int) *SloStop {
		col := New(Config{Stages: stages, Steps: steps, RequestTimeout: time.Second,
			Stop: &StopConditions{WindowSeconds: 10, Conditions: []StopCondition{cond}}})
		fast := 100 - unanswered - slow
		for k := 0; k < 100; k++ {
			st := &session.StreamResult{End: session.Done}
			switch {
			case k < unanswered:
				st.ReplyUnanswered = 1
			case k < unanswered+slow:
				st.Replies = []time.Duration{200 * time.Millisecond}
			case k < unanswered+slow+fast:
				st.Replies = []time.Duration{20 * time.Millisecond}
			}
			col.Record(Request{At: time.Duration(k) * 50 * time.Millisecond, Actual: 50 * time.Millisecond, Status: 200, Stream: st})
		}
		for s := 0; s < 15; s++ {
			col.RecordSecond(s, SelfSample{}, 0)
		}
		return col.SloStop()
	}

	if stop := run(3, 4); stop == nil {
		t.Fatal("expected slo_stop for 3 unanswered + 4 slow out of 100 on p95<100ms")
	}
	if stop := run(3, 2); stop != nil {
		t.Fatalf("unexpected slo_stop for 3 unanswered + 2 slow out of 100 on p95<100ms: %+v", stop)
	}
}

// sse-steps-and-search: разложение stream по шагам (operations[] и stages[].steps[]), first_event_hist,
// явный no_first_event (включая 0) и сохранение FirstEvent / просроченных no_first_event в RecordAborted.
func TestStreamPerStepAndRecordAborted(t *testing.T) {
	stages := []Stage{{ID: "s1", Duration: 30 * time.Second, StartRPS: 2, TargetRPS: 2}}
	steps := []Step{{"suggest", "POST", "/suggest"}, {"chat", "POST", "/chat"}, {"health", "GET", "/health"}}
	slo := []StopCondition{
		{Label: "suggest", Bounds: []Bound{{Metric: MetricFirstEvent, Percentile: 95, MaxMs: 500}}, Operations: []string{"suggest"}},
		{Label: "chat", Bounds: []Bound{{Metric: MetricFirstEvent, Percentile: 95, MaxMs: 2000}}, Operations: []string{"chat"}},
	}
	col := New(Config{Stages: stages, Steps: steps, SLO: slo})
	// suggest: 2 обычных с первым событием (150ms) → no_first_event == 0 (не nil).
	for i := 0; i < 2; i++ {
		col.Record(Request{Stage: 0, Step: 0, Workflow: "w", At: time.Second, Actual: time.Second, Status: 200,
			Stream: &session.StreamResult{FirstEvent: 150 * time.Millisecond, HasFirst: true, Events: 5, Tokens: 10, End: session.Done}})
	}
	// chat: 1 завершённый с первым событием (1200ms), 1 завершённый без первого события (timeout),
	// 1 оборванный с уже пришедшим первым событием (800ms), 1 оборванный просроченный (waited=3s > 2s),
	// 1 оборванный не просроченный (waited=500ms <= 2s).
	col.Record(Request{Stage: 0, Step: 1, Workflow: "w", At: time.Second, Actual: 10 * time.Second, Status: 200,
		Stream: &session.StreamResult{FirstEvent: 1200 * time.Millisecond, HasFirst: true, Events: 20, Tokens: 30, End: session.Done}})
	col.Record(Request{Stage: 0, Step: 1, Workflow: "w", At: 2 * time.Second, Actual: 5 * time.Second, Status: 200, Failed: true, Reason: "timeout",
		Stream: &session.StreamResult{HasFirst: false, End: session.Timeout}})
	col.RecordAborted(0, 1, nil, &session.StreamResult{FirstEvent: 800 * time.Millisecond, HasFirst: true, End: session.Aborted}, 4*time.Second)
	col.RecordAborted(0, 1, nil, &session.StreamResult{HasFirst: false, End: session.Aborted}, 3*time.Second)
	col.RecordAborted(0, 1, nil, &session.StreamResult{HasFirst: false, End: session.Aborted}, 500*time.Millisecond)
	// health: обычный HTTP-шаг — без stream.
	col.Record(Request{Stage: 0, Step: 2, Workflow: "w", At: time.Second, Actual: 10 * time.Millisecond, Status: 200})

	s, _, err := col.Build([]dispatch.StageStats{{ID: "s1", Planned: 5, Sent: 5}}, 30*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	histTotal := func(h *Hist) uint64 {
		if h == nil {
			return 0
		}
		total := h.Zero
		for _, n := range h.Counts {
			total += n
		}
		return total
	}
	// Общий stream: 4 завершённых запроса, 4 в first_event_hist (2 suggest + 1 chat done + 1 chat aborted with first),
	// 2 в no_first_event (1 chat timeout + 1 chat aborted overdue).
	if s.Stream == nil || s.Stream.Requests != 4 || s.Stream.NoFirstEvent == nil || *s.Stream.NoFirstEvent != 2 ||
		histTotal(s.Stream.FirstEventHist) != 4 || s.Stream.Endings["aborted"] != 3 {
		t.Fatalf("summary.stream: %+v (hist=%d)", s.Stream, histTotal(s.Stream.FirstEventHist))
	}
	// operations[0] = suggest, operations[1] = chat, operations[2] = health (nil stream).
	sug := s.Operations[0].Stream
	chat := s.Operations[1].Stream
	if sug == nil || sug.Requests != 2 || sug.NoFirstEvent == nil || *sug.NoFirstEvent != 0 || histTotal(sug.FirstEventHist) != 2 {
		t.Fatalf("operations[suggest].stream: %+v", sug)
	}
	if chat == nil || chat.Requests != 2 || chat.NoFirstEvent == nil || *chat.NoFirstEvent != 2 ||
		histTotal(chat.FirstEventHist) != 2 || chat.Endings["aborted"] != 3 {
		t.Fatalf("operations[chat].stream: %+v", chat)
	}
	if s.Operations[2].Stream != nil {
		t.Fatalf("operations[health].stream should be nil, got %+v", s.Operations[2].Stream)
	}
	// stages[0].steps сохраняют то же разложение.
	if len(s.Stages[0].Steps) != 3 || s.Stages[0].Steps[0].Stream == nil || s.Stages[0].Steps[1].Stream == nil || s.Stages[0].Steps[2].Stream != nil {
		t.Fatalf("stage steps: %+v", s.Stages[0].Steps)
	}
	if stChat := s.Stages[0].Steps[1].Stream; *stChat.NoFirstEvent != 2 || histTotal(stChat.FirstEventHist) != 2 {
		t.Fatalf("stage chat stream: %+v", stChat)
	}
}

// Шаг с 0 завершённых запросов, но просроченными оборванными потоками не выпадает из stages[].steps[].
func TestStreamStepZeroRequestsKeptInStageSteps(t *testing.T) {
	stages := []Stage{{ID: "s1", Duration: 30 * time.Second, StartRPS: 2, TargetRPS: 2}}
	steps := []Step{{"chat", "POST", "/chat"}}
	col := New(Config{Stages: stages, Steps: steps, SLO: []StopCondition{
		{Label: "chat", Bounds: []Bound{{Metric: MetricFirstEvent, Percentile: 95, MaxMs: 2000}}, Operations: []string{"chat"}},
	}})
	col.RecordAborted(0, 0, nil, &session.StreamResult{HasFirst: false, End: session.Aborted}, 3*time.Second)
	s, _, err := col.Build([]dispatch.StageStats{{ID: "s1", Planned: 1, Sent: 1}}, 30*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if len(s.Stages[0].Steps) != 1 || s.Stages[0].Steps[0].Stream == nil || *s.Stages[0].Steps[0].Stream.NoFirstEvent != 1 ||
		s.Stages[0].Steps[0].Stream.FirstEventHist != nil {
		t.Fatalf("stage steps: %+v", s.Stages[0].Steps)
	}
}
