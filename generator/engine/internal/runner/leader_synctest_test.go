//go:build go1.25

package runner

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/simtarget"
	"capacitylab.dev/engine/internal/summary"
)

// Ступени прогона на нескольких машинах судит ведущая часть (#764): тем же кодом, что и одиночный прогон, по замерам
// всех частей. Координатор в этих тестах — relay: он пересылает замеры и решения с теми же задержками, что RunCoordinator.

type partResult struct {
	summary summary.Summary
	outcome job.Outcome
	reason  string
}

// relay — прогон частями: weights — доли, ведущая — часть 0.
func relay(t *testing.T, raw []byte, o Options, target func(part int) http.RoundTripper, weights ...int) []partResult {
	t.Helper()
	total := 0
	for _, w := range weights {
		total += w
	}
	marks := []string{"0"}
	for i, at := 0, 0; i < len(weights)-1; i++ {
		at += weights[i]
		marks = append(marks, fmt.Sprintf("%d/%d", at, total))
	}
	marks = append(marks, "1")
	start := time.Now()
	type seen struct {
		part int
		snap job.Snapshot
	}
	snaps, orders, ended := make(chan seen, 64), make(chan job.StageOrder, 64), make(chan int)
	commands, stops := make([]chan job.CoordCommand, len(weights)), make([]chan struct{}, len(weights))
	out := make([]partResult, len(weights))
	for i := range weights {
		commands[i], stops[i] = make(chan job.CoordCommand, 256), make(chan struct{})
		var j map[string]any
		if err := json.Unmarshal(raw, &j); err != nil {
			t.Fatal(err)
		}
		p := j["plan"].(map[string]any)
		p["executionSegment"], p["executionSegmentSequence"] = marks[i]+":"+marks[i+1], strings.Join(marks, ",")
		mine, err := json.Marshal(j)
		if err != nil {
			t.Fatal(err)
		}
		go func() {
			o := o
			o.sample, o.NewRoundTripper = calm, func() http.RoundTripper { return target(i) }
			load := Load(o)
			body, outcome, reason := load(context.Background(), mine, job.Control{Coordinated: true, Leads: i == 0,
				CoordCommands: commands[i], Stop: stops[i], Order: func(o job.StageOrder) { orders <- o },
				Publish: func(s job.Snapshot) { snaps <- seen{i, s} }})
			out[i] = partResult{outcome: outcome, reason: reason}
			if err := json.Unmarshal(body, &out[i].summary); err != nil {
				t.Errorf("part %d: %v", i, err)
			}
			ended <- i
		}()
	}
	var stopOnce sync.Once
	stopAll := func() {
		stopOnce.Do(func() {
			for _, stop := range stops {
				close(stop)
			}
		})
	}
	all := func(cmd job.CoordCommand) {
		for _, c := range commands {
			c <- cmd
		}
	}
	evidence, live := map[int][]json.RawMessage{}, len(weights)
	for live > 0 {
		select {
		case s := <-snaps:
			k := s.snap.ElapsedS - 1
			if s.snap.Second.Evidence != nil {
				evidence[k] = append(evidence[k], s.snap.Second.Evidence)
			}
			if len(evidence[k]) == len(weights) {
				parts := evidence[k]
				delete(evidence, k)
				// Замеры ведущая забирает своим следующим кадром.
				time.AfterFunc(900*time.Millisecond, func() { commands[0] <- job.CoordCommand{Type: "evidence", K: k, Evidence: parts} })
			}
		case o := <-orders:
			at := start.Add((time.Since(start) + 2*time.Second + time.Second - 1).Truncate(time.Second))
			if o.Cut != "" {
				all(job.CoordCommand{Type: "cut_stage", StageID: o.Cut, EffectiveAt: at, End: o.End, CancelStreams: o.CancelStreams, Last: o.Last})
			}
			if o.Next != nil {
				all(job.CoordCommand{Type: "stage", Index: o.Next.Index, TotalRateMilli: o.Next.RateMilli, EffectiveAt: at})
			}
		case i := <-ended:
			live--
			if out[i].outcome == job.SelfStop {
				stopAll()
			}
		}
	}
	return out
}

func shared(target http.RoundTripper) func(int) http.RoundTripper {
	return func(int) http.RoundTripper { return target }
}

