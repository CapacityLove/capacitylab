package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

type sseFrame struct {
	ID    string
	Retry string
	Event string
	Data  string
}

func parseSSEFrames(body string) []sseFrame {
	var out []sseFrame
	for _, block := range strings.Split(body, "\n\n") {
		block = strings.TrimSpace(block)
		if block == "" {
			continue
		}
		var f sseFrame
		for _, line := range strings.Split(block, "\n") {
			line = strings.TrimSuffix(line, "\r")
			switch {
			case strings.HasPrefix(line, "data:"):
				v := strings.TrimPrefix(line, "data:")
				v = strings.TrimPrefix(v, " ")
				if f.Data != "" {
					f.Data += "\n"
				}
				f.Data += v
			case strings.HasPrefix(line, "event:"):
				f.Event = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			case strings.HasPrefix(line, "id:"):
				f.ID = strings.TrimSpace(strings.TrimPrefix(line, "id:"))
			case strings.HasPrefix(line, "retry:"):
				f.Retry = strings.TrimSpace(strings.TrimPrefix(line, "retry:"))
			}
		}
		out = append(out, f)
	}
	return out
}

func readSSEFrame(br *bufio.Reader) (sseFrame, error) {
	var f sseFrame
	anyLine := false
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			if len(line) == 0 {
				return f, err
			}
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			if !anyLine {
				if err != nil {
					return f, err
				}
				continue
			}
			return f, nil
		}
		anyLine = true
		switch {
		case strings.HasPrefix(line, "data:"):
			v := strings.TrimPrefix(line, "data:")
			v = strings.TrimPrefix(v, " ")
			if f.Data != "" {
				f.Data += "\n"
			}
			f.Data += v
		case strings.HasPrefix(line, "event:"):
			f.Event = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		case strings.HasPrefix(line, "id:"):
			f.ID = strings.TrimSpace(strings.TrimPrefix(line, "id:"))
		case strings.HasPrefix(line, "retry:"):
			f.Retry = strings.TrimSpace(strings.TrimPrefix(line, "retry:"))
		}
		if err != nil {
			return f, err
		}
	}
}

func jsonObj(t *testing.T, s string) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(s), &m); err != nil {
		t.Fatalf("json %q: %v", s, err)
	}
	return m
}

func postStream(t *testing.T, url, body string) (*http.Response, string, error) {
	t.Helper()
	resp, err := http.Post(url, "application/json", strings.NewReader(body))
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()
	b, rerr := io.ReadAll(resp.Body)
	return resp, string(b), rerr
}

func resetStreamProfile(t *testing.T, base, token string, patch map[string]any) {
	t.Helper()
	resetDefaults(t, base, token)
	putProfile(t, base, token, map[string]any{"stream": mergeMap(defaultStreamMap(), patch)})
}

func defaultStreamMap() map[string]any {
	p := DefaultProfile()
	b, _ := json.Marshal(p.Stream)
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	return m
}

func mergeMap(base, patch map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range base {
		out[k] = v
	}
	for k, v := range patch {
		out[k] = v
	}
	return out
}

