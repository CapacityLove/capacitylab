package job

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/stop"
)

const token = "test-run-token"

// worker — фейковый Worker: ответы /job по очереди, принятые результаты.
type worker struct {
	mu      sync.Mutex
	job     []int
	put     []int // статусы PUT /result по очереди; пусто — всегда 200
	results []result
	srv     *httptest.Server
}

type result struct {
	code, reason string
	body         map[string]any
}

func next(q *[]int) int {
	s := (*q)[0]
	if len(*q) > 1 {
		*q = (*q)[1:]
	}
	return s
}

func newWorker(t *testing.T, job []int) *worker {
	w := &worker{job: job}
	w.srv = httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		w.mu.Lock()
		defer w.mu.Unlock()
		if r.Header.Get("Authorization") != "Bearer "+token {
			rw.WriteHeader(401)
			return
		}
		switch {
		case r.Method == "GET" && strings.HasSuffix(r.URL.Path, "/job"):
			s := next(&w.job)
			rw.WriteHeader(s)
			if s == 200 {
				io.WriteString(rw, `{"run_id":"r1","spec":{},"secrets":{}}`)
			}
		case r.Method == "PUT" && strings.HasSuffix(r.URL.Path, "/result"):
			if len(w.put) > 0 {
				if s := next(&w.put); s != 200 {
					rw.WriteHeader(s)
					return
				}
			}
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				rw.WriteHeader(400)
				return
			}
			w.results = append(w.results, result{r.Header.Get("X-Capacitylab-Exit-Code"), r.Header.Get("X-Capacitylab-Error"), body})
			io.WriteString(rw, `{"ok":true}`)
		default:
			rw.WriteHeader(404)
		}
	}))
	t.Cleanup(w.srv.Close)
	return w
}

// fakeClock — часы, которые двигает только Sleep: ожидание старта проходит мгновенно.
type fakeClock struct{ now time.Time }

func client(w *worker) (*Client, *fakeClock) {
	cfg := Config{JobURL: w.srv.URL + "/runs/r1/job", ResultURL: w.srv.URL + "/runs/r1/result", RunToken: token, MaxSeconds: 60}
	clk := &fakeClock{now: time.Unix(1_700_000_000, 0)}
	c := New(cfg)
	c.Now = func() time.Time { return clk.now }
	c.Sleep = func(ctx context.Context, d time.Duration) error { clk.now = clk.now.Add(d); return ctx.Err() }
	return c, clk
}

func TestFromEnv(t *testing.T) {
	env := map[string]string{"JOB_URL": "j", "RESULT_URL": "r", "RUN_TOKEN": "t", "MAX_SECONDS": "90"}
	c, err := FromEnv(func(k string) string { return env[k] })
	if err != nil || c.MaxSeconds != 90 {
		t.Fatalf("%+v %v", c, err)
	}
	start := time.Unix(100, 0)
	if !c.Deadline(start).Equal(start.Add(90 * time.Second)) {
		t.Fatal("deadline")
	}
	env["MAX_SECONDS"] = "0"
	if _, err := FromEnv(func(k string) string { return env[k] }); err == nil {
		t.Fatal("MAX_SECONDS 0 accepted")
	}
	env["MAX_SECONDS"], env["RUN_TOKEN"] = "90", ""
	if _, err := FromEnv(func(k string) string { return env[k] }); err == nil || strings.Contains(err.Error(), "t\"") {
		t.Fatal("missing token accepted")
	}
}

func TestClaim(t *testing.T) {
	w := newWorker(t, []int{503, 200})
	c, _ := client(w)
	body, err := c.Claim(context.Background())
	if err != nil || !strings.Contains(string(body), `"run_id":"r1"`) {
		t.Fatalf("%s %v", body, err)
	}
}

func TestClaimRefusedIsNotRetried(t *testing.T) {
	w := newWorker(t, []int{410, 200})
	c, _ := client(w)
	if _, err := c.Claim(context.Background()); !errors.Is(err, ErrNotGranted) {
		t.Fatalf("%v", err)
	}
}

