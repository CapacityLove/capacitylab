package main

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

type reqResult struct {
	status  int
	err     error
	body    string
	elapsed time.Duration
}

func timedGet(ctx context.Context, url string) reqResult {
	start := time.Now()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return reqResult{err: err, elapsed: time.Since(start)}
	}
	defer resp.Body.Close()
	b, rerr := io.ReadAll(resp.Body)
	return reqResult{status: resp.StatusCode, err: rerr, body: string(b), elapsed: time.Since(start)}
}

func TestQueueTimeoutRejectWaitAndBusy(t *testing.T) {
	_, ts := testServer(t, Config{ControlToken: "t"})
	putProfile(t, ts.URL, "t", map[string]any{
		"http": map[string]any{
			"capacity": map[string]any{
				"slots": 2, "queue_limit": 2, "queue_timeout_ms": 4000, "overload": "queue",
				"reject_status": 429, "reject_wait_ms": 200, "degrade_factor": 1, "degrade_cap_ms": 60000, "drop_after": 2,
			},
			"delay_ms": 300,
		},
	})
	const n = 5
	results := make([]reqResult, n)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			results[i] = timedGet(context.Background(), ts.URL+"/api/work")
		}(i)
	}
	close(start)
	maxQueued := 0
	sawActive := 0
	done := make(chan struct{})
	go func() {
		for {
			select {
			case <-done:
				return
			default:
			}
			st := statusOf(t, ts.URL)
			a, q, _ := classStatusOf(st, "http")
			if q > maxQueued {
				maxQueued = q
			}
			if a > sawActive {
				sawActive = a
			}
			sleepMs(5)
		}
	}()
	wg.Wait()
	close(done)
	if maxQueued > 2 || sawActive > 2 {
		t.Fatalf("queued max=%d active max=%d", maxQueued, sawActive)
	}
	if maxQueued < 1 {
		t.Fatalf("expected queued requests, maxQueued=%d", maxQueued)
	}
	okCount, rejectCount := 0, 0
	var rejectElapsed time.Duration
	for _, res := range results {
		if res.err != nil {
			t.Fatalf("unexpected err: %v", res.err)
		}
		if res.status == 200 {
			okCount++
		} else if res.status == 429 {
			rejectCount++
			rejectElapsed = res.elapsed
		}
	}
	if okCount != 4 || rejectCount != 1 {
		t.Fatalf("ok=%d reject=%d results=%+v", okCount, rejectCount, results)
	}
	if rejectElapsed < 150*time.Millisecond || rejectElapsed > 340*time.Millisecond {
		t.Fatalf("reject_wait elapsed=%v, want ~200ms", rejectElapsed)
	}
	st := statusOf(t, ts.URL)
	a, q, _ := classStatusOf(st, "http")
	if a != 0 || q != 0 {
		t.Fatalf("leaked counters active=%d queued=%d", a, q)
	}
}

func TestQueueTimeoutThenRejectWait(t *testing.T) {
	_, ts := testServer(t, Config{ControlToken: "t"})
	putProfile(t, ts.URL, "t", map[string]any{
		"http": map[string]any{
			"capacity": map[string]any{
				"slots": 1, "queue_limit": 4, "queue_timeout_ms": 150, "overload": "queue",
				"reject_status": 429, "reject_wait_ms": 120, "degrade_factor": 1, "degrade_cap_ms": 60000, "drop_after": 2,
			},
			"delay_ms": 500,
		},
	})
	firstDone := make(chan struct{})
	go func() {
		defer close(firstDone)
		_ = timedGet(context.Background(), ts.URL+"/api/work")
	}()
	waitFor(t, 1000, func() bool {
		a, _, _ := classStatusOf(statusOf(t, ts.URL), "http")
		return a == 1
	})
	res := timedGet(context.Background(), ts.URL+"/api/work")
	if res.err != nil || res.status != 429 {
		t.Fatalf("second result=%+v", res)
	}
	if res.elapsed < 230*time.Millisecond || res.elapsed > 420*time.Millisecond {
		t.Fatalf("timeout+reject_wait elapsed=%v want ~270ms", res.elapsed)
	}
	<-firstDone
}