func TestOpenAISSEAndJSONContracts(t *testing.T) {
	_, ts := testServer(t, Config{ControlToken: "t"})
	resetStreamProfile(t, ts.URL, "t", map[string]any{
		"first_ms": 0, "chunk_ms": 5, "chunks": 3, "input_tokens": 100, "output_tokens": 0,
	})
	reqBody := "{\"model\":\"default\",\"stream\":true,\"stream_options\":{\"include_usage\":true}}"
	resp, body, err := postStream(t, ts.URL+"/v1/chat/completions", reqBody)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != 200 || resp.Header.Get("x-stub-revision") == "" || len(resp.Header.Get("x-stub-state-id")) != 36 {
		t.Fatalf("status=%d headers=%v", resp.StatusCode, resp.Header)
	}
	frames := parseSSEFrames(body)
	if len(frames) < 7 {
		t.Fatalf("too few frames: %d %q", len(frames), body)
	}
	role := jsonObj(t, frames[0].Data)
	choices := role["choices"].([]any)
	first := choices[0].(map[string]any)
	delta := first["delta"].(map[string]any)
	if delta["role"] != "assistant" {
		t.Fatalf("role frame=%v", role)
	}
	contentCount := 0
	finishIdx, usageIdx := -1, -1
	for i, f := range frames {
		if f.Data == "[DONE]" {
			if i != len(frames)-1 {
				t.Fatalf("[DONE] not last")
			}
			continue
		}
		obj := jsonObj(t, f.Data)
		if _, hasStub := obj["stub"]; hasStub {
			t.Fatal("stub fields must not be present in events")
		}
		if choices, ok := obj["choices"].([]any); ok && len(choices) > 0 {
			c := choices[0].(map[string]any)
			d, _ := c["delta"].(map[string]any)
			if content, ok := d["content"].(string); ok {
				contentCount++
				if c["finish_reason"] != nil {
					t.Fatal("content frame must not carry finish_reason")
				}
				if !strings.HasPrefix(content, "tok") {
					t.Fatalf("content=%q", content)
				}
			}
			if c["finish_reason"] == "stop" {
				if len(d) != 0 {
					t.Fatalf("final finish chunk delta must be empty: %v", c)
				}
				finishIdx = i
			}
		}
		if choices, ok := obj["choices"].([]any); ok && len(choices) == 0 {
			usage, ok := obj["usage"].(map[string]any)
			if ok {
				usageIdx = i
				if usage["prompt_tokens"].(float64) != 100 || usage["completion_tokens"].(float64) != 3 || usage["total_tokens"].(float64) != 103 {
					t.Fatalf("usage=%v", usage)
				}
			}
		}
	}
	if contentCount != 3 || finishIdx < 0 || usageIdx <= finishIdx {
		t.Fatalf("content=%d finish=%d usage=%d frames=%v", contentCount, finishIdx, usageIdx, frames)
	}

	// include_usage absent -> no usage chunk; finish chunk still present
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", "{\"model\":\"default\",\"stream\":true}")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("err=%v resp=%v", err, resp)
	}
	if strings.Contains(body, "\"usage\"") || !strings.Contains(body, "\"finish_reason\":\"stop\"") || !strings.Contains(body, "[DONE]") {
		t.Fatalf("include_usage false body=%q", body)
	}

	// stream:false JSON with and without usage
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", "{\"model\":\"default\",\"stream\":false}")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("stream:false err=%v", err)
	}
	obj := jsonObj(t, body)
	if obj["object"] != "chat.completion" {
		t.Fatalf("stream:false object=%v", obj["object"])
	}
	msg := obj["choices"].([]any)[0].(map[string]any)["message"].(map[string]any)
	if !strings.Contains(msg["content"].(string), "tok1") || obj["usage"] == nil {
		t.Fatalf("stream:false body=%v", obj)
	}
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", "{\"model\":\"no-usage\",\"stream\":false}")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("no-usage json err=%v", err)
	}
	if v, ok := jsonObj(t, body)["usage"]; ok && v != nil {
		t.Fatalf("no-usage JSON has usage: %s", body)
	}

	// model no-usage with include_usage true
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", "{\"model\":\"no-usage\",\"stream\":true,\"stream_options\":{\"include_usage\":true}}")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("no-usage sse err=%v", err)
	}
	if strings.Contains(body, "\"usage\"") || strings.Contains(body, "[DONE]") == false {
		t.Fatalf("no-usage SSE body=%q", body)
	}

	// length model
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", "{\"model\":\"length\",\"stream\":true}")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("length err=%v", err)
	}
	if !strings.Contains(body, "\"finish_reason\":\"length\"") {
		t.Fatalf("length body=%q", body)
	}

	// max_tokens trims chunks and sets finish=length
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", "{\"model\":\"default\",\"stream\":true,\"max_tokens\":2,\"stream_options\":{\"include_usage\":true}}")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("max_tokens err=%v", err)
	}
	if strings.Count(body, "\"content\"") != 2 || !strings.Contains(body, "\"finish_reason\":\"length\"") || !strings.Contains(body, "\"completion_tokens\":2") {
		t.Fatalf("max_tokens body=%q", body)
	}

	// tool-only model: tool delta, final finish chunk even without content
	resetStreamProfile(t, ts.URL, "t", map[string]any{"first_ms": 0, "chunk_ms": 5, "chunks": 3})
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", "{\"model\":\"tool\",\"stream\":true,\"stream_options\":{\"include_usage\":true}}")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("tool err=%v", err)
	}
	if strings.Contains(body, "\"content\"") || !strings.Contains(body, "\"tool_calls\"") || !strings.Contains(body, "\"finish_reason\":\"tool_calls\"") || !strings.Contains(body, "\"completion_tokens\":1") || !strings.Contains(body, "[DONE]") {
		t.Fatalf("tool body=%q", body)
	}
	// reasoning + tool_calls profile
	resetStreamProfile(t, ts.URL, "t", map[string]any{"first_ms": 0, "chunk_ms": 5, "chunks": 2, "reasoning": true, "tool_calls": true})
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", "{\"model\":\"default\",\"stream\":true}")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("reasoning err=%v", err)
	}
	if !strings.Contains(body, "reasoning_content") || !strings.Contains(body, "tool_calls") || !strings.Contains(body, "[DONE]") {
		t.Fatalf("reasoning/tool body=%q", body)
	}

	// error alias sends error event and terminates without [DONE]
	resetStreamProfile(t, ts.URL, "t", map[string]any{"first_ms": 0, "chunk_ms": 5, "chunks": 3})
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", "{\"model\":\"error\",\"stream\":true}")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("error alias err=%v", err)
	}
	if !strings.Contains(body, "stub error") || strings.Contains(body, "[DONE]") {
		t.Fatalf("error alias body=%q", body)
	}

	// drop alias forces drop after 1 output event; connection breaks without [DONE]
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", "{\"model\":\"drop\",\"stream\":true}")
	if resp != nil && resp.StatusCode != 200 {
		t.Fatalf("drop status=%d", resp.StatusCode)
	}
	if strings.Contains(body, "[DONE]") || strings.Count(body, "\"content\"") != 1 {
		t.Fatalf("drop alias body=%q err=%v", body, err)
	}
}