func TestClaimGivesUpAfterRetries(t *testing.T) {
	w := newWorker(t, []int{502})
	c, _ := client(w)
	// Worker так и не ответил: это сбой (выход 1), а не отказ в задании.
	if _, err := c.Claim(context.Background()); err == nil || errors.Is(err, ErrNotGranted) {
		t.Fatalf("%v", err)
	}
}

func TestSendSummaryReasonIsSanitized(t *testing.T) {
	w := newWorker(t, []int{200})
	c, _ := client(w)
	if err := c.SendSummary(context.Background(), []byte(`{"schema":"capacitylab.summary/2"}`), Aborted, "boom\n\"x\"<y>"+strings.Repeat("a", 400)); err != nil {
		t.Fatal(err)
	}
	r := w.results[0]
	if r.code != "1" || len(r.reason) != 300 || !strings.HasPrefix(r.reason, "boomxy") {
		t.Fatalf("%+v", r)
	}
}

// loadRun — прогон с частотой rate до MAX_SECONDS: каждый запрос к цели получает исход из target,
// детектор target_stop решает, останавливаться ли; сводка уходит в фейковый Worker. Время — подставное.
func loadRun(t *testing.T, rate float64, target func(at time.Duration) (stop.Result, time.Duration)) result {
	t.Helper()
	w := newWorker(t, []int{200})
	c, clk := client(w)
	ctx := context.Background()
	if _, err := c.Claim(ctx); err != nil {
		t.Fatal(err)
	}
	start := clk.now
	deadline := c.Config.Deadline(start)
	d := stop.New()
	step := time.Duration(float64(time.Second) / rate)
	var reason stop.Reason
	for at := time.Duration(0); start.Add(at).Before(deadline) && reason == stop.None; at += step {
		r, lat := target(at)
		reason = d.Observe("203.0.113.7:443", r, start.Add(at), start.Add(at+lat))
	}
	summary := map[string]any{"schema": "capacitylab.summary/2"}
	outcome := Completed
	if reason != stop.None {
		summary["target_stop"] = map[string]string{"reason": string(reason)}
		outcome = SelfStop
	}
	body, _ := json.Marshal(summary)
	if err := c.SendSummary(ctx, body, outcome, ""); err != nil {
		t.Fatal(err)
	}
	return w.results[0]
}

func targetStop(r result) string {
	ts, _ := r.body["target_stop"].(map[string]any)
	s, _ := ts["reason"].(string)
	return s
}

func dead(time.Duration) (stop.Result, time.Duration) { return stop.NoAnswer, time.Millisecond }

func TestDeadAddressStopsRun(t *testing.T) {
	for _, rate := range []float64{300, 0.5} {
		r := loadRun(t, rate, dead)
		if r.code != "99" || targetStop(r) != "no_response" {
			t.Fatalf("rate %v: %+v", rate, r)
		}
	}
}

func TestBlipDoesNotStopRun(t *testing.T) {
	r := loadRun(t, 300, func(at time.Duration) (stop.Result, time.Duration) {
		if at >= 5*time.Second && at < 5*time.Second+30*time.Millisecond {
			return stop.NoAnswer, time.Millisecond
		}
		return stop.Answered, 20 * time.Millisecond
	})
	if r.code != "0" || targetStop(r) != "" {
		t.Fatalf("%+v", r)
	}
}

func TestSummaryConflictOnRetryMeansDelivered(t *testing.T) {
	w := newWorker(t, []int{200})
	w.put = []int{503, 409}
	c, _ := client(w)
	if err := c.SendSummary(context.Background(), []byte(`{}`), Completed, ""); err != nil {
		t.Fatal(err)
	}
	w2 := newWorker(t, []int{200})
	w2.put = []int{409}
	c2, _ := client(w2)
	if err := c2.SendSummary(context.Background(), []byte(`{}`), Completed, ""); err == nil {
		t.Fatal("409 on the first attempt must fail")
	}
}