func TestCancelFreesQueueAndActiveNoLeak(t *testing.T) {
	srv, ts := testServer(t, Config{ControlToken: "t"})
	putProfile(t, ts.URL, "t", map[string]any{
		"http": map[string]any{
			"capacity": map[string]any{
				"slots": 1, "queue_limit": 5, "queue_timeout_ms": 10000, "overload": "queue",
				"reject_status": 429, "reject_wait_ms": 0, "degrade_factor": 1, "degrade_cap_ms": 60000, "drop_after": 2,
			},
			"delay_ms": 500,
		},
	})
	baseGoroutines := runtime.NumGoroutine()
	_ = srv
	firstCtx, cancelFirst := context.WithCancel(context.Background())
	firstDone := make(chan reqResult, 1)
	go func() { firstDone <- timedGet(firstCtx, ts.URL+"/api/work") }()
	waitFor(t, 1000, func() bool {
		a, _, _ := classStatusOf(statusOf(t, ts.URL), "http")
		return a == 1
	})
	secondCtx, cancelSecond := context.WithCancel(context.Background())
	secondDone := make(chan reqResult, 1)
	go func() { secondDone <- timedGet(secondCtx, ts.URL+"/api/work") }()
	waitFor(t, 1000, func() bool {
		_, q, _ := classStatusOf(statusOf(t, ts.URL), "http")
		return q == 1
	})
	cancelSecond()
	select {
	case <-secondDone:
	case <-time.After(300 * time.Millisecond):
		t.Fatal("canceled queued request did not return")
	}
	waitFor(t, 1000, func() bool {
		_, q, _ := classStatusOf(statusOf(t, ts.URL), "http")
		return q == 0
	})
	cancelFirst()
	<-firstDone
	waitFor(t, 1000, func() bool {
		a, q, _ := classStatusOf(statusOf(t, ts.URL), "http")
		return a == 0 && q == 0
	})
	waitFor(t, 1500, func() bool {
		return runtime.NumGoroutine() <= baseGoroutines+15
	})
}

func TestDegradeScalingAndCap(t *testing.T) {
	_, ts := testServer(t, Config{ControlToken: "t"})
	putProfile(t, ts.URL, "t", map[string]any{
		"http": map[string]any{
			"capacity": map[string]any{
				"slots": 2, "queue_limit": 0, "queue_timeout_ms": 30000, "overload": "degrade",
				"reject_status": 429, "reject_wait_ms": 0, "degrade_factor": 1, "degrade_cap_ms": 300, "drop_after": 2,
			},
			"delay_ms": 100,
		},
	})
	const n = 6
	results := make([]reqResult, n)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			results[i] = timedGet(context.Background(), ts.URL+"/api/work")
		}(i)
	}
	close(start)
	wg.Wait()
	minD, maxD := time.Hour, time.Duration(0)
	for _, r := range results {
		if r.err != nil || r.status != 200 {
			t.Fatalf("degrade result=%+v", r)
		}
		if r.elapsed < minD {
			minD = r.elapsed
		}
		if r.elapsed > maxD {
			maxD = r.elapsed
		}
	}
	if maxD-minD < 100*time.Millisecond {
		t.Fatalf("degrade did not scale delays: min=%v max=%v", minD, maxD)
	}
	if maxD > 430*time.Millisecond {
		t.Fatalf("degrade exceeded cap tolerance: max=%v", maxD)
	}
	if got := scaledDelayMs(100, 1, 80); got != 80 {
		t.Fatalf("absolute cap failed: %v", got)
	}
	if got := scaledDelayMs(0, 100, 80); got != 0 {
		t.Fatalf("zero base must stay zero: %v", got)
	}
	if got := degradeFactorFor(Capacity{Slots: 2, Overload: "degrade", DegradeFactor: 1}, 4); got != 2 {
		t.Fatalf("factor=%v want2", got)
	}
	if got := degradeFactorFor(Capacity{Slots: 0, Overload: "degrade", DegradeFactor: 10}, 4); got != 1 {
		t.Fatalf("slots=0 factor=%v", got)
	}

	// cap is absolute
	putProfile(t, ts.URL, "t", map[string]any{
		"http": map[string]any{
			"capacity": map[string]any{
				"slots": 1, "queue_limit": 0, "queue_timeout_ms": 30000, "overload": "degrade",
				"reject_status": 429, "reject_wait_ms": 0, "degrade_factor": 10, "degrade_cap_ms": 50, "drop_after": 2,
			},
			"delay_ms": 200,
		},
	})
	start = make(chan struct{})
	var capWG sync.WaitGroup
	for i := 0; i < 2; i++ {
		capWG.Add(1)
		go func(i int) {
			defer capWG.Done()
			<-start
			results[i] = timedGet(context.Background(), ts.URL+"/api/work")
		}(i)
	}
	close(start)
	capWG.Wait()
	for i := 0; i < 2; i++ {
		if results[i].elapsed > 160*time.Millisecond {
			t.Fatalf("absolute degrade cap broken: %v", results[i].elapsed)
		}
	}
}