func TestOllamaNDJSONContracts(t *testing.T) {
	_, ts := testServer(t, Config{ControlToken: "t"})
	resetStreamProfile(t, ts.URL, "t", map[string]any{
		"first_ms": 0, "chunk_ms": 2, "chunks": 3, "input_tokens": 12, "output_tokens": 0,
	})
	resp, body, err := postStream(t, ts.URL+"/api/chat", "{\"model\":\"default\",\"stream\":true}")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("ollama err=%v", err)
	}
	lines := strings.Split(strings.TrimSpace(body), "\n")
	if len(lines) != 4 {
		t.Fatalf("lines=%d body=%q", len(lines), body)
	}
	for i := 0; i < 3; i++ {
		obj := jsonObj(t, lines[i])
		msg := obj["message"].(map[string]any)
		if obj["done"] != false || !strings.HasPrefix(msg["content"].(string), "tok") {
			t.Fatalf("line %d=%v", i, obj)
		}
	}
	final := jsonObj(t, lines[3])
	if final["done"] != true || final["done_reason"] != "stop" || final["eval_count"].(float64) != 3 || final["prompt_eval_count"].(float64) != 12 {
		t.Fatalf("final=%v", final)
	}
	// no usage model
	resp, body, err = postStream(t, ts.URL+"/api/chat", "{\"model\":\"no-usage\"}")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("ollama no-usage err=%v", err)
	}
	lines = strings.Split(strings.TrimSpace(body), "\n")
	final = jsonObj(t, lines[len(lines)-1])
	if _, ok := final["eval_count"]; ok {
		t.Fatalf("no-usage final has eval_count: %v", final)
	}
	if _, ok := final["prompt_eval_count"]; ok {
		t.Fatalf("no-usage final has prompt_eval_count: %v", final)
	}
	// reasoning + tools
	resetStreamProfile(t, ts.URL, "t", map[string]any{
		"first_ms": 0, "chunk_ms": 2, "chunks": 2, "reasoning": true, "tool_calls": true,
	})
	_, body, err = postStream(t, ts.URL+"/api/chat", "{\"model\":\"default\"}")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(body, "\"thinking\"") || !strings.Contains(body, "\"tool_calls\"") || !strings.Contains(body, "\"done\":true") {
		t.Fatalf("ollama reasoning/tool body=%q", body)
	}
}

func TestGenericSSEAndDograhContracts(t *testing.T) {
	_, ts := testServer(t, Config{ControlToken: "t"})
	resetStreamProfile(t, ts.URL, "t", map[string]any{"first_ms": 0, "chunk_ms": 2, "chunks": 3})
	// generic uses GET
	gresp, gbody := doReq(t, "GET", ts.URL+"/generic/stream", "", nil)
	mustStatus(t, gresp, 200, gbody)
	frames := parseSSEFrames(string(gbody))
	if len(frames) != 3 || frames[0].Data != "chunk1" || frames[1].Data != "chunk2" || frames[2].Data != "chunk3" {
		t.Fatalf("generic frames=%v", frames)
	}
	if strings.Contains(string(gbody), "usage") || strings.Contains(string(gbody), "stub") {
		t.Fatalf("generic body=%q", gbody)
	}

	// Dograh init + chat exact path/events/revision/usage
	resetStreamProfile(t, ts.URL, "t", map[string]any{"first_ms": 0, "chunk_ms": 1, "chunks": 10, "input_tokens": 20, "output_tokens": 0})
	rInit, body := doReq(t, "POST", ts.URL+"/api/v1/public/embed/init", "{\"token\":\"embed-test\"}", nil)
	mustStatus(t, rInit, 200, body)
	init := decodeMap(t, body)
	token := init["session_token"].(string)
	if !strings.HasPrefix(token, "emb_") || init["chat_session"].(map[string]any)["revision"].(float64) != 1 {
		t.Fatalf("init=%v", init)
	}
	chatURL := ts.URL + "/api/v1/public/embed/chat/" + token + "/messages/stream"
	rChat, body := doReq(t, "POST", chatURL, "{\"text\":\"hi\",\"expected_revision\":1}", nil)
	mustStatus(t, rChat, 200, body)
	frames = parseSSEFrames(string(body))
	if len(frames) != 12 {
		t.Fatalf("dograh frames=%d %q", len(frames), body)
	}
	sessEv := jsonObj(t, frames[0].Data)
	if sessEv["type"] != "session" || sessEv["session"].(map[string]any)["revision"].(float64) != 1 {
		t.Fatalf("session event=%v", sessEv)
	}
	var text strings.Builder
	for i := 1; i <= 10; i++ {
		ev := jsonObj(t, frames[i].Data)
		if ev["type"] != "message" {
			t.Fatalf("message event %d=%v", i, ev)
		}
		msg := ev["message"].(map[string]any)
		text.WriteString(msg["text"].(string))
	}
	if !strings.Contains(text.String(), "How can I help") {
		t.Fatalf("dograh text=%q", text.String())
	}
	complete := jsonObj(t, frames[11].Data)
	if complete["type"] != "complete" || complete["session"].(map[string]any)["revision"].(float64) != 2 {
		t.Fatalf("complete=%v", complete)
	}
	usage := complete["usage"].(map[string]any)
	if usage["input_tokens"].(float64) != 20 || usage["output_tokens"].(float64) != 10 {
		t.Fatalf("usage=%v", usage)
	}
	// second turn expected_revision 2 -> session 2, complete 3
	rChat, body = doReq(t, "POST", chatURL, "{\"text\":\"again\",\"expected_revision\":2}", nil)
	mustStatus(t, rChat, 200, body)
	frames = parseSSEFrames(string(body))
	if jsonObj(t, frames[0].Data)["session"].(map[string]any)["revision"].(float64) != 2 || jsonObj(t, frames[len(frames)-1].Data)["session"].(map[string]any)["revision"].(float64) != 3 {
		t.Fatalf("revision progression wrong: %q", body)
	}
	// unknown token 404
	rMissing, body := doReq(t, "POST", ts.URL+"/api/v1/public/embed/chat/emb_unknown/messages/stream", "{\"text\":\"x\",\"expected_revision\":1}", nil)
	mustStatus(t, rMissing, 404, body)
	// no_usage omits usage from complete
	resetStreamProfile(t, ts.URL, "t", map[string]any{"first_ms": 0, "chunk_ms": 0, "chunks": 2, "no_usage": true})
	rInit2, body := doReq(t, "POST", ts.URL+"/api/v1/public/embed/init", "{}", nil)
	mustStatus(t, rInit2, 200, body)
	token2 := decodeMap(t, body)["session_token"].(string)
	rChat2, body := doReq(t, "POST", ts.URL+"/api/v1/public/embed/chat/"+token2+"/messages/stream", "{\"text\":\"x\",\"expected_revision\":1}", nil)
	mustStatus(t, rChat2, 200, body)
	frames = parseSSEFrames(string(body))
	comp := jsonObj(t, frames[len(frames)-1].Data)
	if _, ok := comp["usage"]; ok {
		t.Fatalf("no_usage complete has usage: %v", comp)
	}
}

