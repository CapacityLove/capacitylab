package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func TestConfigFailClosedAndProof(t *testing.T) {
	t.Setenv("LISTEN_ADDR", ":8080")
	t.Setenv("CONTROL_TOKEN", "")
	t.Setenv("HOST_PROOF", "")
	if _, err := ConfigFromEnv(); err == nil {
		t.Fatal("non-loopback listen without CONTROL_TOKEN must refuse to start")
	}
	t.Setenv("CONTROL_TOKEN", "secret")
	cfg, err := ConfigFromEnv()
	if err != nil {
		t.Fatalf("with token: %v", err)
	}
	if cfg.ControlToken != "secret" {
		t.Fatal("token not loaded")
	}
	t.Setenv("LISTEN_ADDR", "127.0.0.1:18080")
	t.Setenv("CONTROL_TOKEN", "")
	if _, err := ConfigFromEnv(); err != nil {
		t.Fatalf("loopback without token should start: %v", err)
	}
	t.Setenv("HOST_PROOF", "capacitylab-verify=a\ncapacitylab-verify=b")
	cfg, err = ConfigFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.HostProof != "capacitylab-verify=a\ncapacitylab-verify=b\n" {
		t.Fatalf("proof=%q", cfg.HostProof)
	}
	t.Setenv("HOST_PROOF", strings.Repeat("x", 4097))
	if _, err := ConfigFromEnv(); err == nil {
		t.Fatal("proof > 4 KiB must fail")
	}
	t.Setenv("HOST_PROOF", "")
	t.Setenv("STUB_HOST_GUARD_GOROUTINES", "7")
	t.Setenv("STUB_HOST_GUARD_RSS_BYTES", "12345")
	cfg, err = ConfigFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.GuardGoroutines != 7 || cfg.GuardRSSBytes != 12345 {
		t.Fatalf("guard env overrides: %+v", cfg)
	}
}

func TestStateIsProcessMemoryOnly(t *testing.T) {
	cfg := Config{ListenAddr: "127.0.0.1:0", ControlToken: "t", GuardGoroutines: 2000, GuardRSSBytes: 268435456}
	a := NewServer(cfg)
	a.profile.HTTP.DelayMs = 42
	a.revision = 7
	id := a.stateID
	// A new process has no persisted state: defaults, revision 1 and a new state_id.
	b := NewServer(cfg)
	if b.revision != 1 || b.profile.HTTP.DelayMs != 0 || b.stateID == id {
		t.Fatalf("restart did not reset state: rev=%d delay=%d state=%s", b.revision, b.profile.HTTP.DelayMs, b.stateID)
	}
}

