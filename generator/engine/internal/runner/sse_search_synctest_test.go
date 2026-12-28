//go:build go1.25

package runner

import (
	"context"
	"encoding/json"
	"io"
	"math/rand/v2"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/simtarget"
	"capacitylab.dev/engine/internal/summary"
	"capacitylab.dev/engine/internal/verdict"
)

// sseSimTarget — потоковый HTTP-стенд в памяти для synctest (без сокетов ОС): на каждый запрос вызывает handler,
// который может слать SSE-события через w с задержками, зависать до ctx.Done() и следить за числом открытых потоков.
type sseSimTarget struct {
	handle func(ctx context.Context, req *http.Request, w io.Writer)
}

func (s sseSimTarget) RoundTrip(req *http.Request) (*http.Response, error) {
	pr, pw := io.Pipe()
	go func() {
		s.handle(req.Context(), req, pw)
		_ = pw.Close()
	}()
	// Прерывание чтения при отмене контекста (как у настоящего HTTP-транспорта).
	go func() {
		<-req.Context().Done()
		_ = pw.CloseWithError(req.Context().Err())
	}()
	return &http.Response{
		StatusCode: 200,
		Header:     http.Header{"Content-Type": {"text/event-stream"}},
		Body:       pr,
		Request:    req,
	}, nil
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return ctx.Err() == nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

func sseSearchJob(t *testing.T, from, to, precision float64, holdMin, holdMax int64, stop *summary.StopConditions, ops, steps []any) []byte {
	t.Helper()
	wf := flow("llm", "load", from, holdMax, nil, steps...)
	extra := m{
		"adaptiveHold": m{"minSeconds": holdMin},
		"search":       &plan.Search{FromMilli: int64(from * 1000), ToMilli: int64(to * 1000), Precision: precision},
	}
	if stop != nil {
		extra["stopConditions"] = stop
	}
	return featureJob(t, ops, []any{wf}, extra)
}

func sseHoldJob(t *testing.T, rate float64, holdMin, holdMax int64, stop *summary.StopConditions, ops, steps []any) []byte {
	t.Helper()
	wf := flow("llm", "load", rate, holdMax, nil, steps...)
	extra := m{"adaptiveHold": m{"minSeconds": holdMin}}
	if stop != nil {
		extra["stopConditions"] = stop
	}
	return featureJob(t, ops, []any{wf}, extra)
}

const sseTokenChunk = "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n"
const sseDoneChunk = "data: {\"choices\":[{\"delta\":{}}],\"usage\":{\"completion_tokens\":5}}\n\ndata: [DONE]\n\n"

// 1) Висящие потоки без первого события (20% висят до 300 s) проваливают ступень сразу по overdue,
// не дожидаясь 300-секундного таймаута, и вердикт по итоговой сводке совпадает с движком.
func TestSSESearchHangingStreamsFailByOverdue(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var seq atomic.Int64
		target := sseSimTarget{handle: func(ctx context.Context, _ *http.Request, w io.Writer) {
			if seq.Add(1)%5 == 0 {
				// 20% потоков висят без единого события до 300 s или отмены.
				sleepCtx(ctx, 300*time.Second)
				return
			}
			if !sleepCtx(ctx, 300*time.Millisecond) {
				return
			}
			_, _ = io.WriteString(w, sseTokenChunk)
			if !sleepCtx(ctx, 1700*time.Millisecond) {
				return
			}
			_, _ = io.WriteString(w, sseDoneChunk)
		}}
		conds := []summary.StopCondition{{Label: "SLO", Bounds: []summary.Bound{{Metric: summary.MetricFirstEvent, Percentile: 95, MaxMs: 2000}}}}
		raw := sseSearchJob(t, 4, 16, 0.1, 20, 60,
			&summary.StopConditions{WindowSeconds: 3600, Conditions: conds},
			[]any{op("chat", "POST", "/chat", []any{200}, m{"prompt": "hi"})},
			[]any{step("ask", "chat", m{"stream": "sse"})})
		out := runJob(t, raw, target, 600, Options{sample: calm, StopGrace: time.Second})
		s := searchOf(t, out)
		if out.code != job.ExitOK || s.End != "below_from" || len(s.Decisions) != 1 || s.Decisions[0].Outcome != "fail" {
			t.Fatalf("search %+v, code %d, reason %q", s, out.code, out.reason())
		}
		// Провалилась сразу по overdue, задолго до hold.max (60 s) и 300-секундного таймаута.
		st := out.summary.Stages[0]
		if st.DurationS >= 40 || out.summary.DurationS >= 50 {
			t.Fatalf("expected early fail before hold.max and 300s timeout, stage=%.1fs run=%.1fs", st.DurationS, out.summary.DurationS)
		}
		// Итоговая сводка (включая отменённые просроченные потоки через RecordAborted) тоже даёт fail.
		v := verdict.Stage(st, verdict.Options{Conditions: conds})
		if v.Outcome != verdict.Fail || st.Stream == nil || st.Stream.NoFirstEvent == nil || *st.Stream.NoFirstEvent == 0 {
			t.Fatalf("saved stage verdict=%+v stream=%+v", v, st.Stream)
		}
	})
}

