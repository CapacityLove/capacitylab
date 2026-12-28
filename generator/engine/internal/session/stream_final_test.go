package session

import (
	"io"
	"strings"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
)

func readStream(t *testing.T, format, cfg, body string) *StreamResult {
	t.Helper()
	spec := mustStreamSpec(t, format, cfg)
	return ReadWithOptions(io.NopCloser(strings.NewReader(body)), time.Now().Add(-20*time.Millisecond), false, func(error) bool { return false }, StreamOptions{Spec: spec})
}

func TestFinalOpenAIToolCallsTextAndAssert(t *testing.T) {
	body := strings.Join([]string{
		`data: {"choices":[{"delta":{"role":"assistant"}}]}`,
		"",
		`data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"sea","arguments":"{\"ci"}}]}}]}`,
		"",
		`data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"rch","arguments":"ty\":\"Moscow\"}"}}]}}]}`,
		"",
		`data: {"choices":[{"delta":{"content":"Hello"}}]}`,
		"",
		`data: {"choices":[{"delta":{"content":" world"}}],"usage":{"prompt_tokens":12,"completion_tokens":34}}`,
		"",
		`data: [DONE]`,
		"",
	}, "\n")
	cfg := `{"assert":[{"pointer":"/tool_calls/0/name","equals":"search"},{"pointer":"/tool_calls/0/arguments/city","equals":"Moscow"},{"pointer":"/text","contains":"Hello world"}]}`
	res := readStream(t, "sse", cfg, body)
	if res.AssertFailed || res.LimitExceeded || res.ToolCalls != 1 || !res.HasFirstText || !res.HasFirstTool {
		t.Fatalf("result: %+v final=%v", res, res.Final)
	}
	if res.InputTokens != 12 || res.Tokens != 34 {
		t.Fatalf("usage: input=%d output=%d", res.InputTokens, res.Tokens)
	}
	if v, ok := jsonv.ResolvePointer(res.Final, "/text"); !ok || v != "Hello world" {
		t.Fatalf("text: %v %v", v, ok)
	}
	if v, ok := jsonv.ResolvePointer(res.Final, "/tool_calls/0/name"); !ok || v != "search" {
		t.Fatalf("tool name: %v", v)
	}
	if v, ok := jsonv.ResolvePointer(res.Final, "/tool_calls/0/arguments/city"); !ok || v != "Moscow" {
		t.Fatalf("tool args: %v", v)
	}
}

func TestFinalAnthropicReasoningAndToolUse(t *testing.T) {
	body := strings.Join([]string{
		"event: message_start",
		`data: {"type":"message_start","message":{"usage":{"input_tokens":7,"output_tokens":0}}}`,
		"",
		"event: content_block_delta",
		`data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"plan"}}`,
		"",
		"event: content_block_delta",
		`data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hi"}}`,
		"",
		"event: content_block_start",
		`data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu_1","name":"lookup"}}`,
		"",
		"event: content_block_delta",
		`data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"q\":\"x\"}"}}`,
		"",
		"event: message_delta",
		`data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}`,
		"",
	}, "\n")
	res := readStream(t, "sse", "", body)
	if res.ToolCalls != 1 || res.InputTokens != 7 || res.Tokens != 5 {
		t.Fatalf("result: %+v", res)
	}
	if v, _ := jsonv.ResolvePointer(res.Final, "/reasoning"); v != "plan" {
		t.Fatalf("reasoning=%v", v)
	}
	if v, _ := jsonv.ResolvePointer(res.Final, "/text"); v != "Hi" {
		t.Fatalf("text=%v", v)
	}
	if v, _ := jsonv.ResolvePointer(res.Final, "/tool_calls/0/arguments/q"); v != "x" {
		t.Fatalf("args=%v", v)
	}
}

func TestFinalDograhAccumulateTextAndAssert(t *testing.T) {
	body := strings.Join([]string{
		`data: {"type":"session","session_token":"emb_session_1","session":{"revision":1}}`,
		"",
		": keep-alive",
		"",
		`data: {"type":"message","turn_id":"t1","index":0,"message":{"text":"How can I "}}`,
		"",
		`data: {"type":"message","turn_id":"t1","index":1,"message":{"text":"help?"}}`,
		"",
		`data: {"type":"complete","session":{"revision":2,"turns":[]}}`,
		"",
	}, "\n")
	cfg := `{"accumulate":{"text":[{"when":{"pointer":"/type","equals":"message"},"pointer":"/message/text"}]},"assert":[{"pointer":"/text","contains":"How can I help?"},{"pointer":"/reasoning","equals":""}]}`
	res := readStream(t, "sse", cfg, body)
	if res.AssertFailed || !res.HasFirstText {
		t.Fatalf("result: %+v final=%v", res, res.Final)
	}
	if v, _ := jsonv.ResolvePointer(res.Final, "/text"); v != "How can I help?" {
		t.Fatalf("text=%q", v)
	}
	if res.ToolCalls != 0 || res.HasFirstTool {
		t.Fatalf("tool calls: %+v", res)
	}
}