func TestReconnectStateMachine(t *testing.T) {
	srv, ts := testServer(t, Config{ControlToken: "t"})
	resetDefaults(t, ts.URL, "t")
	// first connection: events 1..2 then abrupt drop
	url := ts.URL + "/api/event" + "s/stream?session=S1&events=5&every_ms=2&drop_after=2"
	resp, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(resp.Body)
	f1, err := readSSEFrame(br)
	if err != nil {
		t.Fatalf("frame1: %v", err)
	}
	if f1.ID != "1" || f1.Retry != "1000" || f1.Data != "chunk1" {
		t.Fatalf("f1=%+v", f1)
	}
	f2, err := readSSEFrame(br)
	if err != nil || f2.ID != "2" || f2.Data != "chunk2" {
		t.Fatalf("f2=%+v err=%v", f2, err)
	}
	_, err = readSSEFrame(br)
	if err == nil {
		t.Fatal("expected first connection to break after D=2 events")
	}
	_ = resp.Body.Close()

	// reconnect with Last-Event-ID: 2 -> events 3..5 no second drop, normal EOF
	req, _ := http.NewRequest("GET", ts.URL+"/api/events/stream?session=S1&events=5&every_ms=2&drop_after=2", nil)
	req.Header.Set("Last-Event-ID", "2")
	resp2, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	br = bufio.NewReader(resp2.Body)
	var ids []string
	for {
		f, err := readSSEFrame(br)
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("reconnect read: %v", err)
		}
		ids = append(ids, f.ID)
	}
	_ = resp2.Body.Close()
	if strings.Join(ids, ",") != "3,4,5" {
		t.Fatalf("resumed ids=%v want 3,4,5", ids)
	}

	// unknown id starts from 1
	req, _ = http.NewRequest("GET", ts.URL+"/api/events/stream?session=S2&events=3&every_ms=1", nil)
	req.Header.Set("Last-Event-ID", "99")
	resp3, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	b3, _ := io.ReadAll(resp3.Body)
	_ = resp3.Body.Close()
	frames := parseSSEFrames(string(b3))
	if len(frames) != 3 || frames[0].ID != "1" || frames[2].ID != "3" {
		t.Fatalf("unknown id frames=%v", frames)
	}

	// expired session state: id 2 must be ignored and start from 1
	resp, err = http.Get(ts.URL + "/api/events/stream?session=S3&events=5&every_ms=1&drop_after=1")
	if err != nil {
		t.Fatal(err)
	}
	br = bufio.NewReader(resp.Body)
	if f, err := readSSEFrame(br); err != nil || f.ID != "1" {
		t.Fatalf("S3 f1=%+v err=%v", f, err)
	}
	_, _ = readSSEFrame(br)
	_ = resp.Body.Close()
	srv.reconnectMu.Lock()
	if sess := srv.reconnect["S3"]; sess != nil {
		sess.expires = time.Now().Add(-time.Second)
	}
	srv.reconnectMu.Unlock()
	req, _ = http.NewRequest("GET", ts.URL+"/api/events/stream?session=S3&events=3&every_ms=1", nil)
	req.Header.Set("Last-Event-ID", "2")
	resp4, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	b4, _ := io.ReadAll(resp4.Body)
	_ = resp4.Body.Close()
	frames = parseSSEFrames(string(b4))
	if len(frames) != 3 || frames[0].ID != "1" {
		t.Fatalf("expired id should reset to 1: %v", frames)
	}
}