// Ответы дольше секунды: они приходят, когда секунда их отправки уже ушла координатору. SLO p95 < 1 с не держится.
func TestLeaderJudgesSlowAnswers(t *testing.T) {
	jobs := map[string]planSpec{
		"hold": {holdMin: 20, stop: sloP95(1000), phases: []phase{{id: "h", duration: 60, from: 20, to: 20}}},
		"search": {holdMin: 20, stop: sloP95(1000), inFlight: 4000, search: &plan.Search{FromMilli: 20_000, ToMilli: 100_000, Precision: 0.5},
			phases: []phase{{id: "h", duration: 60, from: 20, to: 20}}},
	}
	for name, spec := range jobs {
		synctest.Test(t, func(t *testing.T) {
			target := simtarget.New(5)
			target.Latency = jitter(1500)
			parts := relay(t, buildJob(t, spec), Options{}, shared(target), 2, 1)
			lead := parts[0].summary
			if len(lead.Stages) == 0 || holdOf(t, lead.Stages[0]) != "fail" {
				t.Fatalf("%s: stages %+v, %s", name, lead.Stages, parts[0].reason)
			}
			if name == "hold" && (parts[0].outcome != job.SelfStop || lead.SloStop == nil || lead.SloStop.StageID != "h") {
				t.Fatalf("hold: %v %q, slo_stop %+v", parts[0].outcome, parts[0].reason, lead.SloStop)
			}
			if name == "search" && lead.Search.Decisions[0].Outcome != "fail" {
				t.Fatalf("search: %s", trail(lead.Search))
			}
			// Исход несёт только ведущая: сведение берёт его у неё.
			if other := parts[1].summary; other.Search != nil || other.SloStop != nil || other.Stages[0].AdaptiveHold != nil {
				t.Fatalf("%s: the other part judges too: %+v", name, other.Stages[0])
			}
		})
	}
}

// Один план на одной машине и частями против одной модели цели: частоты и исходы ступеней те же.
func TestLeaderDecidesLikeASingleEngine(t *testing.T) {
	cases := []struct {
		name   string
		spec   planSpec
		target func() *simtarget.Target
	}{
		{"capacity", planSpec{holdMin: 20, stop: sloP95(250), inFlight: 4000, search: &plan.Search{FromMilli: 10_000, ToMilli: 1_000_000, Precision: 0.1},
			phases: []phase{{id: "h", duration: 60, from: 10, to: 10}}}, func() *simtarget.Target {
			target := simtarget.New(1)
			target.Workers = 10
			target.Latency = noisy(50)
			return target
		}},
		// Пропускной способности хватает, но слотов нет: провал из тиков без отправки.
		{"slots", planSpec{holdMin: 20, stop: sloP95(1000), inFlight: 9, phases: []phase{{id: "h1", duration: 60, from: 10, to: 10}, {id: "h2", after: 60, duration: 60, from: 40, to: 40}}},
			func() *simtarget.Target {
				target := simtarget.New(2)
				target.Latency = jitter(400)
				return target
			}},
		// Очередь растёт, а SLO ещё держится: ранний unstable, остановка всей лестницы.
		{"creeping", planSpec{holdMin: 20, stop: sloP95(5000), phases: []phase{{id: "h", duration: 120, from: 50, to: 50}, {id: "h2", after: 120, duration: 60, from: 60, to: 60}}},
			func() *simtarget.Target {
				target := simtarget.New(3)
				target.Latency = func(elapsed time.Duration, _ int, _ *rand.Rand) time.Duration {
					return 100*time.Millisecond + time.Duration(elapsed.Seconds()*20)*time.Millisecond
				}
				return target
			}},
		{"steps", planSpec{holdMin: 20, stop: sloP95(250), phases: []phase{{id: "r", duration: 10, from: 0, to: 20}, {id: "h1", after: 10, duration: 60, from: 20, to: 20},
			{id: "h2", after: 70, duration: 60, from: 40, to: 40}}}, func() *simtarget.Target {
			target := simtarget.New(4)
			target.Latency = jitter(20)
			return target
		}},
		// Ответов не хватает до самого hold.max: полка кончается по расписанию, решение приходит уже после неё.
		{"few answers, steps", planSpec{holdMin: 20, stop: sloP95(250), phases: []phase{{id: "h1", duration: 30, from: 2, to: 2},
			{id: "h2", after: 30, duration: 60, from: 40, to: 40}}}, func() *simtarget.Target {
			target := simtarget.New(6)
			target.Latency = jitter(20)
			return target
		}},
		{"few answers, search", planSpec{holdMin: 20, stop: sloP95(250), search: &plan.Search{FromMilli: 1_000, ToMilli: 16_000, Precision: 0.5},
			phases: []phase{{id: "h", duration: 30, from: 1, to: 1}}}, func() *simtarget.Target {
			target := simtarget.New(7)
			target.Latency = jitter(20)
			return target
		}},
	}
	verdicts := func(s summary.Summary) (out []string) {
		if s.Search != nil {
			for _, d := range s.Search.Decisions {
				out = append(out, fmt.Sprintf("%s@%g:%s", d.Stage, d.RPS, d.Outcome))
			}
			return append(out, s.Search.End)
		}
		for _, st := range s.Stages {
			if st.AdaptiveHold != nil {
				out = append(out, st.ID+":"+st.AdaptiveHold.End+st.AdaptiveHold.UnstableReason)
			}
		}
		return out
	}
	for _, c := range cases {
		var alone, led []string
		synctest.Test(t, func(t *testing.T) {
			alone = verdicts(runJob(t, buildJob(t, c.spec), c.target(), 3600, Options{sample: calm}).summary)
		})
		synctest.Test(t, func(t *testing.T) {
			led = verdicts(relay(t, buildJob(t, c.spec), Options{}, shared(c.target()), 3, 2, 1)[0].summary)
		})
		if len(alone) == 0 || !slices.Equal(alone, led) {
			t.Errorf("%s:\n one machine %v\nthree parts %v", c.name, alone, led)
		}
	}
}

