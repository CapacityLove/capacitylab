package session

import (
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
)

// Виды событий потока SSE и их разбор.
func TestClassifyEvent(t *testing.T) {
	cases := []struct {
		name, data, kind string
		tokens           int64
	}{
		{"", `{"choices":[{"delta":{"role":"assistant"}}]}`, "meta", -1},
		{"", `{"choices":[{"delta":{"content":"Hi"}}]}`, "text", -1},
		{"", `{"choices":[],"usage":{"completion_tokens":42}}`, "meta", 42},
		{"", `[DONE]`, "done", -1},
		{"", ``, "meta", -1},
		{"error", `{}`, "error", -1},
		{"ping", `{"x":1}`, "meta", -1},
		{"", `{"error":{"message":"overloaded"}}`, "error", -1},
		{"", `{"type":"content_block_delta","delta":{"text":"a"}}`, "text", -1},
		{"", `{"type":"message_start","message":{"usage":{"output_tokens":1}}}`, "meta", 1},
		{"", `{"type":"response.output_text.delta","delta":"a"}`, "text", -1},
		{"", `{"type":"response.failed"}`, "error", -1},
		{"", `{"type":"my-own"}`, "text", -1},
		{"", `{"type":7}`, "text", -1},
		{"", `{"candidates":[{"content":{"parts":[{"text":"x"}]}}]}`, "text", -1},
		{"", `plain text`, "text", -1},
		{"", `"quoted"`, "text", -1},
	}
	for _, c := range cases {
		event := c.name
		if event == "" {
			event = "message"
		}
		doc, _ := jsonv.Parse([]byte(c.data))
		obj, _ := doc.(*jsonv.Object)
		ev := parseStreamEvent("sse", event, c.data, obj)
		kind, tokens := ev.kind, ev.output
		if kind != c.kind || tokens != c.tokens {
			t.Errorf("parseStreamEvent(%q, %q) = %s, %d; want %s, %d", c.name, c.data, kind, tokens, c.kind, c.tokens)
		}
	}
}

type errReader struct{ err error }

func (e errReader) Read([]byte) (int, error) { return 0, e.err }

// ReadWithOptions: события по пустой строке, комментарии и чужие поля пропускаются, конец потока — done, ошибка чтения —
// broken, срок клиента — timeout или held (у ленты), событие ошибки — error.
func TestRead(t *testing.T) {
	never := func(error) bool { return false }
	body := ": hi\nretry: 10\nevent: ping\ndata: {}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"a\"}}],\n" +
		"data: \"usage\":{\"completion_tokens\":3}}\n\nnonsense\n\ndata: x\r\n\r\n"
	if res := ReadWithOptions(io.NopCloser(strings.NewReader(body)), time.Now(), false, never, StreamOptions{}); res.End != Done || res.Events != 2 ||
		res.Tokens != 3 || !res.HasFirst {
		t.Fatalf("done: %+v", res)
	}
	broken := io.NopCloser(io.MultiReader(strings.NewReader("data: x\n\n"), errReader{errors.New("reset")}))
	if res := ReadWithOptions(broken, time.Now(), false, never, StreamOptions{}); res.End != Broken || res.Events != 1 {
		t.Fatalf("broken: %+v", res)
	}
	cut := func() io.ReadCloser { return io.NopCloser(errReader{errors.New("context deadline exceeded")}) }
	if res := ReadWithOptions(cut(), time.Now(), true, func(error) bool { return true }, StreamOptions{}); res.End != Held {
		t.Fatalf("held: %+v", res)
	}
	if res := ReadWithOptions(cut(), time.Now(), false, func(error) bool { return true }, StreamOptions{}); res.End != Timeout {
		t.Fatalf("timeout: %+v", res)
	}
	errEvent := "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\nevent: error\ndata: boom\n\ndata: z\n\n"
	if res := ReadWithOptions(io.NopCloser(strings.NewReader(errEvent)), time.Now(), false, never, StreamOptions{}); res.End != Error || res.Events != 1 {
		t.Fatalf("error: %+v", res)
	}
	// onFirst вызывается ровно один раз на первом событии с текстом, пропуская meta.
	calls := 0
	var gotFirst time.Duration
	metaThenText := "event: ping\ndata: {}\n\ndata: {\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\n\n" +
		"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"!\"}}]}\n\n"
	res := ReadWithOptions(io.NopCloser(strings.NewReader(metaThenText)), time.Now().Add(-50*time.Millisecond), false, never, StreamOptions{OnFirst: func(d time.Duration) {
		calls++
		gotFirst = d
	}})
	if calls != 1 || !res.HasFirst || gotFirst != res.FirstEvent || gotFirst < 50*time.Millisecond {
		t.Fatalf("onFirst: calls=%d got=%v res=%+v", calls, gotFirst, res)
	}
	// Поток без текстовых событий onFirst не вызывает.
	calls = 0
	onlyMeta := "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\n\ndata: [DONE]\n\n"
	if res := ReadWithOptions(io.NopCloser(strings.NewReader(onlyMeta)), time.Now(), false, never, StreamOptions{OnFirst: func(time.Duration) { calls++ }}); calls != 0 || res.HasFirst {
		t.Fatalf("onlyMeta: calls=%d res=%+v", calls, res)
	}
}

