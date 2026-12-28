package runner

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/simtarget"
	"capacitylab.dev/engine/internal/summary"
)

type m = map[string]any

// phase — ступень плана: частота от from до to итераций в секунду.
type phase struct {
	id              string
	after, duration int64
	from, to        float64
}

type planSpec struct {
	phases    []phase
	arrivals  string // "" — open
	intervals string // arrivals.intervals; "" — нет поля (uniform)
	inFlight  int    // 0 — 10 000
	timeoutMs int    // таймаут шага; 0 — без таймаута
	stop      *summary.StopConditions
	holdMin   int64 // adaptiveHold.minSeconds; 0 — без ступени нужной длины
	search    *plan.Search
	telemetry m // telemetry плана; nil — без экспорта OTLP
	secrets   m // секреты задания по слотам
}

// buildJob — задание Worker с планом из одного шага GET / против https://target.test.
func buildJob(t *testing.T, s planSpec) []byte {
	t.Helper()
	var phases []any
	for _, p := range s.phases {
		phases = append(phases, m{"id": p.id, "startsAfterSeconds": p.after, "durationSeconds": p.duration,
			"startRateMilli": int64(p.from * 1000), "rateMilli": int64(p.to * 1000)})
	}
	step := m{"stepId": "get", "operationId": "get", "parameters": []any{}, "replacements": []any{},
		"successCriteria": []any{m{"left": "$statusCode", "op": "==", "right": 200}}, "outputs": m{}}
	if s.timeoutMs > 0 {
		step["timeoutMilliseconds"] = s.timeoutMs
	}
	arrivals := s.arrivals
	if arrivals == "" {
		arrivals = "open"
	}
	inFlight := s.inFlight
	if inFlight == 0 {
		inFlight = 10_000
	}
	arr := m{"kind": arrivals}
	if s.intervals != "" {
		arr["intervals"] = s.intervals
	}
	p := m{
		"schema": plan.Schema, "compilerVersion": "test", "loadPlanDigest": "sha256:runner-test",
		"targets": m{"target": "https://target.test"},
		"operations": []any{m{"id": "get", "method": "GET", "path": "/", "headers": m{},
			"expectedStatuses": []any{200}, "responseChecks": []any{}, "businessRefusals": []any{}}},
		"requiredSecretEnv": []any{}, "secrets": []any{},
		"correlation": m{"profile": "capacitylab_target_telemetry", "traceContext": "w3c", "loadRunIdHeader": "x-capacitylab-load-run-id"},
		"workflows": []any{m{"id": "w", "deploymentId": "target", "operationId": "get", "role": "load",
			"arrivals": arr, "phases": phases, "maxInFlight": inFlight,
			"drainSeconds": 10,
			"program":      m{"id": "w", "name": "w", "steps": []any{step}}}},
	}
	if s.stop != nil {
		p["stopConditions"] = s.stop
	}
	if s.holdMin > 0 {
		p["adaptiveHold"] = m{"minSeconds": s.holdMin}
	}
	if s.search != nil {
		p["search"] = s.search
	}
	if s.telemetry != nil {
		p["telemetry"] = s.telemetry
	}
	secrets := s.secrets
	if secrets == nil {
		secrets = m{}
	}
	raw, err := json.Marshal(m{"run_id": "run-test", "plan": p, "secrets": secrets})
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

// outcome — что увидел фейковый Worker.
type outcome struct {
	code    int // код выхода процесса
	summary summary.Summary
	bytes   int
	header  http.Header
	results int
	started time.Time
	at      time.Time // когда пришла сводка
	logs    []string
}

func (o outcome) exitCode() string { return o.header.Get("X-Capacitylab-Exit-Code") }
func (o outcome) reason() string   { return o.header.Get("X-Capacitylab-Error") }

// runJob — весь облачный прогон: фейковый Worker, job.Client.Run, runner.Load против цели target.
func runJob(t *testing.T, raw []byte, target http.RoundTripper, maxSeconds int, o Options) outcome {
	t.Helper()
	return runWith(t, &simtarget.Worker{Job: raw, Token: "run-token"}, target, maxSeconds, o)
}

// runWith — runJob с заданным фейковым Worker (команда stop, статус старта).
func runWith(t *testing.T, w *simtarget.Worker, target http.RoundTripper, maxSeconds int, o Options) outcome {
	t.Helper()
	c := job.New(job.Config{JobURL: simtarget.Base + "/job",
		ResultURL: simtarget.Base + "/result", ProgressURL: simtarget.Base + "/progress", RunToken: "run-token", MaxSeconds: maxSeconds})
	c.HTTP = &http.Client{Transport: w}
	o.NewRoundTripper = func() http.RoundTripper { return target }
	var mu sync.Mutex
	var out outcome
	logf := func(s string) {
		mu.Lock()
		out.logs = append(out.logs, s)
		mu.Unlock()
	}
	o.Logf = logf
	out.started = time.Now()
	out.code = c.Run(context.Background(), Load(o), logf)
	body, header, n, at := w.Result()
	out.header, out.results, out.at, out.bytes = header, n, at, len(body)
	if n > 0 {
		if err := json.Unmarshal(body, &out.summary); err != nil {
			t.Fatalf("summary: %v", err)
		}
	}
	for _, l := range out.logs {
		if strings.Contains(l, "run-token") {
			t.Fatalf("token in log: %q", l)
		}
	}
	return out
}

func failures(s summary.Summary, reason string) int64 {
	var n int64
	for _, f := range s.Failures {
		n += f.Reasons[reason]
	}
	return n
}

// Короткий прогон в реальном времени: две ступени, каждый тик — запрос и учёт, сводка доходит до Worker.
func TestShortRunDeliversSummary(t *testing.T) {
	target := simtarget.New(1)
	target.Latency = func(time.Duration, int, *rand.Rand) time.Duration { return 5 * time.Millisecond }
	raw := buildJob(t, planSpec{phases: []phase{{id: "s1", duration: 1, from: 20, to: 20}, {id: "s2", after: 1, duration: 1, from: 40, to: 40}}})
	out := runJob(t, raw, target, 30, Options{})
	if out.code != job.ExitOK || out.results != 1 || out.exitCode() != "0" {
		t.Fatalf("code %d, results %d, exit %q, reason %q, logs %v", out.code, out.results, out.exitCode(), out.reason(), out.logs)
	}
	s := out.summary
	if s.Schema != summary.Schema || s.Requests != 60 || s.Planned == nil || *s.Planned != 60 || s.FailedRate != 0 {
		t.Fatalf("requests %d, planned %v, failed %v", s.Requests, s.Planned, s.FailedRate)
	}
	if len(s.Stages) != 2 || s.Stages[0].Requests != 20 || s.Stages[1].Requests != 40 {
		t.Fatalf("stages %+v", s.Stages)
	}
	if s.BusinessOperations == nil || *s.BusinessOperations != 60 || s.Statuses["200"] != 60 {
		t.Fatalf("business %v, statuses %v", s.BusinessOperations, s.Statuses)
	}
	if s.LatencyMs.Med < 4 || s.TargetStop != nil || s.SloStop != nil {
		t.Fatalf("latency %+v, target stop %v, slo stop %v", s.LatencyMs, s.TargetStop, s.SloStop)
	}
	if got, _ := target.Requests(); got != 60 {
		t.Fatalf("target saw %d requests", got)
	}
}

// Неизвестная движку модель прихода отклоняется до первого запроса: сводка без измерений и обрыв с причиной.
func TestUnsupportedArrivalsAbortBeforeLoad(t *testing.T) {
	target := simtarget.New(2)
	raw := buildJob(t, planSpec{arrivals: "poisson", phases: []phase{{id: "s", duration: 1, from: 10, to: 10}}})
	out := runJob(t, raw, target, 30, Options{})
	if out.code != job.ExitOK || out.exitCode() != "1" || !strings.HasPrefix(out.reason(), "engine_feature") {
		t.Fatalf("code %d, exit %q, reason %q", out.code, out.exitCode(), out.reason())
	}
	if got, _ := target.Requests(); got != 0 || out.summary.Requests != 0 {
		t.Fatalf("target saw %d requests, summary %d", got, out.summary.Requests)
	}
}

// Пуассоновские интервалы — только у открытой модели, а неизвестный вид интервалов движок не угадывает.
func TestPoissonIntervalsRefusedOutsideTheOpenModel(t *testing.T) {
	for _, s := range []planSpec{
		{arrivals: "once", intervals: "poisson", phases: []phase{{id: "smoke", duration: 60, from: 1, to: 1}}},
		{intervals: "bursty", phases: []phase{{id: "s", duration: 1, from: 10, to: 10}}},
	} {
		target := simtarget.New(2)
		out := runJob(t, buildJob(t, s), target, 30, Options{})
		if out.exitCode() != "1" || !strings.HasPrefix(out.reason(), "engine_feature") {
			t.Fatalf("%+v: exit %q, reason %q", s, out.exitCode(), out.reason())
		}
		if got, _ := target.Requests(); got != 0 {
			t.Fatalf("target saw %d requests", got)
		}
	}
}

// once — ровно одна итерация.
func TestOnceRunsOneIteration(t *testing.T) {
	target := simtarget.New(3)
	raw := buildJob(t, planSpec{arrivals: "once", phases: []phase{{id: "smoke", duration: 60, from: 1, to: 1}}})
	out := runJob(t, raw, target, 30, Options{})
	if out.exitCode() != "0" || out.summary.Requests != 1 {
		t.Fatalf("exit %q, requests %d", out.exitCode(), out.summary.Requests)
	}
}

// MAX_SECONDS короче плана: нагрузка обрывается в срок, сводка того, что успели, уходит с исходом обрыва.
func TestMaxSecondsCutsTheRun(t *testing.T) {
	target := simtarget.New(4)
	raw := buildJob(t, planSpec{phases: []phase{{id: "s", duration: 30, from: 10, to: 10}}})
	out := runJob(t, raw, target, 1, Options{})
	if out.code != job.ExitOK || out.exitCode() != "1" || out.reason() != "max_seconds reached" {
		t.Fatalf("code %d, exit %q, reason %q", out.code, out.exitCode(), out.reason())
	}
	if d := out.at.Sub(out.started); d > 3*time.Second {
		t.Fatalf("summary after %v", d)
	}
	if out.summary.Requests < 5 || out.summary.Requests > 11 {
		t.Fatalf("requests %d", out.summary.Requests)
	}
}

// Таймаут шага: ответ не пришёл за timeoutMilliseconds — запрос учтён как timeout со Status 0.
func TestStepTimeoutIsRecorded(t *testing.T) {
	target := simtarget.New(5)
	target.Latency = func(time.Duration, int, *rand.Rand) time.Duration { return time.Hour }
	raw := buildJob(t, planSpec{timeoutMs: 50, phases: []phase{{id: "s", duration: 1, from: 5, to: 5}}})
	out := runJob(t, raw, target, 30, Options{})
	if out.exitCode() != "0" || out.summary.Requests != 5 || failures(out.summary, "timeout") != 5 || out.summary.Statuses["0"] != 5 {
		t.Fatalf("exit %q, requests %d, failures %+v", out.exitCode(), out.summary.Requests, out.summary.Failures)
	}
}

// Задание без plan (например, прежнее со spec) отклоняется до первого запроса: обрыв с понятной причиной.
func TestJobWithoutPlanIsRefused(t *testing.T) {
	target := simtarget.New(6)
	raw := []byte(`{"run_id":"r","spec":{},"secrets":{}}`)
	out := runJob(t, raw, target, 30, Options{})
	if out.exitCode() != "1" || !strings.Contains(out.reason(), "no plan") {
		t.Fatalf("exit %q, reason %q", out.exitCode(), out.reason())
	}
	if got, _ := target.Requests(); got != 0 {
		t.Fatalf("target saw %d requests", got)
	}
}

// Снимок с 16 ступенями длинных id из четырёхбайтных символов не больше
// job.SnapshotMax: старые ступени отброшены, новые и ход прогона на месте.
func TestFitSnapshotDropsOldestStages(t *testing.T) {
	var stages []job.LiveStage
	for i := range 16 {
		id := string([]rune(fmt.Sprintf("%02d", i) + strings.Repeat("😀", 126))) // 128 символов по 4 байта, как id плана
		d := summary.SearchDecision{Stage: id, StartS: float64(i * 20), RPS: 10, Outcome: "pass"}
		stages = append(stages, job.LiveStage{ID: id, StartS: float64(i * 20), DurationS: 20, RPS: 10, Requests: 150, P95Ms: 21.5,
			Verdict: "pass", End: "pass", Decision: &d})
	}
	if full, _ := json.Marshal(job.Snapshot{Stages: stages}); len(full) <= job.SnapshotMax {
		t.Fatalf("the test needs an oversized snapshot, got %d bytes", len(full))
	}
	b, err := job.Snapshot{Schema: "capacitylab.progress/2", ElapsedS: 321, Sent: 7, Stages: stages}.Line()
	var got job.Snapshot
	if err != nil || len(b) > job.SnapshotMax || json.Unmarshal(b, &got) != nil {
		t.Fatalf("%d bytes, %v", len(b), err)
	}
	n := len(got.Stages)
	if got.ElapsedS != 321 || got.Sent != 7 || n == 0 || n == 16 || got.Stages[n-1].ID != stages[15].ID || got.Stages[0].ID != stages[16-n].ID {
		t.Fatalf("kept %d stages, elapsed %d", n, got.ElapsedS)
	}
	// Причины провалов уходят последними, после всех ступеней (live-failures).
	ops := []summary.LiveOperation{{Operation: strings.Repeat("o", 8000), Reasons: map[string]int64{"media": 3}},
		{Operation: "b", Reasons: map[string]int64{strings.Repeat("r", 8000): 1}}}
	b, err = job.Snapshot{ElapsedS: 5, Operations: ops, MediaFailed: map[string]int64{"token": 3}}.Line()
	if err != nil || len(b) > job.SnapshotMax || strings.Contains(string(b), "reasons") || !strings.Contains(string(b), `"media_failed":{"token":3}`) ||
		ops[1].Reasons == nil {
		t.Fatalf("%d bytes %v", len(b), err)
	}
	// Ход прогона уходит, даже если не помещается ни одна ступень.
	huge := []job.LiveStage{{ID: strings.Repeat("ж", 9000), End: "pass"}}
	if b, _ := (job.Snapshot{ElapsedS: 5, Stages: huge}).Line(); len(b) > job.SnapshotMax || strings.Contains(string(b), "stages") {
		t.Fatalf("%s", b)
	}
}