func TestClaimNetworkErrorIsNotRefusal(t *testing.T) {
	w := newWorker(t, []int{200})
	c, _ := client(w)
	c.Config.JobURL = "http://capacitylab-no-such-host.invalid/runs/r1/job"
	_, err := c.Claim(context.Background())
	if err == nil || errors.Is(err, ErrNotGranted) {
		t.Fatalf("%v", err)
	}
	c.Config.JobURL = "::bad url"
	if _, err := c.Claim(context.Background()); err == nil || errors.Is(err, ErrNotGranted) {
		t.Fatalf("%v", err)
	}
}

func noLoad(context.Context, []byte, Control) ([]byte, Outcome, string) {
	panic("load must not run")
}

func TestRunExitCodes(t *testing.T) {
	logf := func(s string) {
		if strings.Contains(s, token) {
			panic("token in log")
		}
	}
	// Отказ в задании — выход 0 без нагрузки.
	w := newWorker(t, []int{410})
	c, _ := client(w)
	if code := c.Run(context.Background(), noLoad, logf); code != ExitOK {
		t.Fatalf("refused job: %d", code)
	}
	// Неверный адрес задания — поломка, выход 1.
	c.Config.JobURL = "::bad url"
	if code := c.Run(context.Background(), noLoad, logf); code != ExitFailed {
		t.Fatalf("bad url: %d", code)
	}
	// Сводка не принята — выход 1.
	w = newWorker(t, []int{200})
	w.put = []int{400}
	c, _ = client(w)
	ok := func(context.Context, []byte, Control) ([]byte, Outcome, string) { return []byte(`{}`), Completed, "" }
	if code := c.Run(context.Background(), ok, logf); code != ExitFailed {
		t.Fatalf("rejected summary: %d", code)
	}
}

func TestRunSelfStopReachesWorker(t *testing.T) {
	w := newWorker(t, []int{200})
	c, _ := client(w)
	selfStop := func(_ context.Context, job []byte, _ Control) ([]byte, Outcome, string) {
		if !strings.Contains(string(job), `"run_id":"r1"`) {
			t.Errorf("job %s", job)
		}
		return []byte(`{"schema":"capacitylab.summary/2","target_stop":{"reason":"no_response"}}`), SelfStop, ""
	}
	if code := c.Run(context.Background(), selfStop, func(string) {}); code != ExitOK {
		t.Fatalf("exit %d", code)
	}
	if len(w.results) != 1 || w.results[0].code != "99" || targetStop(w.results[0]) != "no_response" {
		t.Fatalf("%+v", w.results)
	}
}

func TestRunEnforcesMaxSeconds(t *testing.T) {
	w := newWorker(t, []int{200})
	c, _ := client(w)
	c.Config.MaxSeconds = 1
	start := time.Now()
	hang := func(ctx context.Context, _ []byte, _ Control) ([]byte, Outcome, string) {
		<-ctx.Done()
		return []byte(`{"schema":"capacitylab.summary/2"}`), Completed, ""
	}
	if code := c.Run(context.Background(), hang, func(string) {}); code != ExitOK {
		t.Fatalf("exit %d", code)
	}
	if took := time.Since(start); took < time.Second || took > 3*time.Second {
		t.Fatalf("took %v", took)
	}
	if len(w.results) != 1 {
		t.Fatal("summary after deadline not sent")
	}
}

func TestSlowTargetDoesNotStopRun(t *testing.T) {
	r := loadRun(t, 300, func(time.Duration) (stop.Result, time.Duration) { return stop.Answered, 20 * time.Second })
	if r.code != "0" || targetStop(r) != "" {
		t.Fatalf("%+v", r)
	}
}

func TestProgressURL(t *testing.T) {
	env := map[string]string{"JOB_URL": "j", "RESULT_URL": "https://e.test/runs/r1/result", "RUN_TOKEN": "t", "MAX_SECONDS": "90"}
	c, err := FromEnv(func(k string) string { return env[k] })
	if err != nil || c.ProgressURL != "https://e.test/runs/r1/progress" {
		t.Fatalf("%+v %v", c, err)
	}
	if progressURL("", "https://e.test/other") != "" || progressURL("x", "y/result") != "x" {
		t.Fatal("progress url")
	}
}