// Границы ступеней у частей одни, частота делится по долям, а запросов вместе столько, сколько обещает план.
func TestLeaderKeepsThePartsInStep(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(9)
		target.Latency = jitter(20)
		parts := relay(t, searchJob(t, 10, 100, 0.5), Options{}, shared(target), 1, 1)
		a, b := parts[0].summary.Stages, parts[1].summary.Stages
		if len(a) < 3 || len(a) != len(b) {
			t.Fatalf("stages %d and %d", len(a), len(b))
		}
		for i := range a {
			got, want := float64(a[i].Requests+b[i].Requests), a[i].TargetRPS*a[i].DurationS
			if a[i].DurationS != b[i].DurationS || a[i].TargetRPS != b[i].TargetRPS || got < want*0.98 || got > want*1.02 {
				t.Errorf("stage %s: %v s and %v s, %v requests of %v", a[i].ID, a[i].DurationS, b[i].DurationS, got, want)
			}
		}
	})
}

// Цель не отвечает одной из частей (не ведущей): первая же ступень провалена, и прогон останавливается по target_stop.
func TestLeaderStopsOnASilentTarget(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		alive := simtarget.New(9)
		alive.Latency = jitter(20)
		parts := relay(t, searchJob(t, 10, 100, 0.5), Options{}, func(part int) http.RoundTripper {
			if part == 1 {
				return refusingTarget{}
			}
			return alive
		}, 1, 1)
		lead := parts[0]
		if lead.outcome != job.SelfStop || lead.summary.TargetStop == nil || lead.summary.TargetStop.Reason != "no_response" || lead.summary.Search.End != "target_stop" {
			t.Fatalf("%v %q: %+v, %s", lead.outcome, lead.reason, lead.summary.TargetStop, trail(lead.summary.Search))
		}
	})
}

type refusingTarget struct{}

func (refusingTarget) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, fmt.Errorf("connection refused")
}

// Границы, которых не было в замерах координатора (#487): первое событие потока и ответ WebSocket. Молчащие потоки и
// ходы видит только их часть — она отдаёт их в замерах.
func TestLeaderJudgesStreamsAndReplies(t *testing.T) {
	bound := func(metric summary.Metric, ms float64) m {
		return m{"adaptiveHold": m{"minSeconds": 20}, "stopConditions": &summary.StopConditions{WindowSeconds: 3600,
			Conditions: []summary.StopCondition{{Label: "SLO", Bounds: []summary.Bound{{Metric: metric, Percentile: 95, MaxMs: ms}}}}}}
	}
	for _, tc := range []struct {
		name string
		slow bool
		end  string
	}{{"healthy", false, holdPass}, {"one part is slow", true, holdFail}} {
		synctest.Test(t, func(t *testing.T) {
			raw := featureJob(t, []any{op("chat", "POST", "/chat", []any{200}, m{"prompt": "hi"})},
				[]any{flow("w", "load", 12, 60, nil, step("ask", "chat", m{"stream": "sse"}))}, bound(summary.MetricFirstEvent, 5000))
			lead := relay(t, raw, Options{StopGrace: time.Second}, func(part int) http.RoundTripper {
				return sseSimTarget{handle: func(ctx context.Context, _ *http.Request, w io.Writer) {
					if delay := 300 * time.Millisecond; tc.slow && part == 1 && !sleepCtx(ctx, 300*time.Second) || !sleepCtx(ctx, delay) {
						return
					}
					_, _ = io.WriteString(w, sseTokenChunk+sseDoneChunk)
				}}
			}, 1, 1)[0]
			if got := holdOf(t, lead.summary.Stages[0]); got != tc.end {
				t.Errorf("first_event, %s: %s, %s", tc.name, got, lead.reason)
			}
		})
		synctest.Test(t, func(t *testing.T) {
			raw := featureJob(t, []any{op("ws", "GET", "/ws", []any{101}, []any{"hello", nil})},
				[]any{flow("chat", "load", 20, 60, nil, wsStep([]any{m{"reply": m{"contains": "hello"}, "timeoutMs": 60_000}, m{"holdMs": 60_000}}, nil))},
				bound(summary.MetricReply, 500))
			delay := 20 * time.Millisecond
			if tc.slow {
				delay = 40 * time.Second
			}
			lead := relay(t, raw, Options{StopGrace: time.Second, DialSession: (&simtarget.WS{ReplyDelay: delay}).Dial}, shared(simtarget.New(41)), 1, 1)[0]
			if got := holdOf(t, lead.summary.Stages[0]); got != tc.end {
				t.Errorf("reply, %s: %s, %s", tc.name, got, lead.reason)
			}
		})
	}
}

