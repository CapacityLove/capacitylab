package session

import (
	"io"
	"strings"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
)

func mustStreamSpec(t *testing.T, format, raw string) *StreamSpec {
	t.Helper()
	var r jsonv.Raw
	if raw != "" {
		if err := r.UnmarshalJSON([]byte(raw)); err != nil {
			t.Fatalf("unmarshal streamConfig: %v", err)
		}
	}
	spec, err := ParseStreamSpec(format, r)
	if err != nil {
		t.Fatalf("ParseStreamSpec: %v", err)
	}
	return spec
}

func TestNDJSONOllamaAndErrors(t *testing.T) {
	never := func(error) bool { return false }
	spec := mustStreamSpec(t, "ndjson", "")

	// Ollama native /api/chat: thinking + content + empty done:true with eval_count, no trailing \n.
	ollama := "\n  \n" +
		`{"message":{"thinking":"let me think","content":""},"done":false}` + "\n" +
		`{"message":{"content":"Hello"},"done":false}` + "\n" +
		`{"message":{"content":""},"done":true,"eval_count":42}`
	res := ReadWithOptions(io.NopCloser(strings.NewReader(ollama)), time.Now().Add(-10*time.Millisecond), false, never, StreamOptions{Spec: spec})
	if res.End != Done || !res.HasFirst || res.Events != 2 || res.Tokens != 42 {
		t.Fatalf("ollama ndjson: got %+v", res)
	}

	// Ollama tool_calls and /api/generate response count as output events.
	ollamaTools := `{"message":{"tool_calls":[{"function":{"name":"search"}}]},"done":false}` + "\n" +
		`{"response":"ok","done":false}` + "\n" +
		`{"response":"","done":true,"eval_count":7}` + "\n"
	res = ReadWithOptions(io.NopCloser(strings.NewReader(ollamaTools)), time.Now(), false, never, StreamOptions{Spec: spec})
	if res.End != Done || res.Events != 2 || res.Tokens != 7 {
		t.Fatalf("ollama tools/generate: got %+v", res)
	}

	// Arbitrary JSON object with type "start" is NOT ignored as SSE knownMetaTypes.
	generic := `{"type":"start","id":1}` + "\n" + `{"type":"file","name":"a.txt"}` + "\n"
	res = ReadWithOptions(io.NopCloser(strings.NewReader(generic)), time.Now(), false, never, StreamOptions{Spec: spec})
	if res.End != Done || res.Events != 2 || !res.HasFirst {
		t.Fatalf("generic ndjson: got %+v", res)
	}

	// HTML error page on 200 OK fails immediately as Broken (stream_error).
	html := "<html>502 Bad Gateway</html>\n"
	res = ReadWithOptions(io.NopCloser(strings.NewReader(html)), time.Now(), false, never, StreamOptions{Spec: spec})
	if res.End != Broken || res.Events != 0 {
		t.Fatalf("html on ndjson: got %+v", res)
	}

	// Non-object JSON (array or scalar) fails immediately as Broken.
	for _, bad := range []string{"[1,2,3]\n", "\"hello\"\n", "123\n"} {
		res = ReadWithOptions(io.NopCloser(strings.NewReader(bad)), time.Now(), false, never, StreamOptions{Spec: spec})
		if res.End != Broken {
			t.Fatalf("non-object %q: got %+v", bad, res)
		}
	}

	// Line exceeding 1 MiB fails as Broken.
	huge := `{"k":"` + strings.Repeat("a", MaxLineBytes+10) + `"}` + "\n"
	res = ReadWithOptions(io.NopCloser(strings.NewReader(huge)), time.Now(), false, never, StreamOptions{Spec: spec})
	if res.End != Broken {
		t.Fatalf("huge ndjson line: got %+v", res)
	}
}