func TestSlotsZeroDisablesOverloadAndDropHTTP(t *testing.T) {
	_, ts := testServer(t, Config{ControlToken: "t"})
	putProfile(t, ts.URL, "t", map[string]any{
		"http": map[string]any{
			"capacity": map[string]any{
				"slots": 0, "queue_limit": 0, "queue_timeout_ms": 30000, "overload": "reject",
				"reject_status": 429, "reject_wait_ms": 0, "degrade_factor": 10, "degrade_cap_ms": 1, "drop_after": 0,
			},
			"delay_ms": 0,
		},
	})
	const n = 10
	start := make(chan struct{})
	results := make([]reqResult, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			results[i] = timedGet(context.Background(), ts.URL+"/api/work")
		}(i)
	}
	close(start)
	wg.Wait()
	for _, r := range results {
		if r.err != nil || r.status != 200 {
			t.Fatalf("slots=0 request failed: %+v", r)
		}
	}
	st := statusOf(t, ts.URL)
	if st["synthetic_saturated"].(map[string]any)["http"] != false {
		t.Fatalf("slots=0 must not be saturated: %v", st)
	}

	// HTTP overload=drop with body_chunks=4 drop_after=2
	putProfile(t, ts.URL, "t", map[string]any{
		"http": map[string]any{
			"capacity": map[string]any{
				"slots": 1, "queue_limit": 0, "queue_timeout_ms": 30000, "overload": "drop",
				"reject_status": 429, "reject_wait_ms": 0, "degrade_factor": 1, "degrade_cap_ms": 60000, "drop_after": 2,
			},
			"delay_ms": 80, "body_chunks": 4, "body_ms": 20,
		},
	})
	start = make(chan struct{})
	var broken, full int
	var mu sync.Mutex
	var wg2 sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg2.Add(1)
		go func() {
			defer wg2.Done()
			<-start
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			req, _ := http.NewRequestWithContext(ctx, "GET", ts.URL+"/api/work", nil)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				mu.Lock()
				broken++
				mu.Unlock()
				return
			}
			b, rerr := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			mu.Lock()
			if rerr != nil || resp.StatusCode != 200 || len(b) != len("{\"ok\":true}") {
				broken++
			} else {
				full++
			}
			mu.Unlock()
		}()
	}
	close(start)
	wg2.Wait()
	if full != 1 || broken != 1 {
		t.Fatalf("HTTP drop expected one full and one broken, got full=%d broken=%d", full, broken)
	}
	waitFor(t, 1000, func() bool {
		a, q, _ := classStatusOf(statusOf(t, ts.URL), "http")
		return a == 0 && q == 0
	})
}