// Провал полки кончает нагрузку у всех частей на одной границе: следующая ступень не начинается ни у кого, а длина
// проваленной одна — и когда ответы быстрые, и когда они приходят дольше границы.
func TestFailedHoldStopsEveryPartAtOneBoundary(t *testing.T) {
	for _, latency := range []float64{20, 8000} {
		synctest.Test(t, func(t *testing.T) {
			target := simtarget.New(1)
			target.Latency = jitter(latency)
			raw := buildJob(t, planSpec{holdMin: 20, stop: sloP95(latency / 2), phases: []phase{{id: "h1", duration: 60, from: 20, to: 20},
				{id: "h2", after: 60, duration: 60, from: 200, to: 200}}})
			parts := relay(t, raw, Options{}, shared(target), 1, 1)
			lead := parts[0]
			if lead.outcome != job.SelfStop || lead.summary.SloStop == nil || lead.summary.SloStop.StageID != "h1" || holdOf(t, lead.summary.Stages[0]) != "fail" {
				t.Fatalf("%v ms: %v %q, %+v", latency, lead.outcome, lead.reason, lead.summary.SloStop)
			}
			for i, p := range parts {
				if first := p.summary.Stages[0]; first.DurationS != lead.summary.Stages[0].DurationS || first.DurationS > 30 {
					t.Errorf("%v ms, part %d: h1 lasted %v s, the leader's %v s", latency, i, first.DurationS, lead.summary.Stages[0].DurationS)
				}
				for _, st := range p.summary.Stages[1:] {
					if st.Requests > 0 || st.Planned != nil && *st.Planned > 0 {
						t.Errorf("%v ms, part %d: %s started, %d planned", latency, i, st.ID, *st.Planned)
					}
				}
			}
		})
	}
}

// Операций больше, чем строк кадра (16): остальные складываются в одну, и ни одна не теряется.
func TestEvidenceFoldsTheRestOfTheSteps(t *testing.T) {
	const steps = 40
	h := &hold{ownRow: make([]bool, steps)}
	for j := range 16 {
		h.ownRow[j] = true
	}
	for range 100 { // порядок обхода map случаен
		e := &stageEvidence{}
		for j := range steps {
			e.step(j).Requests = 1
		}
		h.compact(map[string]*stageEvidence{"h": e})
		if len(e.Steps) != 17 || e.Steps[restSteps].Requests != steps-16 {
			t.Fatalf("%d rows, the rest: %+v", len(e.Steps), e.Steps[restSteps])
		}
	}
}

// SLO провалилось под конец полки, и общая граница приходится уже на следующую ступень: та всё равно не начинается.
func TestFailureNearTheEndOfAHoldDoesNotStartTheNext(t *testing.T) {
	for _, breaks := range []time.Duration{20 * time.Second, 25 * time.Second} {
		synctest.Test(t, func(t *testing.T) {
			target := simtarget.New(5)
			target.Latency = func(elapsed time.Duration, _ int, _ *rand.Rand) time.Duration {
				if elapsed > breaks {
					return 600 * time.Millisecond
				}
				return 20 * time.Millisecond
			}
			raw := buildJob(t, planSpec{holdMin: 30, stop: sloP95(250), phases: []phase{{id: "h1", duration: 30, from: 50, to: 50},
				{id: "h2", after: 30, duration: 60, from: 500, to: 500}}})
			parts := relay(t, raw, Options{}, shared(target), 2, 1)
			if stop := parts[0].summary.SloStop; stop == nil || stop.StageID != "h1" {
				t.Fatalf("%v: %v %q, %+v", breaks, parts[0].outcome, parts[0].reason, stop)
			}
			for i, p := range parts {
				for _, st := range p.summary.Stages[1:] {
					if st.Requests > 0 {
						t.Errorf("%v, part %d: %s got %d requests", breaks, i, st.ID, st.Requests)
					}
				}
			}
		})
	}
}