// 2) Висят 100% потоков на SSE-шаге с SLO по operations (requests == 0): шаг не выпадает из hold.judge,
// ступень проваливается по overdue, а не уходит в healthy() / pass.
func TestSSESearchAllHangingPerOperationFails(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := sseSimTarget{handle: func(ctx context.Context, req *http.Request, w io.Writer) {
			if req.URL.Path == "/prep" {
				sleepCtx(ctx, 20*time.Millisecond)
				_, _ = io.WriteString(w, `{}`)
				return
			}
			// 100% потоков /chat висят 300 s без первого события.
			sleepCtx(ctx, 300*time.Second)
		}}
		conds := []summary.StopCondition{{Label: "chat", Bounds: []summary.Bound{{Metric: summary.MetricFirstEvent, Percentile: 95, MaxMs: 2000}}, Operations: []string{"chat"}}}
		raw := sseSearchJob(t, 4, 16, 0.1, 20, 60,
			&summary.StopConditions{WindowSeconds: 3600, Conditions: conds},
			[]any{
				op("prep", "GET", "/prep", []any{200}, nil),
				op("chat", "POST", "/chat", []any{200}, m{"prompt": "hi"}),
			},
			[]any{
				step("prep", "prep", m{}),
				step("ask", "chat", m{"stream": "sse"}),
			})
		out := runJob(t, raw, target, 600, Options{sample: calm, StopGrace: time.Second})
		s := searchOf(t, out)
		if out.code != job.ExitOK || s.End != "below_from" || len(s.Decisions) != 1 || s.Decisions[0].Outcome != "fail" {
			t.Fatalf("search %+v, code %d, reason %q", s, out.code, out.reason())
		}
		st := out.summary.Stages[0]
		if st.DurationS >= 40 {
			t.Fatalf("expected early fail by overdue, got stage %.1fs", st.DurationS)
		}
		// В сводке шаг chat присутствует несмотря на requests == 0 и даёт fail.
		v := verdict.Stage(st, verdict.Options{Conditions: conds})
		if v.Outcome != verdict.Fail {
			t.Fatalf("saved stage verdict=%+v steps=%+v", v, st.Steps)
		}
	})
}