func TestControlMergesReplacesResetsAuthBusy(t *testing.T) {
	const tok = "test-token"
	srv, ts := testServer(t, Config{ControlToken: tok, HostProof: "capacitylab-verify=one\ncapacitylab-verify=two"})
	_ = srv
	// proof + health + status are open
	resp, body := doReq(t, "GET", ts.URL+"/healthz", "", nil)
	mustStatus(t, resp, 200, body)
	if string(body) != "ok\n" {
		t.Fatalf("health body=%q", body)
	}
	resp, body = doReq(t, "GET", ts.URL+"/.well-known/capacitylab-verify.txt", "", nil)
	mustStatus(t, resp, 200, body)
	if string(body) != "capacitylab-verify=one\ncapacitylab-verify=two\n" {
		t.Fatalf("proof body=%q", body)
	}
	resp, body = doReq(t, "GET", ts.URL+"/__status", "", nil)
	mustStatus(t, resp, 200, body)
	st := decodeMap(t, body)
	if st["host_guard"].(map[string]any)["status"] != "normal" {
		t.Fatalf("guard=%v", st["host_guard"])
	}
	if int(st["host_guard"].(map[string]any)["thresholds"].(map[string]any)["goroutines"].(float64)) != 2000 {
		t.Fatal("default guard threshold")
	}

	// auth on every control/reset call including GET
	for _, method := range []string{"GET", "PUT", "PATCH"} {
		resp, body = doReq(t, method, ts.URL+"/__control", "{}", nil)
		mustStatus(t, resp, 401, body)
		resp, body = doReq(t, method, ts.URL+"/__control", "{}", authHeaders("wrong"))
		mustStatus(t, resp, 401, body)
	}
	resp, body = doReq(t, "POST", ts.URL+"/__reset", "", nil)
	mustStatus(t, resp, 401, body)

	resp, body = doReq(t, "GET", ts.URL+"/__control", "", authHeaders(tok))
	mustStatus(t, resp, 200, body)
	ctl := decodeMap(t, body)
	rev0 := int(ctl["revision"].(float64))
	id0 := ctl["state_id"].(string)
	if len(id0) != 36 || strings.Count(id0, "-") != 4 {
		t.Fatalf("state_id is not uuid: %q", id0)
	}

	// PATCH merge and null reset
	resp, body = doReq(t, "PATCH", ts.URL+"/__control", "{\"http\":{\"delay_ms\":25,\"error_ratio\":0.3},\"stream\":{\"chunks\":5}}", authHeaders(tok))
	mustStatus(t, resp, 200, body)
	c := decodeMap(t, body)
	if int(c["revision"].(float64)) != rev0+1 || c["state_id"] != id0 {
		t.Fatalf("revision/state changed unexpectedly: %v", c)
	}
	prof := c["profile"].(map[string]any)
	hp := prof["http"].(map[string]any)
	sp := prof["stream"].(map[string]any)
	if int(hp["delay_ms"].(float64)) != 25 || hp["error_ratio"].(float64) != 0.3 || int(sp["chunks"].(float64)) != 5 {
		t.Fatalf("patch merge fields wrong: %v %v", hp, sp)
	}
	resp, body = doReq(t, "PATCH", ts.URL+"/__control", "{\"http\":{\"delay_ms\":null},\"stream\":null}", authHeaders(tok))
	mustStatus(t, resp, 200, body)
	c = decodeMap(t, body)
	prof = c["profile"].(map[string]any)
	hp = prof["http"].(map[string]any)
	sp = prof["stream"].(map[string]any)
	if int(hp["delay_ms"].(float64)) != 0 || hp["error_ratio"].(float64) != 0.3 || int(sp["chunks"].(float64)) != 10 || sp["first_ms"].(float64) != 40 {
		t.Fatalf("null reset wrong: %v %v", hp, sp)
	}

	// validation / unknown / too large
	resp, body = doReq(t, "PATCH", ts.URL+"/__control", "{\"http\":{\"nope\":1}}", authHeaders(tok))
	mustStatus(t, resp, 400, body)
	resp, body = doReq(t, "PATCH", ts.URL+"/__control", "{\"http\":{\"error_ratio\":2}}", authHeaders(tok))
	mustStatus(t, resp, 400, body)
	resp, body = doReq(t, "PATCH", ts.URL+"/__control", "{\"stream\":{\"finish\":\"bad\"}}", authHeaders(tok))
	mustStatus(t, resp, 400, body)
	resp, body = doReq(t, "PATCH", ts.URL+"/__control", "{\"seed\":0}", authHeaders(tok))
	mustStatus(t, resp, 200, body)
	if decodeMap(t, body)["profile"].(map[string]any)["seed"].(float64) != 1 {
		t.Fatal("seed 0 should normalize to 1")
	}
	resp, body = doReq(t, "PUT", ts.URL+"/__control", "{\"http\":{\"delay_ms\":42}}", authHeaders(tok))
	mustStatus(t, resp, 200, body)
	c = decodeMap(t, body)
	prof = c["profile"].(map[string]any)
	hp = prof["http"].(map[string]any)
	sp = prof["stream"].(map[string]any)
	if int(hp["delay_ms"].(float64)) != 42 || hp["error_ratio"].(float64) != 0 || int(sp["chunks"].(float64)) != 10 {
		t.Fatalf("put replace wrong: %v %v", hp, sp)
	}
	large := "{\"http\":{\"delay_ms\":1}" + strings.Repeat(" ", 70*1024) + "}"
	resp, body = doReq(t, "PUT", ts.URL+"/__control", large, authHeaders(tok))
	mustStatus(t, resp, 413, body)

	// workload headers
	resp, body = doReq(t, "GET", ts.URL+"/api/work", "", nil)
	mustStatus(t, resp, 200, body)
	if resp.Header.Get("x-stub-revision") == "" || len(resp.Header.Get("x-stub-state-id")) != 36 {
		t.Fatalf("missing stub headers: %v", resp.Header)
	}

	// busy rejects mutation while a request is active
	resp, body = doReq(t, "PUT", ts.URL+"/__control", "{\"http\":{\"delay_ms\":200}}", authHeaders(tok))
	mustStatus(t, resp, 200, body)
	before := decodeMap(t, body)
	done := make(chan struct{})
	go func() {
		defer close(done)
		r, _ := http.Get(ts.URL + "/api/work")
		if r != nil {
			_ = r.Body.Close()
		}
	}()
	waitFor(t, 1000, func() bool {
		st := statusOf(t, ts.URL)
		a, _, _ := classStatusOf(st, "http")
		return a == 1
	})
	for _, method := range []string{"PATCH", "PUT"} {
		resp, body = doReq(t, method, ts.URL+"/__control", "{\"http\":{\"delay_ms\":1}}", authHeaders(tok))
		mustStatus(t, resp, 409, body)
		if !strings.Contains(string(body), "busy") {
			t.Fatalf("busy error body=%s", body)
		}
	}
	resp, body = doReq(t, "POST", ts.URL+"/__reset", "", authHeaders(tok))
	mustStatus(t, resp, 409, body)
	resp, body = doReq(t, "GET", ts.URL+"/__control", "", authHeaders(tok))
	mustStatus(t, resp, 200, body)
	still := decodeMap(t, body)
	if int(still["revision"].(float64)) != int(before["revision"].(float64)) || still["state_id"] != before["state_id"] {
		t.Fatalf("busy mutation changed state: before=%v after=%v", before, still)
	}
	<-done
	waitFor(t, 1000, func() bool {
		st := statusOf(t, ts.URL)
		a, _, _ := classStatusOf(st, "http")
		return a == 0
	})

	// empty reset: new state_id, same revision, elapsed reset, profile preserved
	resp, body = doReq(t, "GET", ts.URL+"/__control", "", authHeaders(tok))
	before = decodeMap(t, body)
	resp, body = doReq(t, "POST", ts.URL+"/__reset", "", authHeaders(tok))
	mustStatus(t, resp, 200, body)
	c = decodeMap(t, body)
	if c["state_id"] == before["state_id"] || int(c["revision"].(float64)) != int(before["revision"].(float64)) {
		t.Fatalf("empty reset contract: before=%v after=%v", before, c)
	}
	if int(c["profile"].(map[string]any)["http"].(map[string]any)["delay_ms"].(float64)) != 200 {
		t.Fatal("empty reset must keep profile")
	}
	st = statusOf(t, ts.URL)
	if st["elapsed_s"].(float64) > 1 {
		t.Fatalf("elapsed not reset: %v", st["elapsed_s"])
	}
	// defaults reset changes revision and profile
	resp, body = doReq(t, "POST", ts.URL+"/__reset", "{\"profile\":\"defaults\"}", authHeaders(tok))
	mustStatus(t, resp, 200, body)
	c = decodeMap(t, body)
	if int(c["revision"].(float64)) != int(before["revision"].(float64))+1 {
		t.Fatalf("defaults reset revision: before=%v after=%v", before, c)
	}
	if int(c["profile"].(map[string]any)["http"].(map[string]any)["delay_ms"].(float64)) != 0 {
		t.Fatal("defaults reset profile")
	}
	resp, body = doReq(t, "POST", ts.URL+"/__reset", "{\"profile\":\"bad\"}", authHeaders(tok))
	mustStatus(t, resp, 400, body)
}