func TestMatchAndSpec(t *testing.T) {
	var raw jsonv.Raw
	spec := `{"subprotocol":"graphql-ws","heartbeat":{"everyMs":1000,"send":"hb"},
		"answers":[{"when":{"pointer":"/type","equals":"ping"},"send":"{\"type\":\"pong\"}"}],
		"messages":[{"reply":{"contains":"ack"},"timeoutMs":500},{"holdMs":2000},{"expect":{"exactly":"bye"},"timeoutMs":100},{"timeoutMs":10}]}`
	if err := raw.UnmarshalJSON([]byte(spec)); err != nil {
		t.Fatal(err)
	}
	s, err := ParseSpec(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(s.Subprotocol) != 1 || s.Subprotocol[0] != "graphql-ws" || s.HeartbeatEvery != time.Second || len(s.Answers) != 1 || len(s.Messages) != 4 ||
		s.Messages[0].Reply == nil || s.Messages[1].Hold != 2*time.Second || s.Messages[2].Expect == nil ||
		s.Messages[3].Reply != nil || s.Messages[3].Timeout != 10*time.Millisecond {
		t.Fatalf("%+v", s)
	}
	st := &state{vars: map[string]any{}}
	text := func(s string) *Frame { return &Frame{Text: s} }
	ping := s.Answers[0].When
	if !st.matches(ping, text("{\"type\":\"pong\"}\x1e{\"type\":\"ping\"}\x1e")) || st.matches(ping, text(`{"type":"pong"}`)) {
		t.Fatal("pointer match")
	}
	bye := s.Messages[2].Expect
	if !st.matches(bye, text("hello\nbye")) || st.matches(bye, text("goodbye")) {
		t.Fatal("exactly match")
	}
	if got := sends([]byte(`["a",{"b":1},null]`)); len(got) != 3 || got[0] != "a" || jsonv.MustStringify(got[1]) != `{"b":1}` || got[2] != nil {
		t.Fatalf("sends %q", got)
	}
	if spec, err := ParseSpec(jsonv.Raw{}); spec != nil || err != nil {
		t.Fatal("no websocket")
	}
	if Failure(ClosedEarly) != "closed_early" || Failure(Broken) != "stream_error" || Failure(Held) != "" || Failure(Refused) != "" {
		t.Fatal("failure reasons")
	}
}

// Условия in и equals читают все записи многозаписного кадра одинаково.
func TestPointerConditionsMultiRecord(t *testing.T) {
	st := &state{vars: map[string]any{}}
	f := &Frame{Text: "{\"type\":6}\x1e{\"type\":1}\x1e"}
	in := Condition{Pointer: "/type", HasPointer: true, In: []any{float64(1)}, HasIn: true}
	equals := Condition{Pointer: "/type", HasPointer: true, Equals: float64(1)}
	absent := Condition{Pointer: "/type", HasPointer: true, Equals: float64(2)}
	if !st.holds(&in, f) || !st.holds(&equals, f) || st.holds(&absent, f) {
		t.Fatalf("multi-record: in=%v equals=%v absent=%v", st.holds(&in, f), st.holds(&equals, f), st.holds(&absent, f))
	}
}

// Строка или данные события больше предела рвут поток (broken), а не память генератора.
func TestReadCaps(t *testing.T) {
	never := func(error) bool { return false }
	long := "data: " + strings.Repeat("x", MaxLineBytes) + "\n\n"
	if res := ReadWithOptions(io.NopCloser(strings.NewReader(long)), time.Now(), false, never, StreamOptions{}); res.End != Broken {
		t.Fatalf("long line: %+v", res)
	}
	part := "data: " + strings.Repeat("y", MaxLineBytes/4) + "\n"
	many := strings.Repeat(part, 5) + "\n"
	if res := ReadWithOptions(io.NopCloser(strings.NewReader(many)), time.Now(), false, never, StreamOptions{}); res.End != Broken {
		t.Fatalf("big event: %+v", res)
	}
	ok := strings.Repeat(part, 3) + "\n"
	if res := ReadWithOptions(io.NopCloser(strings.NewReader(ok)), time.Now(), false, never, StreamOptions{}); res.End != Done || res.Events != 1 {
		t.Fatalf("event under the cap: %+v", res)
	}
}
