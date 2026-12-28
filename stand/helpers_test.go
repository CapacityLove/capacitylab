package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"
)

func testServer(t *testing.T, cfg Config) (*Server, *httptest.Server) {
	t.Helper()
	if cfg.ListenAddr == "" {
		cfg.ListenAddr = "127.0.0.1:0"
	}
	if cfg.GuardGoroutines == 0 {
		cfg.GuardGoroutines = 2000
	}
	if cfg.GuardRSSBytes == 0 {
		cfg.GuardRSSBytes = 268435456
	}
	s := NewServer(cfg)
	ts := httptest.NewServer(s)
	t.Cleanup(ts.Close)
	return s, ts
}

func doReq(t *testing.T, method, url string, body string, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	var rdr io.Reader
	if body != "" {
		rdr = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, url, rdr)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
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

func authHeaders(token string) map[string]string {
	return map[string]string{"Authorization": "Bearer " + token}
}

func mustStatus(t *testing.T, resp *http.Response, want int, body []byte) {
	t.Helper()
	if resp.StatusCode != want {
		t.Fatalf("status=%d want=%d body=%s", resp.StatusCode, want, body)
	}
}

func decodeMap(t *testing.T, b []byte) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatalf("decode %s: %v", b, err)
	}
	return m
}

func putProfile(t *testing.T, base, token string, profile map[string]any) {
	t.Helper()
	b, _ := json.Marshal(profile)
	resp, body := doReq(t, http.MethodPut, base+"/__control", string(b), authHeaders(token))
	mustStatus(t, resp, 200, body)
}

func resetDefaults(t *testing.T, base, token string) {
	t.Helper()
	resp, body := doReq(t, http.MethodPost, base+"/__reset", "{\"profile\":\"defaults\"}", authHeaders(token))
	mustStatus(t, resp, 200, body)
}

func statusOf(t *testing.T, base string) map[string]any {
	t.Helper()
	resp, body := doReq(t, http.MethodGet, base+"/__status", "", nil)
	mustStatus(t, resp, 200, body)
	return decodeMap(t, body)
}

func classStatusOf(st map[string]any, cls string) (active, queued, slots int) {
	classes := st["classes"].(map[string]any)
	c := classes[cls].(map[string]any)
	return int(c["active"].(float64)), int(c["queued"].(float64)), int(c["slots"].(float64))
}

func waitFor(t *testing.T, timeoutMs int, cond func() bool) {
	t.Helper()
	deadline := timeNowMs() + int64(timeoutMs)
	for timeNowMs() < deadline {
		if cond() {
			return
		}
		sleepMs(5)
	}
	t.Fatalf("condition not met within %d ms", timeoutMs)
}

func timeNowMs() int64 { return time.Now().UnixMilli() }
func sleepMs(ms int)   { time.Sleep(time.Duration(ms) * time.Millisecond) }

func runtimeStackN(buf []byte) int { return runtime.Stack(buf, true) }

var _ = bytes.NewReader
var _ = httptest.NewServer