func TestFinalAssertFailureAndSizeLimit(t *testing.T) {
	failed := readStream(t, "sse", `{"assert":[{"pointer":"/tool_calls/0/name","equals":"search"}]}`, "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n")
	if !failed.AssertFailed {
		t.Fatalf("expected assert failed: %+v", failed)
	}
	big := "data: {\"choices\":[{\"delta\":{\"content\":\"" + strings.Repeat("x", FinalStreamLimit+10) + "\"}}]}\n\n"
	res := readStream(t, "sse", "", big)
	if !res.LimitExceeded {
		t.Fatalf("expected limit exceeded, final size=%d", len(jsonv.MustStringify(res.Final)))
	}
}

func TestFinalParseRejectsUnknownAccumulate(t *testing.T) {
	var r jsonv.Raw
	if err := r.UnmarshalJSON([]byte(`{"accumulate":{"summary":[{"pointer":"/x"}]}}`)); err != nil {
		t.Fatal(err)
	}
	if _, err := ParseStreamSpec("sse", r); err == nil {
		t.Fatal("expected unknown accumulate field refusal")
	}
	var a jsonv.Raw
	if err := a.UnmarshalJSON([]byte(`{"assert":[{"pointer":"/text","equals":"x","present":true}]}`)); err != nil {
		t.Fatal(err)
	}
	if _, err := ParseStreamSpec("sse", a); err == nil {
		t.Fatal("expected mixed assert condition refusal")
	}
}

// Responses без item_id: delta и done называют вызов по call_id, и в итоге он один.
func TestFinalResponsesCallIDWithoutItemID(t *testing.T) {
	body := `data: {"type":"response.function_call_arguments.delta","call_id":"call_1","output_index":0,"delta":"{\"q\":"}` + "\n\n" +
		`data: {"type":"response.function_call_arguments.done","call_id":"call_1","output_index":0,"arguments":"{\"q\":\"x\"}"}` + "\n\n"
	res := readStream(t, "sse", "", body)
	if res.ToolCalls != 1 {
		t.Fatalf("tool calls: %d, final %s", res.ToolCalls, jsonv.MustStringify(res.Final))
	}
	if v, _ := jsonv.ResolvePointer(res.Final, "/tool_calls/0/arguments/q"); v != "x" {
		t.Fatalf("args=%v", v)
	}
}

// Текст, набранный правилом accumulate на событии tool-input-*, — это первый текст, а не текст следующего события.
func TestFinalAccumulatedTextOnToolInputIsFirstText(t *testing.T) {
	cfg := `{"accumulate":{"text":[{"pointer":"/note"}]}}`
	for _, event := range []string{
		`{"type":"tool-input-start","toolCallId":"c1","toolName":"search","note":"looking"}`,
		`{"type":"tool-input-delta","toolCallId":"c1","inputTextDelta":"{}","note":"looking"}`,
		`{"type":"tool-input-delta","toolCallId":"c1","note":"looking"}`,
		`{"type":"tool-input-available","toolCallId":"c1","toolName":"search","input":{},"note":"looking"}`,
	} {
		res := readStream(t, "sse", cfg, "data: "+event+"\n\n")
		if v, _ := jsonv.ResolvePointer(res.Final, "/text"); v != "looking" || !res.HasFirstText {
			t.Errorf("%s: text=%v first text=%v", event, v, res.HasFirstText)
		}
	}
}

// Событие ping служебное и с данными: в ответ, в first_text и в счёт событий оно не попадает.
func TestFinalPingWithDataIsNotText(t *testing.T) {
	body := "event: ping\ndata: {}\n\n" + `data: {"choices":[{"delta":{"content":"Hi"}}]}` + "\n\n" + "event: ping\ndata: {}\n\n"
	res := readStream(t, "sse", "", body)
	if v, _ := jsonv.ResolvePointer(res.Final, "/text"); v != "Hi" || res.Events != 1 {
		t.Fatalf("text=%q events=%d", v, res.Events)
	}
}

// Прежний data stream Vercel зовёт дельту textDelta: это вывод и для текста, и для first_event.
func TestFinalVercelTextDeltaField(t *testing.T) {
	for _, event := range []string{
		`{"type":"text-delta","textDelta":"Hi"}`,
		`{"type":"reasoning-delta","textDelta":"Hi"}`,
		`{"type":"tool-input-delta","toolCallId":"c1","inputTextDelta":"{}"}`,
	} {
		res := readStream(t, "sse", "", "data: "+event+"\n\n")
		if !res.HasFirst || res.Events != 1 {
			t.Errorf("%s: first event=%v events=%d", event, res.HasFirst, res.Events)
		}
	}
}

// Кусок вызова без function приходит от прокси: движок от него не падает.
func TestFinalToolCallWithoutFunction(t *testing.T) {
	res := readStream(t, "sse", "", `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1"}]}}]}`+"\n\n")
	if res.ToolCalls != 1 || !res.HasFirst {
		t.Fatalf("tool calls=%d first event=%v", res.ToolCalls, res.HasFirst)
	}
}