func TestCommandsTwoChannel(t *testing.T) {
	_, ts := testServer(t, Config{ControlToken: "t"})
	resetStreamProfile(t, ts.URL, "t", map[string]any{"command_reply_ms": 50})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", ts.URL+"/mcp/sse?session=S", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	br := bufio.NewReader(resp.Body)
	ep, err := readSSEFrame(br)
	if err != nil || ep.Event != "endpoint" || ep.Data != "/mcp/messages/S" {
		t.Fatalf("endpoint=%+v err=%v", ep, err)
	}
	// unknown session 404
	r404, b404 := doReq(t, "POST", ts.URL+"/mcp/messages/NOPE", "{\"id\":1}", nil)
	mustStatus(t, r404, 404, b404)
	// missing id 400
	r400, b400 := doReq(t, "POST", ts.URL+"/mcp/messages/S", "{}", nil)
	mustStatus(t, r400, 400, b400)
	// two concurrent commands and duplicate ids
	start := time.Now()
	postIDs := []string{"{\"id\":1,\"method\":\"a\"}", "{\"id\":\"b\",\"method\":\"b\"}", "{\"id\":1,\"method\":\"dup\"}"}
	for _, body := range postIDs {
		r, b := doReq(t, "POST", ts.URL+"/mcp/messages/S", body, nil)
		mustStatus(t, r, 202, b)
		if !strings.Contains(string(b), "\"accepted\":true") {
			t.Fatalf("accepted body=%s", b)
		}
	}
	counts := map[string]int{}
	for i := 0; i < 3; i++ {
		f, err := readSSEFrame(br)
		if err != nil {
			t.Fatalf("reply %d: %v", i, err)
		}
		if f.Event != "reply" {
			t.Fatalf("event=%q data=%q", f.Event, f.Data)
		}
		obj := jsonObj(t, f.Data)
		if obj["ok"] != true || obj["session"] != "S" {
			t.Fatalf("reply=%v", obj)
		}
		idVal := obj["id"]
		switch v := idVal.(type) {
		case float64:
			counts["num1"]++
			if v != 1 {
				t.Fatalf("id=%v", v)
			}
		case string:
			counts[v]++
		default:
			t.Fatalf("bad id=%v", idVal)
		}
	}
	if counts["num1"] != 2 || counts["b"] != 1 {
		t.Fatalf("reply id counts=%v", counts)
	}
	// command_reply_ms observed (three replies written concurrently around 50ms)
	if time.Since(start) < 35*time.Millisecond {
		t.Fatalf("command_reply_ms not respected: %v", time.Since(start))
	}
	// too large body 413
	large := "{\"id\":1,\"x\":\"" + strings.Repeat("a", 70*1024) + "\"}"
	r413, b413 := doReq(t, "POST", ts.URL+"/mcp/messages/S", large, nil)
	mustStatus(t, r413, 413, b413)
	// disconnect removes session
	cancel()
	_ = resp.Body.Close()
	waitFor(t, 2000, func() bool {
		a, _, _ := classStatusOf(statusOf(t, ts.URL), "stream")
		return a == 0
	})
	waitFor(t, 1000, func() bool {
		r, _ := doReq(t, "POST", ts.URL+"/mcp/messages/S", "{\"id\":1}", nil)
		return r.StatusCode == 404
	})
}