func readAllStream(ctx context.Context, url, body string) (status int, data string, err error) {
	req, _ := http.NewRequestWithContext(ctx, "POST", url, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, derr := http.DefaultClient.Do(req)
	if derr != nil {
		return 0, "", derr
	}
	defer resp.Body.Close()
	b, rerr := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b), rerr
}

func TestStreamOverloadDropAndDegrade(t *testing.T) {
	_, ts := testServer(t, Config{ControlToken: "t"})
	// overload=drop with stream.drop_after=0: overflowing stream closes before any output,
	// while the request holding the slot completes normally.
	putProfile(t, ts.URL, "t", map[string]any{
		"stream": map[string]any{
			"capacity": map[string]any{
				"slots": 1, "queue_limit": 0, "queue_timeout_ms": 30000, "overload": "drop",
				"reject_status": 429, "reject_wait_ms": 0, "degrade_factor": 1, "degrade_cap_ms": 60000,
			},
			"first_ms": 0, "chunk_ms": 40, "chunks": 4, "drop_after": 0,
		},
	})
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	firstCh := make(chan struct {
		status int
		data   string
		err    error
	}, 1)
	go func() {
		st, d, e := readAllStream(ctx, ts.URL+"/v1/chat/completions", "{\"model\":\"default\",\"stream\":true,\"stream_options\":{\"include_usage\":true}}")
		firstCh <- struct {
			status int
			data   string
			err    error
		}{st, d, e}
	}()
	waitFor(t, 1000, func() bool {
		a, _, _ := classStatusOf(statusOf(t, ts.URL), "stream")
		return a == 1
	})
	st2, d2, e2 := readAllStream(ctx, ts.URL+"/v1/chat/completions", "{\"model\":\"default\",\"stream\":true}")
	first := <-firstCh
	if first.err != nil || first.status != 200 || !strings.Contains(first.data, "[DONE]") {
		t.Fatalf("first stream should complete: %+v", first)
	}
	if st2 != 0 && st2 != 200 {
		t.Fatalf("drop status=%d", st2)
	}
	if strings.Contains(d2, "[DONE]") || strings.Contains(d2, "content") {
		t.Fatalf("overflow drop must close before first output: data=%q err=%v", d2, e2)
	}
	waitFor(t, 1000, func() bool {
		a, q, _ := classStatusOf(statusOf(t, ts.URL), "stream")
		return a == 0 && q == 0
	})

	// stream.drop_after=2 on its own drops a stream after two output events.
	putProfile(t, ts.URL, "t", map[string]any{
		"stream": map[string]any{
			"first_ms": 0, "chunk_ms": 30, "chunks": 5, "drop_after": 2,
		},
	})
	st3, d3, e3 := readAllStream(ctx, ts.URL+"/v1/chat/completions", "{\"model\":\"default\",\"stream\":true}")
	if st3 != 200 || e3 == nil || strings.Contains(d3, "[DONE]") {
		t.Fatalf("drop_after=2 should break stream: status=%d err=%v data=%q", st3, e3, d3)
	}
	if strings.Count(d3, "\"content\"") != 2 {
		t.Fatalf("drop_after=2 should produce two output events: %q", d3)
	}
	waitFor(t, 1000, func() bool {
		a, q, _ := classStatusOf(statusOf(t, ts.URL), "stream")
		return a == 0 && q == 0
	})

	// stream degrade: factor grows and delay caps; base zero stays zero
	putProfile(t, ts.URL, "t", map[string]any{
		"stream": map[string]any{
			"capacity": map[string]any{
				"slots": 1, "queue_limit": 0, "queue_timeout_ms": 30000, "overload": "degrade",
				"reject_status": 429, "reject_wait_ms": 0, "degrade_factor": 2, "degrade_cap_ms": 60,
			},
			"first_ms": 40, "chunk_ms": 20, "chunks": 4,
		},
	})
	start := time.Now()
	// one request yields baseline-ish delay; concurrent overload produces cap
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctx2, cancel2 := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel2()
			st, d, err := readAllStream(ctx2, ts.URL+"/v1/chat/completions", "{\"model\":\"default\",\"stream\":true}")
			if err != nil || st != 200 || !strings.Contains(d, "[DONE]") {
				errs <- &testError{msg: "degrade stream failed"}
			}
		}()
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatal(e)
	}
	if time.Since(start) > 1200*time.Millisecond {
		t.Fatalf("degrade stream too slow: %v", time.Since(start))
	}
	if got := scaledDelayMs(0, 50, 60); got != 0 {
		t.Fatalf("stream zero base should stay zero: %v", got)
	}
}

