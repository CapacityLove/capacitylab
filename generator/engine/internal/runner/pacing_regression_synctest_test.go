//go:build go1.25

package runner

import (
	"context"
	"errors"
	"math/rand/v2"
	"net/http"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/httpc"
	"capacitylab.dev/engine/internal/search"
	"capacitylab.dev/engine/internal/simtarget"
	"capacitylab.dev/engine/internal/summary"
	"capacitylab.dev/engine/internal/workflow"
)

// Регрессия: in_flight_avg должен быть несмещённым по времени (defer берёт время завершения, не старта).
func TestTimelineInFlightAvgIsTimeWeighted(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(71)
		target.Latency = func(time.Duration, int, *rand.Rand) time.Duration { return 1500 * time.Millisecond }
		raw := buildJob(t, planSpec{inFlight: 1000, phases: []phase{{id: "s", duration: 8, from: 20, to: 20}}})
		out := runJob(t, raw, target, 30, Options{sample: calm})
		s := out.summary
		if len(s.Timeline) < 5 {
			t.Fatalf("timeline: %+v", s.Timeline)
		}
		for i, p := range s.Timeline {
			if p.InFlightAvg == nil {
				t.Fatalf("point %d: no in_flight_avg", i)
			}
			if *p.InFlightAvg < 0 {
				t.Fatalf("point %d: negative in_flight_avg %v", i, *p.InFlightAvg)
			}
		}
		maxAvg := 0.0
		for _, p := range s.Timeline {
			if p.InFlightAvg != nil && *p.InFlightAvg > maxAvg {
				maxAvg = *p.InFlightAvg
			}
		}
		if maxAvg < 20 {
			t.Fatalf("steady in_flight_avg too low: max %v, timeline %+v", maxAvg, s.Timeline)
		}
	})
}

// Регрессия: без latency-SLO здоровая медленная цель не должна получать live_thrashing.
func TestAdaptiveHoldWithoutLatencySloDoesNotLiveThrashSlowTarget(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(72)
		target.Latency = func(time.Duration, int, *rand.Rand) time.Duration { return 20 * time.Second }
		stop := &summary.StopConditions{WindowSeconds: 3600, Conditions: []summary.StopCondition{{Label: "errors", ErrorRatio: 0.01}}}
		raw := buildJob(t, planSpec{holdMin: 20, inFlight: 1000, stop: stop, phases: []phase{{id: "h", duration: 60, from: 5, to: 5}}})
		out := runJob(t, raw, target, 120, Options{sample: calm, RequestTimeout: 30 * time.Second})
		for _, st := range out.summary.Stages {
			if st.AdaptiveHold != nil && st.AdaptiveHold.UnstableReason == "live_thrashing" {
				t.Fatalf("false live_thrashing on a slow target without latency SLO: %+v", st.AdaptiveHold)
			}
		}
	})
}

// Регрессия: отмена ступени не обрывает уже летящий запрос — он доходит до своего таймаута и пишется ответом.
func TestExchangeTimeoutSurvivesStageCancel(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(81)
		target.Latency = func(time.Duration, int, *rand.Rand) time.Duration { return time.Second }
		pool := httpc.NewPool(httpc.Options{NewRoundTripper: func() http.RoundTripper { return target }})
		lease := pool.Acquire()
		defer lease.Release()
		it := &iteration{r: &runner{bodyLimit: map[string]int64{}}, lease: lease}
		stageCtx, cancelStage := context.WithCancel(context.Background())
		defer cancelStage()
		req := &workflow.Request{Operation: "get", Method: http.MethodGet, URL: "https://target.test/", Timeout: 100 * time.Millisecond}
		hr, err := http.NewRequestWithContext(context.Background(), req.Method, req.URL, nil)
		if err != nil {
			t.Fatal(err)
		}
		type result struct {
			resp *workflow.Response
			err  error
		}
		done := make(chan result, 1)
		go func() {
			resp, _, err := it.exchange(stageCtx, req, hr, -1, time.Now())
			done <- result{resp, err}
		}()
		time.Sleep(20 * time.Millisecond)
		cancelStage()
		got := <-done
		if got.resp == nil || !got.resp.TimedOut || !errors.Is(got.err, context.DeadlineExceeded) {
			t.Fatalf("request after stage cancel: resp=%+v err=%v", got.resp, got.err)
		}
	})
}

// Регрессия: pass ступени поиска не отменяет её stageCtx — хвост итераций дорабатывает; fail отменяет.
func TestSearchDecideKeepsTheStageOnPass(t *testing.T) {
	cfg := &search.Config{From: 10_000, To: 100_000, Precision: 0.1, HoldMax: 60 * time.Second, Stages: 8}
	r := &runner{o: Options{Logf: func(string) {}}, hold: &hold{}}
	r.stageCtx = make([]context.Context, cfg.Stages)
	r.stageCancel = make([]context.CancelFunc, cfg.Stages)
	r.search = search.NewRun(cfg, func(i int, _ float64, _ time.Time) {
		r.stageCtx[i], r.stageCancel[i] = context.WithCancel(context.Background())
	}, nil)
	now := time.Now()
	r.search.Begin(now)
	r.searchDecideMetrics(0, search.Pass, now.Add(20*time.Second), search.StepMetrics{})
	if err := r.stageCtx[0].Err(); err != nil {
		t.Fatalf("pass canceled stageCtx: %v", err)
	}
	if r.stageCtx[1] == nil {
		t.Fatalf("next stage context was not created")
	}
	r.searchDecideMetrics(1, search.Fail, now.Add(40*time.Second), search.StepMetrics{})
	if err := r.stageCtx[1].Err(); !errors.Is(err, context.Canceled) {
		t.Fatalf("fail did not cancel stageCtx: %v", err)
	}
}