func TestStreamProviderFaults(t *testing.T) {
	_, ts := testServer(t, Config{ControlToken: "t"})

	// Pre-stream provider errors: 429 with Retry-After.
	resetStreamProfile(t, ts.URL, "t", map[string]any{
		"http_error_ratio": 1.0, "http_error_status": 429, "http_error_retry_after_s": 2,
	})
	resp, body, err := postStream(t, ts.URL+"/v1/chat/completions", `{"model":"default","stream":true}`)
	if err != nil || resp.StatusCode != 429 || resp.Header.Get("Retry-After") != "2" || !strings.Contains(body, "stub_provider_error") {
		t.Fatalf("pre-stream 429: resp=%v err=%v body=%q", resp, err, body)
	}

	// Outage starts after the first request.
	resetStreamProfile(t, ts.URL, "t", map[string]any{
		"first_ms": 0, "chunk_ms": 0, "chunks": 1,
		"http_error_ratio": 1.0, "http_error_status": 503, "http_error_after_requests": 1,
	})
	resp, _, err = postStream(t, ts.URL+"/v1/chat/completions", `{"model":"default","stream":true}`)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("first request should pass: resp=%v err=%v", resp, err)
	}
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", `{"model":"default","stream":true}`)
	if err != nil || resp.StatusCode != 503 {
		t.Fatalf("outage request: resp=%v err=%v body=%q", resp, err, body)
	}

	// Mid-stream stall delays the next event.
	resetStreamProfile(t, ts.URL, "t", map[string]any{
		"first_ms": 0, "chunk_ms": 0, "chunks": 3, "stall_after": 1, "stall_ms": 60,
	})
	start := time.Now()
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", `{"model":"default","stream":true}`)
	elapsed := time.Since(start)
	if err != nil || resp.StatusCode != 200 || elapsed < 50*time.Millisecond || !strings.Contains(body, "[DONE]") {
		t.Fatalf("stall: elapsed=%v err=%v body=%q", elapsed, err, body)
	}

	// Empty stream: 200 with no generated output.
	resetStreamProfile(t, ts.URL, "t", map[string]any{"first_ms": 0, "chunk_ms": 0, "chunks": 3, "no_output": true})
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", `{"model":"default","stream":true}`)
	if err != nil || resp.StatusCode != 200 || strings.Contains(body, `"content"`) || !strings.Contains(body, "[DONE]") {
		t.Fatalf("empty stream: resp=%v err=%v body=%q", resp, err, body)
	}

	// Anthropic-shape provider error event mid-stream.
	resetStreamProfile(t, ts.URL, "t", map[string]any{
		"first_ms": 0, "chunk_ms": 0, "chunks": 2, "error_after": 1, "error_style": "anthropic",
	})
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", `{"model":"default","stream":true}`)
	if err != nil || resp.StatusCode != 200 || !strings.Contains(body, "event: error") || !strings.Contains(body, "overloaded_error") || strings.Contains(body, "[DONE]") {
		t.Fatalf("anthropic error: resp=%v err=%v body=%q", resp, err, body)
	}

	// Provider finish reason content_filter and alias.
	resetStreamProfile(t, ts.URL, "t", map[string]any{"first_ms": 0, "chunk_ms": 0, "chunks": 1, "finish": "content_filter"})
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", `{"model":"default","stream":true}`)
	if err != nil || resp.StatusCode != 200 || !strings.Contains(body, `"finish_reason":"content_filter"`) {
		t.Fatalf("content_filter: resp=%v err=%v body=%q", resp, err, body)
	}
	resetStreamProfile(t, ts.URL, "t", map[string]any{"first_ms": 0, "chunk_ms": 0, "chunks": 1})
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", `{"model":"empty","stream":true}`)
	if err != nil || resp.StatusCode != 200 || strings.Contains(body, `"content"`) {
		t.Fatalf("empty alias: resp=%v err=%v body=%q", resp, err, body)
	}
}

func TestStreamPerformancePlan(t *testing.T) {
	sp := StreamProfile{Chunks: 10, ChunksMin: 2, ChunksMax: 4, FirstMs: 40, ChunkMs: 20}
	seen := map[int]bool{}
	for ord := uint64(0); ord < 100; ord++ {
		plan := newStreamPlan(&sp, newPRNG(1, classStream, ord))
		if plan.chunks < 2 || plan.chunks > 4 {
			t.Fatalf("chunks=%d out of [2,4]", plan.chunks)
		}
		seen[plan.chunks] = true
	}
	for n := 2; n <= 4; n++ {
		if !seen[n] {
			t.Fatalf("chunks range misses %d: %v", n, seen)
		}
	}

	sp = StreamProfile{
		Chunks: 3, FirstMs: 10, ChunkMs: 20,
		FirstBimodalShare: 1, FirstBimodalFastMs: 1, FirstBimodalSlowMs: 80,
		ChunkBimodalShare: 1, ChunkBimodalFastMs: 2, ChunkBimodalSlowMs: 150,
	}
	plan := newStreamPlan(&sp, newPRNG(1, classStream, 0))
	if plan.firstMs != 80 || plan.chunkMs != 150 {
		t.Fatalf("bimodal plan=%+v", plan)
	}
	sp.FirstBimodalShare = 0
	sp.ChunkBimodalShare = 0
	plan = newStreamPlan(&sp, newPRNG(1, classStream, 0))
	if plan.firstMs != 10 || plan.chunkMs != 20 {
		t.Fatalf("fixed plan=%+v", plan)
	}

	s := NewServer(Config{})
	p := DefaultProfile()
	plan = streamPlan{firstMs: 40, firstJitter: 20}
	rng := newPRNG(1, classStream, 7)
	minD, maxD := 1e9, -1.0
	for i := 0; i < 64; i++ {
		d := plan.firstDelayMs(s, p, &lease{factor: 1}, rng)
		if d < 20 || d > 60 {
			t.Fatalf("jitter delay %v outside [20,60]", d)
		}
		if d < minD {
			minD = d
		}
		if d > maxD {
			maxD = d
		}
	}
	if minD == maxD {
		t.Fatalf("jitter did not vary: %v", minD)
	}

	// Time modifiers apply to stream timing: drift, changepoint and spike.
	p = DefaultProfile()
	s.start = s.now().Add(-10 * time.Second)
	p.DriftMsPerSec = 2
	plan = streamPlan{firstMs: 10}
	if d := plan.firstDelayMs(s, p, &lease{factor: 1}, newPRNG(1, classStream, 0)); d < 29 || d > 35 {
		t.Fatalf("stream drift delay=%v want ~30", d)
	}
	s.start = s.now().Add(-2 * time.Second)
	p.DriftMsPerSec = 0
	p.ChangepointAfterS = 1
	p.ChangepointDeltaMs = 40
	if d := plan.firstDelayMs(s, p, &lease{factor: 1}, newPRNG(1, classStream, 0)); d < 49 || d > 55 {
		t.Fatalf("stream changepoint delay=%v want ~50", d)
	}
	s.start = s.now()
	p.ChangepointAfterS = 0
	p.ChangepointDeltaMs = 0
	p.SpikePeriodS = 1000
	p.SpikeMs = 70
	p.SpikeWindowMs = 3600000
	if d := plan.firstDelayMs(s, p, &lease{factor: 1}, newPRNG(1, classStream, 0)); d != 80 {
		t.Fatalf("stream spike delay=%v want 80", d)
	}
	p.Stream.Capacity.DegradeCapMs = 30
	if d := plan.firstDelayMs(s, p, &lease{factor: 2}, newPRNG(1, classStream, 0)); d != 30 {
		t.Fatalf("stream degrade cap delay=%v want 30", d)
	}
}