type testError struct{ msg string }

func (e *testError) Error() string { return e.msg }

func TestHostGuardLightweight64Slots256Queued(t *testing.T) {
	_, ts := testServer(t, Config{ControlToken: "t"})
	putProfile(t, ts.URL, "t", map[string]any{
		"stream": map[string]any{
			"capacity": map[string]any{
				"slots": 64, "queue_limit": 256, "queue_timeout_ms": 60000, "overload": "queue",
				"reject_status": 429, "reject_wait_ms": 0, "degrade_factor": 1, "degrade_cap_ms": 60000,
			},
			"first_ms": 3000, "chunk_ms": 0, "chunks": 1,
		},
	})
	base := statusOf(t, ts.URL)["host_guard"].(map[string]any)["goroutines"].(float64)
	// Raw sockets keep the measuring process's client goroutine count out of the
	// server's host_guard sample, matching a remote load generator in production.
	u := strings.TrimPrefix(ts.URL, "http://")
	const total = 320
	conns := make([]net.Conn, 0, total)
	closeAll := func() {
		for _, c := range conns {
			_ = c.Close()
		}
	}
	defer closeAll()
	reqBytes := []byte("GET /generic/stream HTTP/1.1\r\nHost: stand\r\nConnection: keep-alive\r\n\r\n")
	for i := 0; i < total; i++ {
		c, err := net.DialTimeout("tcp", u, 2*time.Second)
		if err != nil {
			t.Fatalf("dial %d: %v", i, err)
		}
		if _, err := c.Write(reqBytes); err != nil {
			t.Fatalf("write %d: %v", i, err)
		}
		conns = append(conns, c)
	}
	waitFor(t, 5000, func() bool {
		st := statusOf(t, ts.URL)
		a, q, _ := classStatusOf(st, "stream")
		return a == 64 && q == 256
	})
	st := statusOf(t, ts.URL)
	hg := st["host_guard"].(map[string]any)
	if hg["status"] != "normal" {
		t.Fatalf("host_guard=%v", hg)
	}
	if int(hg["goroutines"].(float64)) > 1000 {
		t.Fatalf("goroutines=%v > 1000", hg["goroutines"])
	}
	if hg["rss_bytes"].(float64) > 134217728 {
		t.Fatalf("rss=%v > 128MiB", hg["rss_bytes"])
	}
	if st["synthetic_saturated"].(map[string]any)["stream"] != true {
		t.Fatalf("expected stream saturated: %v", st)
	}
	closeAll()
	conns = nil
	waitFor(t, 3000, func() bool {
		a, q, _ := classStatusOf(statusOf(t, ts.URL), "stream")
		return a == 0 && q == 0
	})
	waitFor(t, 2000, func() bool {
		g := statusOf(t, ts.URL)["host_guard"].(map[string]any)["goroutines"].(float64)
		return g <= base+20
	})
}

var _ = bufio.NewReader