// 3) Хвост 25-секундных SSE-потоков провальной ступени отменяется при вставке search.Pause,
// следующая более низкая ступень проходит, а провальная ступень в сводке сохраняет fail; живой снимок несёт first_event_p95_ms.
func TestSSESearchCancelsFailedTailBeforePause(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var active atomic.Int64
		var cancelled atomic.Int64
		// Стенд держит до 165 одновременных потоков с TTFT 200 ms; выше — TTFT 3 s (провал first_event_p95<1s).
		// При 4/s × 25s = 100 потоков (pass), при 8/s × 25s = 200 потоков (fail), при 6/s × 25s = 150 потоков (pass).
		target := sseSimTarget{handle: func(ctx context.Context, _ *http.Request, w io.Writer) {
			cur := active.Add(1)
			defer active.Add(-1)
			ttft := 200 * time.Millisecond
			if cur > 165 {
				ttft = 3 * time.Second
			}
			if !sleepCtx(ctx, ttft) {
				cancelled.Add(1)
				return
			}
			_, _ = io.WriteString(w, sseTokenChunk)
			if !sleepCtx(ctx, 25*time.Second-ttft) {
				cancelled.Add(1)
				return
			}
			_, _ = io.WriteString(w, sseDoneChunk)
		}}
		conds := []summary.StopCondition{{Label: "SLO", Bounds: []summary.Bound{{Metric: summary.MetricFirstEvent, Percentile: 95, MaxMs: 1000}}}}
		raw := sseSearchJob(t, 4, 16, 0.25, 20, 60,
			&summary.StopConditions{WindowSeconds: 3600, Conditions: conds},
			[]any{op("chat", "POST", "/chat", []any{200}, m{"prompt": "hi"})},
			[]any{step("ask", "chat", m{"stream": "sse"})})
		w := &simtarget.Worker{Job: raw, Token: "run-token"}
		out := runWith(t, w, target, 1800, Options{sample: calm, StopGrace: time.Second})
		s := searchOf(t, out)
		t.Logf("trail: %s end=%s cancelled=%d", trail(s), s.End, cancelled.Load())
		if out.code != job.ExitOK || s.End != "precision" {
			t.Fatalf("search %+v, code %d, reason %q", s, out.code, out.reason())
		}
		if s.LastPass == nil || s.FirstFail == nil || *s.LastPass < 5.5 || *s.FirstFail > 8.5 {
			t.Fatalf("unexpected boundary %v..%v: %s", s.LastPass, s.FirstFail, trail(s))
		}
		if cancelled.Load() == 0 {
			t.Fatalf("expected failed stage streams to be cancelled before recovery pause")
		}
		// Проверим, что после s2 (fail на 8/s) s3 (6/s) прошла, а сохранённая сводка s2 всё равно fail.
		if len(s.Decisions) < 3 || s.Decisions[0].Outcome != "pass" || s.Decisions[1].Outcome != "fail" || s.Decisions[2].Outcome != "pass" {
			t.Fatalf("expected pass -> fail -> pass, got %s", trail(s))
		}
		vFail := verdict.Stage(out.summary.Stages[1], verdict.Options{Conditions: conds})
		if vFail.Outcome != verdict.Fail {
			t.Fatalf("saved failed stage s2 verdict=%+v stream=%+v", vFail, out.summary.Stages[1].Stream)
		}
		// Проверим first_event_p95_ms в job.LiveStage снимков Worker.
		var gotFirstP95 bool
		for _, b := range w.Snapshots() {
			var sn job.Snapshot
			if json.Unmarshal(b, &sn) == nil {
				for _, ls := range sn.Stages {
					if ls.FirstEventP95Ms != nil && *ls.FirstEventP95Ms > 0 {
						gotFirstP95 = true
					}
				}
			}
		}
		if !gotFirstP95 {
			t.Fatalf("expected closed job.LiveStage to include first_event_p95_ms > 0")
		}
	})
}

// 4) Стабильный ранний pass при плавающей длине ответа (4–20 s), в том числе при --slo "p95<30s,first_event_p95<2s".
func TestSSEAdaptiveHoldStablePassDespiteVaryingDuration(t *testing.T) {
	cases := []struct {
		name  string
		conds []summary.StopCondition
		maxS  float64
	}{
		{"first_event_only", []summary.StopCondition{{Label: "SLO", Bounds: []summary.Bound{{Metric: summary.MetricFirstEvent, Percentile: 95, MaxMs: 2000}}}}, 30},
		{"p95_and_first_event", []summary.StopCondition{{Label: "SLO", Bounds: []summary.Bound{{Metric: summary.MetricLatency, Percentile: 95, MaxMs: 30_000}, {Metric: summary.MetricFirstEvent, Percentile: 95, MaxMs: 2000}}}}, 55},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var mu sync.Mutex
				rng := rand.New(rand.NewPCG(7, 13))
				target := sseSimTarget{handle: func(ctx context.Context, _ *http.Request, w io.Writer) {
					mu.Lock()
					dur := time.Duration(4000+rng.IntN(16_000)) * time.Millisecond
					mu.Unlock()
					if !sleepCtx(ctx, 400*time.Millisecond) {
						return
					}
					_, _ = io.WriteString(w, sseTokenChunk)
					if !sleepCtx(ctx, dur-400*time.Millisecond) {
						return
					}
					_, _ = io.WriteString(w, sseDoneChunk)
				}}
				raw := sseHoldJob(t, 12, 20, 120,
					&summary.StopConditions{WindowSeconds: 3600, Conditions: tc.conds},
					[]any{op("chat", "POST", "/chat", []any{200}, m{"prompt": "hi"})},
					[]any{step("ask", "chat", m{"stream": "sse"})})
				out := runJob(t, raw, target, 600, Options{sample: calm, StopGrace: time.Second})
				if out.code != job.ExitOK || out.exitCode() != "0" {
					t.Fatalf("code %d exit %q reason %q", out.code, out.exitCode(), out.reason())
				}
				st := out.summary.Stages[0]
				if holdOf(t, st) != holdPass || st.DurationS >= tc.maxS {
					t.Fatalf("%s: expected early stable pass (<%.0fs), got end=%s duration=%.1fs", tc.name, tc.maxS, holdOf(t, st), st.DurationS)
				}
			})
		})
	}
}