func openAIContentAndUsage(t *testing.T, body string) (int, int) {
	t.Helper()
	frames := parseSSEFrames(body)
	content := 0
	usageOut := -1
	for _, f := range frames {
		if f.Data == "" || f.Data == "[DONE]" {
			continue
		}
		obj := jsonObj(t, f.Data)
		if choices, ok := obj["choices"].([]any); ok {
			for _, raw := range choices {
				choice := raw.(map[string]any)
				if delta, ok := choice["delta"].(map[string]any); ok {
					if _, ok := delta["content"]; ok {
						content++
					}
				}
			}
		}
		if usage, ok := obj["usage"].(map[string]any); ok {
			usageOut = int(usage["completion_tokens"].(float64))
		}
	}
	return content, usageOut
}

func TestStreamPerformanceControls(t *testing.T) {
	_, ts := testServer(t, Config{ControlToken: "t"})

	// Invalid chunks range pair is rejected.
	badReq, badBody := doReq(t, "PUT", ts.URL+"/__control", `{"stream":{"chunks_min":2}}`, authHeaders("t"))
	if badReq.StatusCode != 400 || !strings.Contains(string(badBody), "chunks_max") {
		t.Fatalf("invalid chunks pair: status=%d body=%s", badReq.StatusCode, badBody)
	}

	// Bimodal TTFT and decode speed: slow branch is picked deterministically.
	resetStreamProfile(t, ts.URL, "t", map[string]any{
		"first_ms": 0, "first_bimodal_share": 1.0, "first_bimodal_fast_ms": 0, "first_bimodal_slow_ms": 70,
		"chunk_ms": 0, "chunks": 1,
	})
	start := time.Now()
	resp, body, err := postStream(t, ts.URL+"/v1/chat/completions", `{"model":"default","stream":true}`)
	if err != nil || resp.StatusCode != 200 || time.Since(start) < 50*time.Millisecond {
		t.Fatalf("slow TTFT: resp=%v err=%v elapsed=%v body=%q", resp, err, time.Since(start), body)
	}
	resetStreamProfile(t, ts.URL, "t", map[string]any{
		"first_ms": 0, "chunk_ms": 0, "chunks": 3,
		"chunk_bimodal_share": 1.0, "chunk_bimodal_fast_ms": 0, "chunk_bimodal_slow_ms": 40,
	})
	start = time.Now()
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", `{"model":"default","stream":true}`)
	if err != nil || resp.StatusCode != 200 || time.Since(start) < 65*time.Millisecond {
		t.Fatalf("slow decode: resp=%v err=%v elapsed=%v body=%q", resp, err, time.Since(start), body)
	}

	// Variable output length per request, with usage matching emitted output.
	resetStreamProfile(t, ts.URL, "t", map[string]any{
		"first_ms": 0, "chunk_ms": 0, "chunks": 10, "chunks_min": 2, "chunks_max": 4,
		"input_tokens": 10, "output_tokens": 0,
	})
	seen := map[int]bool{}
	for i := 0; i < 20; i++ {
		resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", `{"model":"default","stream":true,"stream_options":{"include_usage":true}}`)
		if err != nil || resp.StatusCode != 200 {
			t.Fatalf("chunks range request %d: resp=%v err=%v body=%q", i, resp, err, body)
		}
		content, usageOut := openAIContentAndUsage(t, body)
		if content < 2 || content > 4 || usageOut != content {
			t.Fatalf("chunks range request %d: content=%d usage=%d body=%q", i, content, usageOut, body)
		}
		seen[content] = true
	}
	if len(seen) < 2 {
		t.Fatalf("expected variable output lengths, got %v", seen)
	}

	// max_tokens still truncates the sampled length and sets finish=length.
	resetStreamProfile(t, ts.URL, "t", map[string]any{
		"first_ms": 0, "chunk_ms": 0, "chunks_min": 4, "chunks_max": 4,
	})
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", `{"model":"default","stream":true,"max_tokens":2}`)
	content, _ := openAIContentAndUsage(t, body)
	if err != nil || resp.StatusCode != 200 || content != 2 || !strings.Contains(body, `"finish_reason":"length"`) {
		t.Fatalf("max_tokens range: resp=%v err=%v content=%d body=%q", resp, err, content, body)
	}

	// Ollama, generic and Dograh use the sampled chunk count.
	resetStreamProfile(t, ts.URL, "t", map[string]any{
		"first_ms": 0, "chunk_ms": 0, "chunks": 10, "chunks_min": 2, "chunks_max": 2,
	})
	resp, body, err = postStream(t, ts.URL+"/api/chat", `{"model":"default"}`)
	if err != nil || resp.StatusCode != 200 || strings.Count(body, `"done":false`) != 2 {
		t.Fatalf("ollama chunks range: resp=%v err=%v body=%q", resp, err, body)
	}
	gresp, gbody := doReq(t, "GET", ts.URL+"/generic/stream", "", nil)
	mustStatus(t, gresp, 200, gbody)
	if frames := parseSSEFrames(string(gbody)); len(frames) != 2 {
		t.Fatalf("generic chunks range frames=%d body=%q", len(frames), gbody)
	}
	rInit, initBody := doReq(t, "POST", ts.URL+"/api/v1/public/embed/init", "{}", nil)
	mustStatus(t, rInit, 200, initBody)
	token := decodeMap(t, initBody)["session_token"].(string)
	rChat, chatBody := doReq(t, "POST", ts.URL+"/api/v1/public/embed/chat/"+token+"/messages/stream", `{"text":"hi","expected_revision":1}`, nil)
	mustStatus(t, rChat, 200, chatBody)
	if frames := parseSSEFrames(string(chatBody)); len(frames) != 4 {
		t.Fatalf("dograh chunks range frames=%d body=%q", len(frames), chatBody)
	}

	// Time modifiers apply to stream first-token delay: spike and changepoint.
	resetDefaults(t, ts.URL, "t")
	putProfile(t, ts.URL, "t", map[string]any{
		"stream": mergeMap(defaultStreamMap(), map[string]any{
			"first_ms": 0, "chunk_ms": 0, "chunks": 1,
		}),
		"spike_period_s": 3600, "spike_ms": 70, "spike_window_ms": 3600000,
	})
	start = time.Now()
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", `{"model":"default","stream":true}`)
	if err != nil || resp.StatusCode != 200 || time.Since(start) < 50*time.Millisecond {
		t.Fatalf("stream spike: resp=%v err=%v elapsed=%v body=%q", resp, err, time.Since(start), body)
	}
	resetDefaults(t, ts.URL, "t")
	putProfile(t, ts.URL, "t", map[string]any{
		"stream": mergeMap(defaultStreamMap(), map[string]any{
			"first_ms": 0, "chunk_ms": 0, "chunks": 1,
		}),
		"changepoint_after_s": 0.001, "changepoint_delta_ms": 70,
	})
	time.Sleep(5 * time.Millisecond)
	start = time.Now()
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", `{"model":"default","stream":true}`)
	if err != nil || resp.StatusCode != 200 || time.Since(start) < 50*time.Millisecond {
		t.Fatalf("stream changepoint: resp=%v err=%v elapsed=%v body=%q", resp, err, time.Since(start), body)
	}
}