func TestStreamCaptureTallyExpectAndErrorOrder(t *testing.T) {
	never := func(error) bool { return false }

	// Order: classify -> capture (chained) -> tally -> expect -> error.
	// Also tests Frame.HasDoc preserving contains/exactly alongside pointer, and default SSE event "message".
	cfg := `{
		"capture": [
			{"when": {"event": "meta"}, "on": "first", "set": {"cid": "/conversation_id"}},
			{"when": {"event": "meta"}, "set": {"last_id": "/seq"}},
			{"when": {"all": [{"event": "meta"}, {"session": "cid", "equals": "c-1"}]}, "set": {"chained": "$data"}},
			{"when": {"event": "endpoint"}, "set": {"ep": "$data"}}
		],
		"tally": {
			"quota_errors": {"all": [{"contains": "quota"}, {"pointer": "/code", "equals": "quota"}]},
			"default_msgs": {"event": "message"}
		},
		"expect": [
			{"all": [{"event": "meta"}, {"pointer": "/conversation_id", "equals": "$inputs.want_cid"}]}
		],
		"error": [
			{"event": "failed"},
			{"pointer": "/status", "equals": "error"}
		]
	}`
	spec := mustStreamSpec(t, "sse", cfg)
	body := "event: meta\ndata: {\"conversation_id\":\"c-1\",\"seq\":1}\n\n" +
		"event: meta\ndata: {\"conversation_id\":\"c-2\",\"seq\":2}\n\n" +
		"event: endpoint\ndata: /messages?session_id=xyz\n\n" +
		"data: {\"status\":\"error\",\"code\":\"quota\"}\n\n" +
		"data: {\"ignored\":true}\n\n"

	env := Env{Values: map[string]any{"$inputs.want_cid": "c-1"}}
	res := ReadWithOptions(io.NopCloser(strings.NewReader(body)), time.Now(), false, never, StreamOptions{Spec: spec, Env: env})
	if res.End != Error {
		t.Fatalf("want Error, got %+v", res)
	}
	// Tally ran BEFORE error aborted the stream.
	if res.Tally["quota_errors"] != 1 || res.Tally["default_msgs"] != 1 {
		t.Fatalf("tally: got %+v", res.Tally)
	}
	if res.Captured["cid"] != "c-1" { // on: first kept c-1
		t.Fatalf("cid on:first = %v", res.Captured["cid"])
	}
	if res.Captured["last_id"] != float64(2) { // default on: last overwrote with 2
		t.Fatalf("last_id on:last = %v", res.Captured["last_id"])
	}
	if res.Captured["ep"] != "/messages?session_id=xyz" {
		t.Fatalf("ep $data = %v", res.Captured["ep"])
	}
	if _, ok := res.Captured["chained"]; !ok {
		t.Fatalf("chained capture did not see cid on same event: %+v", res.Captured)
	}

	// Capture > 4096 serialized JSON bytes is ignored without overwriting prior value.
	bigCfg := `{"capture":[{"set":{"v":"/v"}}]}`
	bigSpec := mustStreamSpec(t, "sse", bigCfg)
	bigBody := "data: {\"v\":\"small\"}\n\ndata: {\"v\":\"" + strings.Repeat("x", MaxVariableBytes+10) + "\"}\n\n"
	res = ReadWithOptions(io.NopCloser(strings.NewReader(bigBody)), time.Now(), false, never, StreamOptions{Spec: bigSpec})
	if res.End != Done || res.Captured["v"] != "small" {
		t.Fatalf("oversized capture overwrote value: %+v", res)
	}

	// Unmet expect sets ExpectFailed; met expect with events == 0 succeeds.
	expCfg := `{"expect":[{"all":[{"event":"done"},{"pointer":"/status","equals":"ok"}]}]}`
	expSpec := mustStreamSpec(t, "sse", expCfg)
	res = ReadWithOptions(io.NopCloser(strings.NewReader("data: {\"x\":1}\n\n")), time.Now(), false, never, StreamOptions{Spec: expSpec})
	if res.End != Done || !res.ExpectFailed {
		t.Fatalf("unmet expect: got %+v", res)
	}
	onlyMeta := "event: done\ndata: {\"type\":\"finish\",\"status\":\"ok\"}\n\n"
	res = ReadWithOptions(io.NopCloser(strings.NewReader(onlyMeta)), time.Now(), false, never, StreamOptions{Spec: expSpec})
	if res.End != Done || res.ExpectFailed || res.Events != 0 {
		t.Fatalf("met expect with 0 text events: got %+v", res)
	}
}

func TestParseStreamSpecRejectsInvalid(t *testing.T) {
	var r jsonv.Raw
	_ = r.UnmarshalJSON([]byte(`{"expect":[{"event":"done"}]}`))
	if _, err := ParseStreamSpec("ndjson", r); err == nil {
		t.Fatal("expected error for event condition on ndjson")
	}
	_ = r.UnmarshalJSON([]byte(`{"expect":[{"event":"done","pointer":"/a","equals":1}]}`))
	if _, err := ParseStreamSpec("sse", r); err == nil {
		t.Fatal("expected error for mixed keys in event condition")
	}
}
