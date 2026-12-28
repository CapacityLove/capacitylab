package main

import (
	"bufio"
	"context"
	"io"
	"math"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestTimeModifiersAndRNG(t *testing.T) {
	p := DefaultProfile()
	p.HTTP.DelayMs = 20
	p.DriftMsPerSec = 2
	if got := timeAdjustedMs(20, 30, p); math.Abs(got-80) > 1e-9 {
		t.Fatalf("drift=%v want80", got)
	}
	p = DefaultProfile()
	p.HTTP.DelayMs = 20
	p.ChangepointAfterS = 30
	p.ChangepointDeltaMs = 300
	if got := timeAdjustedMs(20, 29.9, p); got != 20 {
		t.Fatalf("before changepoint=%v", got)
	}
	if got := timeAdjustedMs(20, 30, p); got != 320 {
		t.Fatalf("after changepoint=%v", got)
	}
	p = DefaultProfile()
	p.HTTP.DelayMs = 20
	p.SpikePeriodS = 20
	p.SpikeMs = 400
	p.SpikeWindowMs = 500
	if got := timeAdjustedMs(20, 0.4, p); got != 420 {
		t.Fatalf("spike in window=%v", got)
	}
	if got := timeAdjustedMs(20, 0.6, p); got != 20 {
		t.Fatalf("outside spike window=%v", got)
	}
	if got := timeAdjustedMs(20, 20.4, p); got != 420 {
		t.Fatalf("wrapped spike in window=%v", got)
	}

	a := newPRNG(7, classHTTP, 3)
	b := newPRNG(7, classHTTP, 3)
	for i := 0; i < 10; i++ {
		if a.Uint64() != b.Uint64() {
			t.Fatal("same seed/class/ordinal must be deterministic")
		}
	}
	c := newPRNG(7, classStream, 3)
	d := newPRNG(7, classHTTP, 3)
	if c.Uint64() == d.Uint64() {
		t.Fatal("class bit must change sequence")
	}
	for i := 0; i < 100; i++ {
		j := a.Jitter(5)
		if j < -5 || j > 5 {
			t.Fatalf("jitter out of bounds: %d", j)
		}
	}
}

func TestHTTPBodyCachePayloadErrorHang(t *testing.T) {
	_, ts := testServer(t, Config{ControlToken: "t"})
	// body chunks + body_ms
	putProfile(t, ts.URL, "t", map[string]any{
		"http": map[string]any{"delay_ms": 0, "body_chunks": 3, "body_ms": 25},
	})
	start := time.Now()
	resp, body := doReq(t, "GET", ts.URL+"/api/work", "", nil)
	mustStatus(t, resp, 200, body)
	if string(body) != "{\"ok\":true}" {
		t.Fatalf("body=%q", body)
	}
	if elapsed := time.Since(start); elapsed < 40*time.Millisecond {
		t.Fatalf("body_ms not applied: %v", elapsed)
	}

	// cache share
	putProfile(t, ts.URL, "t", map[string]any{"http": map[string]any{"cache_share": 1}})
	resp, body = doReq(t, "GET", ts.URL+"/api/cache", "", nil)
	mustStatus(t, resp, 200, body)
	if resp.Header.Get("x-cache") != "HIT" || resp.Header.Get("age") != "30" {
		t.Fatalf("cache headers=%v", resp.Header)
	}
	putProfile(t, ts.URL, "t", map[string]any{"http": map[string]any{"cache_share": 0}})
	resp, body = doReq(t, "GET", ts.URL+"/api/cache", "", nil)
	mustStatus(t, resp, 200, body)
	if resp.Header.Get("x-cache") != "MISS" || resp.Header.Get("age") != "" {
		t.Fatalf("cache miss headers=%v", resp.Header)
	}

	// payload changes after N completed requests
	putProfile(t, ts.URL, "t", map[string]any{"http": map[string]any{
		"payload_base_bytes": 10, "payload_after_requests": 3, "payload_change_ratio": 3,
	}})
	for i := 0; i < 3; i++ {
		resp, body = doReq(t, "GET", ts.URL+"/api/payload", "", nil)
		mustStatus(t, resp, 200, body)
		if len(body) != 10 {
			t.Fatalf("request %d size=%d want10", i, len(body))
		}
	}
	resp, body = doReq(t, "GET", ts.URL+"/api/payload", "", nil)
	mustStatus(t, resp, 200, body)
	if len(body) != 30 {
		t.Fatalf("after threshold size=%d want30", len(body))
	}

	// error_after_s and error_delay_ms
	putProfile(t, ts.URL, "t", map[string]any{"http": map[string]any{
		"delay_ms": 0, "error_ratio": 1, "error_status": 503, "error_delay_ms": 0, "error_after_s": 0.3,
	}})
	resp, body = doReq(t, "GET", ts.URL+"/api/work", "", nil)
	mustStatus(t, resp, 200, body)
	sleepMs(350)
	resp, body = doReq(t, "GET", ts.URL+"/api/work", "", nil)
	mustStatus(t, resp, 503, body)
	putProfile(t, ts.URL, "t", map[string]any{"http": map[string]any{
		"delay_ms": 0, "error_ratio": 1, "error_status": 503, "error_delay_ms": 80,
	}})
	start = time.Now()
	resp, body = doReq(t, "GET", ts.URL+"/api/work", "", nil)
	mustStatus(t, resp, 503, body)
	if time.Since(start) < 60*time.Millisecond {
		t.Fatalf("error_delay not applied: %v", time.Since(start))
	}

	// hang cancels on client timeout and releases active counter
	putProfile(t, ts.URL, "t", map[string]any{"http": map[string]any{
		"delay_ms": 0, "hang_ratio": 1, "hang_ms": 1000, "error_status": 503,
	}})
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", ts.URL+"/api/work", nil)
	start = time.Now()
	_, err := http.DefaultClient.Do(req)
	if err == nil {
		t.Fatal("expected timeout error")
	}
	if time.Since(start) > 500*time.Millisecond {
		t.Fatalf("hang did not cancel promptly: %v", time.Since(start))
	}
	waitFor(t, 1000, func() bool {
		a, q, _ := classStatusOf(statusOf(t, ts.URL), "http")
		return a == 0 && q == 0
	})

	// bimodal modes
	putProfile(t, ts.URL, "t", map[string]any{"http": map[string]any{
		"delay_ms": 0, "bimodal_share": 1, "bimodal_fast_ms": 5, "bimodal_slow_ms": 120,
	}})
	start = time.Now()
	resp, body = doReq(t, "GET", ts.URL+"/api/work", "", nil)
	mustStatus(t, resp, 200, body)
	if time.Since(start) < 90*time.Millisecond {
		t.Fatalf("bimodal slow not applied: %v", time.Since(start))
	}
	putProfile(t, ts.URL, "t", map[string]any{"http": map[string]any{
		"delay_ms": 0, "bimodal_share": 0, "bimodal_fast_ms": 5, "bimodal_slow_ms": 120,
	}})
	start = time.Now()
	resp, body = doReq(t, "GET", ts.URL+"/api/work", "", nil)
	mustStatus(t, resp, 200, body)
	if time.Since(start) > 90*time.Millisecond {
		t.Fatalf("bimodal=0 used slow: %v", time.Since(start))
	}
}

func TestHTTPCloseConnectionHeaderHTTP11(t *testing.T) {
	_, ts := testServer(t, Config{ControlToken: "t"})
	putProfile(t, ts.URL, "t", map[string]any{"http": map[string]any{"close_connection": true}})
	addr := strings.TrimPrefix(ts.URL, "http://")
	c, err := net.DialTimeout("tcp", addr, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_, _ = io.WriteString(c, "GET /api/work HTTP/1.1\r\nHost: stand\r\nConnection: keep-alive\r\n\r\n")
	rd := bufio.NewReader(c)
	statusLine, err := rd.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(statusLine, "200") {
		t.Fatalf("status=%q", statusLine)
	}
	headers := ""
	for {
		line, err := rd.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if line == "\r\n" || line == "\n" {
			break
		}
		headers += strings.ToLower(line)
	}
	if !strings.Contains(headers, "connection: close") {
		t.Fatalf("missing Connection: close in %q", headers)
	}
}