func TestStreamProviderFaultTiming(t *testing.T) {
	_, ts := testServer(t, Config{ControlToken: "t"})

	// Delayed provider overload: 429 after a configured delay with Retry-After.
	resetStreamProfile(t, ts.URL, "t", map[string]any{
		"http_error_ratio": 1.0, "http_error_status": 429, "http_error_retry_after_s": 2,
		"http_error_delay_ms": 60,
	})
	start := time.Now()
	resp, body, err := postStream(t, ts.URL+"/v1/chat/completions", `{"model":"default","stream":true}`)
	elapsed := time.Since(start)
	if err != nil || resp.StatusCode != 429 || resp.Header.Get("Retry-After") != "2" ||
		elapsed < 45*time.Millisecond || !strings.Contains(body, "stub_provider_error") {
		t.Fatalf("delayed 429: resp=%v err=%v elapsed=%v body=%q", resp, err, elapsed, body)
	}

	// Time-gated outage: before http_error_after_s requests still succeed.
	resetStreamProfile(t, ts.URL, "t", map[string]any{
		"first_ms": 0, "chunk_ms": 0, "chunks": 1,
		"http_error_ratio": 1.0, "http_error_status": 503, "http_error_after_s": 10,
	})
	resp, body, err = postStream(t, ts.URL+"/v1/chat/completions", `{"model":"default","stream":true}`)
	if err != nil || resp.StatusCode != 200 || !strings.Contains(body, "[DONE]") {
		t.Fatalf("pre-outage request: resp=%v err=%v body=%q", resp, err, body)
	}
}