// 5) Согласованная отсечка 5-секундного перехода по моменту отправки (SentAt): потоки, отправленные в первые 5 s
// с медленным TTFT (4 s) и ошибкой потока, но закончившиеся на 10-й секунде (после перехода), не попадают ни в
// first_event, ни в requests/failed полки — ступень проходит.
func TestSSETransitionCutoffUsesSendTime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var startOnce sync.Once
		var runStart time.Time
		target := sseSimTarget{handle: func(ctx context.Context, _ *http.Request, w io.Writer) {
			startOnce.Do(func() { runStart = time.Now() })
			inTransition := time.Since(runStart) < 4500*time.Millisecond
			if inTransition {
				// Отправлен в переходе: TTFT 4 s и ошибка потока в 10 s (после перехода!).
				if !sleepCtx(ctx, 4*time.Second) {
					return
				}
				_, _ = io.WriteString(w, sseTokenChunk)
				if !sleepCtx(ctx, 6*time.Second) {
					return
				}
				_, _ = io.WriteString(w, "event: error\ndata: overloaded\n\n")
				return
			}
			if !sleepCtx(ctx, 200*time.Millisecond) {
				return
			}
			_, _ = io.WriteString(w, sseTokenChunk)
			if !sleepCtx(ctx, 3*time.Second) {
				return
			}
			_, _ = io.WriteString(w, sseDoneChunk)
		}}
		conds := []summary.StopCondition{{Label: "SLO", Bounds: []summary.Bound{{Metric: summary.MetricFirstEvent, Percentile: 95, MaxMs: 2000}}, ErrorRatio: 0.01}}
		raw := sseSearchJob(t, 25, 25, 0.1, 20, 60,
			&summary.StopConditions{WindowSeconds: 3600, Conditions: conds},
			[]any{op("chat", "POST", "/chat", []any{200}, m{"prompt": "hi"})},
			[]any{step("ask", "chat", m{"stream": "sse"})})
		out := runJob(t, raw, target, 300, Options{sample: calm, StopGrace: time.Second})
		s := searchOf(t, out)
		if out.code != job.ExitOK || out.exitCode() != "0" || s.End != "holds_to" {
			t.Fatalf("code %d exit %q reason %q search %+v", out.code, out.exitCode(), out.reason(), s)
		}
		st := out.summary.Stages[0]
		if holdOf(t, st) != holdPass {
			t.Fatalf("expected transition streams to be excluded so stage passes, got end=%s duration=%.1fs", holdOf(t, st), st.DurationS)
		}
	})
}

// 6) Завершение поиска на pass (holds_to / precision): один зависший поток на прошедшей ступени отменяется
// сразу при конце поиска (cancelAllStageStreams), прогон не ждёт 300 s таймаута потока.
func TestSSESearchEndOnPassCancelsHungTail(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var n atomic.Int64
		var cancelled atomic.Int64
		target := sseSimTarget{handle: func(ctx context.Context, _ *http.Request, w io.Writer) {
			idx := n.Add(1)
			if idx == 120 {
				// Один случайный зависший поток на 300 s (меньше 1% — ступень проходит).
				if !sleepCtx(ctx, 300*time.Second) {
					cancelled.Add(1)
				}
				return
			}
			if !sleepCtx(ctx, 150*time.Millisecond) {
				cancelled.Add(1)
				return
			}
			_, _ = io.WriteString(w, sseTokenChunk)
			if !sleepCtx(ctx, 2*time.Second) {
				cancelled.Add(1)
				return
			}
			_, _ = io.WriteString(w, sseDoneChunk)
		}}
		conds := []summary.StopCondition{{Label: "SLO", Bounds: []summary.Bound{{Metric: summary.MetricFirstEvent, Percentile: 95, MaxMs: 2000}}}}
		raw := sseSearchJob(t, 10, 10, 0.1, 20, 60,
			&summary.StopConditions{WindowSeconds: 3600, Conditions: conds},
			[]any{op("chat", "POST", "/chat", []any{200}, m{"prompt": "hi"})},
			[]any{step("ask", "chat", m{"stream": "sse"})})
		t0 := time.Now()
		out := runJob(t, raw, target, 600, Options{sample: calm, StopGrace: time.Second})
		wall := time.Since(t0)
		s := searchOf(t, out)
		if out.code != job.ExitOK || out.exitCode() != "0" || s.End != "holds_to" {
			t.Fatalf("code %d exit %q reason %q search %+v", out.code, out.exitCode(), out.reason(), s)
		}
		if wall >= 60*time.Second {
			t.Fatalf("expected search ending on pass to cancel hung tail immediately, took %v", wall)
		}
		if cancelled.Load() == 0 {
			t.Fatalf("expected hung tail stream to be cancelled on search end")
		}
	})
}
