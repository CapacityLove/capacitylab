package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestLiveSmoke is the live smoke separated from the deterministic matrix.
// It is skipped unless STAND_URL is set; CONTROL_TOKEN/STAND_TOKEN and HOST_PROOF
// are supplied by the operator. Tolerances are coarse on purpose.
func TestLiveSmoke(t *testing.T) {
	base := strings.TrimRight(os.Getenv("STAND_URL"), "/")
	if base == "" {
		t.Skip("STAND_URL is not set; live smoke is not part of deterministic checks")
	}
	token := os.Getenv("STAND_TOKEN")
	if token == "" {
		token = os.Getenv("CONTROL_TOKEN")
	}
	if token == "" {
		t.Fatal("STAND_TOKEN or CONTROL_TOKEN is required for live smoke")
	}
	expectedProof := os.Getenv("HOST_PROOF")
	client := &http.Client{Timeout: 15 * time.Second}
	defer client.CloseIdleConnections()

	health := func() {
		resp, body := smokeDo(t, client, "GET", base+"/healthz", "", nil)
		if resp.StatusCode != 200 || string(body) != "ok\n" {
			t.Fatalf("healthz: %d %q", resp.StatusCode, body)
		}
		resp, body = smokeDo(t, client, "GET", base+"/ready", "", nil)
		if resp.StatusCode != 200 || string(body) != "ok\n" {
			t.Fatalf("ready: %d %q", resp.StatusCode, body)
		}
	}
	health()

	proofResp, proofBody := smokeDo(t, client, "GET", base+"/.well-known/capacitylab-verify.txt", "", nil)
	if expectedProof == "" {
		t.Fatal("HOST_PROOF is required for live smoke proof check")
	}
	if proofResp.StatusCode != 200 || len(proofBody) > 4096 {
		t.Fatalf("proof: status=%d len=%d", proofResp.StatusCode, len(proofBody))
	}
	for _, line := range strings.Split(strings.TrimSpace(expectedProof), "\n") {
		line = strings.TrimSpace(line)
		if line != "" && !strings.Contains(string(proofBody), line) {
			t.Fatalf("proof body missing %q: %q", line, proofBody)
		}
	}

	// Auth and control plane.
	resp, _ := smokeDo(t, client, "GET", base+"/__control", "", nil)
	if resp.StatusCode != 401 {
		t.Fatalf("unauthorized GET /__control = %d", resp.StatusCode)
	}
	resp, _ = smokeDo(t, client, "GET", base+"/__control", "", map[string]string{"Authorization": "Bearer wrong"})
	if resp.StatusCode != 401 {
		t.Fatalf("wrong token GET /__control = %d", resp.StatusCode)
	}
	resp, body := smokeDo(t, client, "GET", base+"/__control", "", smokeAuth(token))
	if resp.StatusCode != 200 {
		t.Fatalf("authorized GET /__control = %d %s", resp.StatusCode, body)
	}
	ctl := decodeMap(t, body)
	initialRevision := int(ctl["revision"].(float64))
	initialState := ctl["state_id"].(string)
	if len(initialState) != 36 || strings.Count(initialState, "-") != 4 {
		t.Fatalf("state_id is not UUID: %q", initialState)
	}
	resp, body = smokeDo(t, client, "POST", base+"/__reset", "{\"profile\":\"defaults\"}", smokeAuth(token))
	if resp.StatusCode != 200 {
		t.Fatalf("reset: %d %s", resp.StatusCode, body)
	}
	afterReset := decodeMap(t, body)
	if afterReset["state_id"] == initialState || int(afterReset["revision"].(float64)) != initialRevision+1 {
		t.Fatalf("reset contract: before rev=%d id=%s after=%v", initialRevision, initialState, afterReset)
	}
	stResp, body := smokeDo(t, client, "GET", base+"/__status", "", nil)
	if stResp.StatusCode != 200 {
		t.Fatalf("status: %d %s", stResp.StatusCode, body)
	}
	st := decodeMap(t, body)
	if st["elapsed_s"].(float64) > 1 {
		t.Fatalf("elapsed_s not reset: %v", st["elapsed_s"])
	}

	checkStubHeaders := func(resp *http.Response) {
		rev := resp.Header.Get("x-stub-revision")
		id := resp.Header.Get("x-stub-state-id")
		if rev == "" || len(id) != 36 {
			t.Fatalf("missing x-stub headers: rev=%q id=%q", rev, id)
		}
	}

	// Coarse HTTP latency and error range.
	if _, profile := smokeSetProfile(t, client, base, token, map[string]any{"http": map[string]any{"delay_ms": 60, "error_ratio": 0}}); profile == nil {
		t.Fatal("profile setup")
	}
	start := time.Now()
	wResp, wBody := smokeDo(t, client, "GET", base+"/api/work", "", nil)
	if wResp.StatusCode != 200 || string(wBody) != "{\"ok\":true}" {
		t.Fatalf("work: %d %q", wResp.StatusCode, wBody)
	}
	checkStubHeaders(wResp)
	if elapsed := time.Since(start); elapsed < 40*time.Millisecond || elapsed > 2500*time.Millisecond {
		t.Fatalf("coarse work latency out of range: %v", elapsed)
	}
	smokeSetProfile(t, client, base, token, map[string]any{"http": map[string]any{"delay_ms": 0, "error_ratio": 1, "error_status": 503}})
	eResp, _ := smokeDo(t, client, "GET", base+"/api/work", "", nil)
	if eResp.StatusCode != 503 {
		t.Fatalf("coarse error status = %d", eResp.StatusCode)
	}
	checkStubHeaders(eResp)

	// OpenAI SSE + usage + finish.
	smokeSetProfile(t, client, base, token, map[string]any{"stream": map[string]any{
		"first_ms": 20, "chunk_ms": 10, "chunks": 3, "input_tokens": 100, "output_tokens": 0,
	}})
	start = time.Now()
	oResp, oBody := smokeDo(t, client, "POST", base+"/v1/chat/completions",
		`{"model":"default","stream":true,"stream_options":{"include_usage":true}}`, map[string]string{"Content-Type": "application/json"})
	if oResp.StatusCode != 200 {
		t.Fatalf("openai status=%d body=%q", oResp.StatusCode, oBody)
	}
	checkStubHeaders(oResp)
	if elapsed := time.Since(start); elapsed < 40*time.Millisecond || elapsed > 3000*time.Millisecond {
		t.Fatalf("coarse OpenAI duration out of range: %v", elapsed)
	}
	oFrames := parseSSEFrames(string(oBody))
	if len(oFrames) < 7 {
		t.Fatalf("openai frames=%d body=%q", len(oFrames), oBody)
	}
	sawRole, content, sawFinish, sawUsage, sawDone := false, 0, false, false, false
	for _, f := range oFrames {
		if f.Data == "[DONE]" {
			sawDone = true
			continue
		}
		obj := jsonObj(t, f.Data)
		if _, ok := obj["stub"]; ok {
			t.Fatal("stub field leaked into OpenAI event")
		}
		choices, _ := obj["choices"].([]any)
		if len(choices) == 0 {
			if usage, ok := obj["usage"].(map[string]any); ok && usage["completion_tokens"].(float64) == 3 && usage["prompt_tokens"].(float64) == 100 {
				sawUsage = true
			}
			continue
		}
		c := choices[0].(map[string]any)
		d := c["delta"].(map[string]any)
		if d["role"] == "assistant" {
			sawRole = true
		}
		if _, ok := d["content"]; ok {
			content++
		}
		if c["finish_reason"] == "stop" {
			sawFinish = true
		}
	}
	if !sawRole || content != 3 || !sawFinish || !sawUsage || !sawDone {
		t.Fatalf("openai contract: role=%v content=%d finish=%v usage=%v done=%v", sawRole, content, sawFinish, sawUsage, sawDone)
	}

	// Ollama NDJSON.
	smokeSetProfile(t, client, base, token, map[string]any{"stream": map[string]any{"first_ms": 0, "chunk_ms": 5, "chunks": 2, "input_tokens": 10, "output_tokens": 0}})
	llResp, llBody := smokeDo(t, client, "POST", base+"/api/chat", `{"model":"default","stream":true}`, map[string]string{"Content-Type": "application/json"})
	if llResp.StatusCode != 200 {
		t.Fatalf("ollama status=%d", llResp.StatusCode)
	}
	llLines := strings.Split(strings.TrimSpace(string(llBody)), "\n")
	if len(llLines) != 3 {
		t.Fatalf("ollama lines=%d body=%q", len(llLines), llBody)
	}
	llFinal := jsonObj(t, llLines[2])
	if llFinal["done"] != true || llFinal["eval_count"].(float64) != 2 || llFinal["prompt_eval_count"].(float64) != 10 {
		t.Fatalf("ollama final=%v", llFinal)
	}

	// Generic SSE.
	gResp, gBody := smokeDo(t, client, "GET", base+"/generic/stream", "", nil)
	if gResp.StatusCode != 200 {
		t.Fatalf("generic status=%d", gResp.StatusCode)
	}
	gFrames := parseSSEFrames(string(gBody))
	if len(gFrames) != 2 || gFrames[0].Data != "chunk1" || gFrames[1].Data != "chunk2" {
		t.Fatalf("generic frames=%v", gFrames)
	}

	// Dograh init + exact chat path.
	smokeSetProfile(t, client, base, token, map[string]any{"stream": map[string]any{
		"first_ms": 0, "chunk_ms": 2, "chunks": 2, "input_tokens": 10, "output_tokens": 0,
	}})
	dResp, dBody := smokeDo(t, client, "POST", base+"/api/v1/public/embed/init", `{"token":"smoke"}`, map[string]string{"Content-Type": "application/json"})
	if dResp.StatusCode != 200 {
		t.Fatalf("dograh init: %d %s", dResp.StatusCode, dBody)
	}
	dInit := decodeMap(t, dBody)
	dToken := dInit["session_token"].(string)
	dChatResp, dChatBody := smokeDo(t, client, "POST", base+"/api/v1/public/embed/chat/"+dToken+"/messages/stream",
		`{"text":"hello","expected_revision":1}`, map[string]string{"Content-Type": "application/json"})
	if dChatResp.StatusCode != 200 {
		t.Fatalf("dograh chat: %d %s", dChatResp.StatusCode, dChatBody)
	}
	dFrames := parseSSEFrames(string(dChatBody))
	if len(dFrames) != 4 {
		t.Fatalf("dograh frames=%d %q", len(dFrames), dChatBody)
	}
	if jsonObj(t, dFrames[0].Data)["type"] != "session" || jsonObj(t, dFrames[3].Data)["type"] != "complete" {
		t.Fatalf("dograh events=%v", dFrames)
	}
	if jsonObj(t, dFrames[3].Data)["session"].(map[string]any)["revision"].(float64) != 2 {
		t.Fatalf("dograh revision=%s", dFrames[3].Data)
	}
	// Unknown Dograh session is 404.
	uResp, _ := smokeDo(t, client, "POST", base+"/api/v1/public/embed/chat/emb_unknown/messages/stream", `{"text":"x"}`, map[string]string{"Content-Type": "application/json"})
	if uResp.StatusCode != 404 {
		t.Fatalf("unknown dograh session = %d", uResp.StatusCode)
	}

	// Reconnect state machine.
	smokeSetProfile(t, client, base, token, map[string]any{"stream": map[string]any{"first_ms": 0}})
	r1, err := client.Get(base + "/api/events/stream?session=smoke-reconnect&events=5&every_ms=10&drop_after=2")
	if err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(r1.Body)
	f1, err := readSSEFrame(br)
	if err != nil || f1.ID != "1" || f1.Retry != "1000" {
		t.Fatalf("reconnect frame1=%+v err=%v", f1, err)
	}
	if _, err := readSSEFrame(br); err != nil {
		t.Fatalf("reconnect frame2: %v", err)
	}
	if _, err := readSSEFrame(br); err == nil {
		t.Fatal("first reconnect connection should break after drop_after=2")
	}
	_ = r1.Body.Close()
	req, _ := http.NewRequest("GET", base+"/api/events/stream?session=smoke-reconnect&events=5&every_ms=10&drop_after=2", nil)
	req.Header.Set("Last-Event-ID", "2")
	r2, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	br = bufio.NewReader(r2.Body)
	var ids []string
	for {
		f, err := readSSEFrame(br)
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("reconnect resumed read: %v", err)
		}
		ids = append(ids, f.ID)
	}
	_ = r2.Body.Close()
	if strings.Join(ids, ",") != "3,4,5" {
		t.Fatalf("reconnect resumed ids=%v", ids)
	}

	// Two-channel commands.
	smokeSetProfile(t, client, base, token, map[string]any{"stream": map[string]any{"command_reply_ms": 30}})
	cmdCtx, cmdCancel := context.WithCancel(context.Background())
	cmdReq, _ := http.NewRequestWithContext(cmdCtx, "GET", base+"/mcp/sse?session=smoke", nil)
	cmdResp, err := client.Do(cmdReq)
	if err != nil {
		t.Fatal(err)
	}
	cmdReader := bufio.NewReader(cmdResp.Body)
	ep, err := readSSEFrame(cmdReader)
	if err != nil || ep.Event != "endpoint" || ep.Data != "/mcp/messages/smoke" {
		t.Fatalf("commands endpoint=%+v err=%v", ep, err)
	}
	replyStart := time.Now()
	pResp, pBody := smokeDo(t, client, "POST", base+"/mcp/messages/smoke", `{"id":7,"method":"tools/call"}`, map[string]string{"Content-Type": "application/json"})
	if pResp.StatusCode != 202 || !strings.Contains(string(pBody), "\"accepted\":true") {
		t.Fatalf("command post: %d %s", pResp.StatusCode, pBody)
	}
	reply, err := readSSEFrame(cmdReader)
	if err != nil || reply.Event != "reply" {
		t.Fatalf("command reply=%+v err=%v", reply, err)
	}
	if elapsed := time.Since(replyStart); elapsed < 10*time.Millisecond || elapsed > 2000*time.Millisecond {
		t.Fatalf("coarse command reply out of range: %v", elapsed)
	}
	replyObj := jsonObj(t, reply.Data)
	if replyObj["id"].(float64) != 7 || replyObj["ok"] != true || replyObj["session"] != "smoke" {
		t.Fatalf("command reply body=%v", replyObj)
	}
	cmdCancel()
	_ = cmdResp.Body.Close()
	smokeWaitIdle(t, client, base, 5*time.Second)

	// Lightweight: 64 stream slots + 256 queued, host_guard normal, counters return to zero.
	smokeSetProfile(t, client, base, token, map[string]any{"stream": map[string]any{
		"capacity": map[string]any{
			"slots": 64, "queue_limit": 256, "queue_timeout_ms": 60000, "overload": "queue",
			"reject_status": 429, "reject_wait_ms": 0, "degrade_factor": 1, "degrade_cap_ms": 60000,
		},
		"first_ms": 3000, "chunk_ms": 0, "chunks": 1,
	}})
	baselineResp, baselineBody := smokeDo(t, client, "GET", base+"/__status", "", nil)
	if baselineResp.StatusCode != 200 {
		t.Fatalf("baseline status: %d", baselineResp.StatusCode)
	}
	baselineGuard := decodeMap(t, baselineBody)["host_guard"].(map[string]any)
	baselineGoroutines := int(baselineGuard["goroutines"].(float64))

	loadCtx, loadCancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	loadClient := &http.Client{Transport: &http.Transport{MaxIdleConnsPerHost: 0}}
	defer loadClient.CloseIdleConnections()
	const total = 320
	for i := 0; i < total; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req, _ := http.NewRequestWithContext(loadCtx, "GET", base+"/generic/stream", nil)
			resp, err := loadClient.Do(req)
			if err != nil {
				return
			}
			<-loadCtx.Done()
			_ = resp.Body.Close()
		}()
	}
	waitUntil(t, 15*time.Second, func() bool {
		r, b := smokeDo(t, client, "GET", base+"/__status", "", nil)
		if r.StatusCode != 200 {
			return false
		}
		st := decodeMap(t, b)
		classes := st["classes"].(map[string]any)
		stream := classes["stream"].(map[string]any)
		return int(stream["active"].(float64)) == 64 && int(stream["queued"].(float64)) == 256
	})
	_, statusBody := smokeDo(t, client, "GET", base+"/__status", "", nil)
	status := decodeMap(t, statusBody)
	guard := status["host_guard"].(map[string]any)
	if guard["status"] != "normal" {
		t.Fatalf("host_guard=%v", guard)
	}
	if int(guard["goroutines"].(float64)) > 1000 {
		t.Fatalf("goroutines=%v > 1000", guard["goroutines"])
	}
	if guard["rss_bytes"].(float64) > 134217728 {
		t.Fatalf("rss_bytes=%v > 128 MiB", guard["rss_bytes"])
	}
	loadCancel()
	wg.Wait()
	smokeWaitIdle(t, client, base, 10*time.Second)
	waitUntil(t, 10*time.Second, func() bool {
		_, b := smokeDo(t, client, "GET", base+"/__status", "", nil)
		g := int(decodeMap(t, b)["host_guard"].(map[string]any)["goroutines"].(float64))
		return g <= baselineGoroutines+10
	})
	smokeWaitIdle(t, client, base, 5*time.Second)
}