func TestHostGuardHelperSticky(t *testing.T) {
	th := HostGuardThresholds{Goroutines: 100, RSSBytes: 1000}
	g := hostGuardState{}
	if got := evaluateHostGuard(&g, 50, 500, th); got != "normal" {
		t.Fatalf("normal=%s", got)
	}
	if got := evaluateHostGuard(&g, 101, 500, th); got != "warned" {
		t.Fatalf("goroutine breach=%s", got)
	}
	// sticky even when values drop
	if got := evaluateHostGuard(&g, 1, 1, th); got != "warned" {
		t.Fatalf("sticky=%s", got)
	}
	g2 := hostGuardState{}
	if got := evaluateHostGuard(&g2, 50, 1001, th); got != "warned" {
		t.Fatalf("rss breach=%s", got)
	}
}

func TestStatusThresholdsFromConfigAndProof404(t *testing.T) {
	_, ts := testServer(t, Config{ControlToken: "t", GuardGoroutines: 7, GuardRSSBytes: 12345})
	resp, body := doReq(t, "GET", ts.URL+"/__status", "", nil)
	mustStatus(t, resp, 200, body)
	st := decodeMap(t, body)
	th := st["host_guard"].(map[string]any)["thresholds"].(map[string]any)
	if int(th["goroutines"].(float64)) != 7 || int(th["rss_bytes"].(float64)) != 12345 {
		t.Fatalf("thresholds=%v", th)
	}
	resp, body = doReq(t, "GET", ts.URL+"/.well-known/capacitylab-verify.txt", "", nil)
	mustStatus(t, resp, 404, body)
}

func TestProfileSchemaRejectsWrongTypes(t *testing.T) {
	_, ts := testServer(t, Config{ControlToken: "t"})
	for _, body := range []string{
		"[]",
		"{\"http\":{\"delay_ms\":\"10\"}}",
		"{\"http\":{\"delay_ms\":1.5}}",
		"{\"stream\":{\"capacity\":{\"overload\":\"bad\"}}}",
		"{\"http\":{\"capacity\":{\"slots\":-1}}}",
		"{\"spike_window_ms\":-1}",
		"{\"stream\":{\"chunks\":0}}",
	} {
		resp, b := doReq(t, "PUT", ts.URL+"/__control", body, authHeaders("t"))
		if resp.StatusCode != 400 {
			t.Fatalf("body %s status=%d resp=%s", body, resp.StatusCode, b)
		}
	}
	// Defaults from GET expose all required fields
	resp, b := doReq(t, "GET", ts.URL+"/__control", "", authHeaders("t"))
	mustStatus(t, resp, 200, b)
	var parsed struct {
		Profile Profile `json:"profile"`
	}
	if err := json.Unmarshal(b, &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.Profile.HTTP.PayloadBaseBytes != 64 || parsed.Profile.Stream.CommandReplyMs != 0 || parsed.Profile.SpikeWindowMs != 500 {
		t.Fatalf("defaults wrong: %+v", parsed.Profile)
	}
}