// progressWorker — Worker с каналом снимков: отвечает status и body, считает снимки.
func progressWorker(t *testing.T, status int, body string) (*Client, *worker, *int) {
	w := newWorker(t, []int{200})
	var snaps int
	inner := w.srv.Config.Handler
	w.srv.Config.Handler = http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if r.Method == "PUT" && strings.HasSuffix(r.URL.Path, "/progress") {
			w.mu.Lock()
			snaps++
			w.mu.Unlock()
			rw.WriteHeader(status)
			io.WriteString(rw, body)
			return
		}
		inner.ServeHTTP(rw, r)
	})
	c, _ := client(w)
	c.Config.ProgressURL = w.srv.URL + "/runs/r1/progress"
	c.ProgressEvery = 10 * time.Millisecond
	return c, w, &snaps
}

// Команда stop (и 409 — прогон уже не идёт) закрывают Control.Stop; сводка уходит с кодом 0.
func TestStopCommandStopsLoad(t *testing.T) {
	for _, tc := range []struct {
		status int
		body   string
	}{{200, `{"command":"stop"}`}, {409, `{}`}} {
		c, w, snaps := progressWorker(t, tc.status, tc.body)
		load := func(ctx context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
			ctl.Publish(Snapshot{ElapsedS: 1})
			select {
			case <-ctl.Stop:
				return []byte(`{"schema":"capacitylab.summary/2"}`), Stopped, "stopped"
			case <-ctx.Done():
				return []byte(`{}`), Aborted, "no stop"
			}
		}
		if code := c.Run(context.Background(), load, func(string) {}); code != ExitOK {
			t.Fatalf("%d: exit %d", tc.status, code)
		}
		if len(w.results) != 1 || w.results[0].code != "0" || w.results[0].reason != "stopped" || *snaps == 0 {
			t.Fatalf("%d: %+v, snapshots %d", tc.status, w.results, *snaps)
		}
	}
}

// Без команды снимки не мешают: сбои канала нагрузку не останавливают.
func TestProgressFailuresDoNotStop(t *testing.T) {
	c, w, snaps := progressWorker(t, 503, `{}`)
	load := func(_ context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
		ctl.Publish(Snapshot{})
		select {
		case <-ctl.Stop:
			return []byte(`{}`), Stopped, "stopped"
		case <-time.After(100 * time.Millisecond):
			return []byte(`{"schema":"capacitylab.summary/2"}`), Completed, ""
		}
	}
	if code := c.Run(context.Background(), load, func(string) {}); code != ExitOK {
		t.Fatalf("exit %d", code)
	}
	if len(w.results) != 1 || w.results[0].code != "0" || w.results[0].reason != "" || *snaps < 2 {
		t.Fatalf("%+v, snapshots %d", w.results, *snaps)
	}
}

// Отказ 413 снимку нагрузку не останавливает, о нём пишется один раз, снимки уходят дальше.
func TestProgressRejectedIsLoggedOnce(t *testing.T) {
	c, w, snaps := progressWorker(t, 413, `{"error":{"code":"too_large","message":"x"}}`)
	load := func(_ context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
		ctl.Publish(Snapshot{ElapsedS: 1})
		select {
		case <-ctl.Stop:
			return []byte(`{}`), Stopped, "stopped"
		case <-time.After(100 * time.Millisecond):
			return []byte(`{"schema":"capacitylab.summary/2"}`), Completed, ""
		}
	}
	var mu sync.Mutex
	var rejected int
	logf := func(s string) {
		if strings.Contains(s, "rejected with HTTP 413") {
			mu.Lock()
			rejected++
			mu.Unlock()
		}
	}
	if code := c.Run(context.Background(), load, logf); code != ExitOK {
		t.Fatalf("exit %d", code)
	}
	if len(w.results) != 1 || w.results[0].reason != "" || *snaps < 2 || rejected != 1 {
		t.Fatalf("%+v, snapshots %d, logged %d", w.results, *snaps, rejected)
	}
}