func smokeAuth(token string) map[string]string {
	return map[string]string{"Authorization": "Bearer " + token}
}

func smokeDo(t *testing.T, client *http.Client, method, url, body string, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	var rdr io.Reader
	if body != "" {
		rdr = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, url, rdr)
	if err != nil {
		t.Fatalf("request %s %s: %v", method, url, err)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read %s %s: %v", method, url, err)
	}
	return resp, b
}

func smokeSetProfile(t *testing.T, client *http.Client, base, token string, patch map[string]any) (map[string]any, map[string]any) {
	t.Helper()
	resp, body := smokeDo(t, client, "POST", base+"/__reset", "{\"profile\":\"defaults\"}", smokeAuth(token))
	if resp.StatusCode != 200 {
		t.Fatalf("reset before profile: %d %s", resp.StatusCode, body)
	}
	root := decodeMap(t, body)
	profile := root["profile"].(map[string]any)
	merged := smokeMerge(profile, patch).(map[string]any)
	mb, _ := json.Marshal(merged)
	resp, body = smokeDo(t, client, "PUT", base+"/__control", string(mb), map[string]string{
		"Authorization": "Bearer " + token,
		"Content-Type":  "application/json",
	})
	if resp.StatusCode != 200 {
		t.Fatalf("PUT profile: %d %s", resp.StatusCode, body)
	}
	return decodeMap(t, body), merged
}

func smokeMerge(base, patch any) any {
	pm, ok := patch.(map[string]any)
	if !ok {
		return patch
	}
	bm, ok := base.(map[string]any)
	if !ok {
		bm = map[string]any{}
	}
	out := map[string]any{}
	for k, v := range bm {
		out[k] = v
	}
	for k, v := range pm {
		out[k] = smokeMerge(out[k], v)
	}
	return out
}

func smokeWaitIdle(t *testing.T, client *http.Client, base string, timeout time.Duration) {
	t.Helper()
	waitUntil(t, timeout, func() bool {
		resp, b := smokeDo(t, client, "GET", base+"/__status", "", nil)
		if resp.StatusCode != 200 {
			return false
		}
		st := decodeMap(t, b)
		classes := st["classes"].(map[string]any)
		for _, cls := range []string{"http", "stream"} {
			c := classes[cls].(map[string]any)
			if int(c["active"].(float64)) != 0 || int(c["queued"].(float64)) != 0 {
				return false
			}
		}
		return true
	})
}

func waitUntil(t *testing.T, timeout time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("condition was not met before timeout")
}
