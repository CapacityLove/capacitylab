package offline_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/offline"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/runner"
	"capacitylab.dev/engine/internal/simtarget"
	"capacitylab.dev/engine/internal/summary"
)

type m = map[string]any

// writePlan — план из одного шага GET / против https://target.test: rate итераций/с в течение seconds.
// Операция кладёт секрет TOKEN (слот CAPACITYLAB_SECRET_0) в заголовок: так видно, что секреты из файла дошли до движка.
func writePlan(t *testing.T, dir string, rate float64, seconds int64) string {
	t.Helper()
	return writePlanWith(t, dir, rate, seconds, nil)
}

// writePlanWith — тот же план с полями верхнего уровня extra (search, adaptiveHold, stopConditions, telemetry).
func writePlanWith(t *testing.T, dir string, rate float64, seconds int64, extra m) string {
	t.Helper()
	step := m{"stepId": "get", "operationId": "get", "parameters": []any{}, "replacements": []any{},
		"successCriteria": []any{m{"left": "$statusCode", "op": "==", "right": 200}}, "outputs": m{}}
	p := m{
		"schema": plan.Schema, "compilerVersion": "test", "loadPlanDigest": "sha256:offline-test",
		"targets": m{"target": "https://target.test"},
		"operations": []any{m{"id": "get", "method": "GET", "path": "/", "headers": m{},
			"expectedStatuses": []any{200}, "responseChecks": []any{}, "businessRefusals": []any{}}},
		"requiredSecretEnv": []any{}, "secrets": []any{m{"operationId": "get", "name": "TOKEN", "env": "CAPACITYLAB_SECRET_0",
			"placement": m{"kind": "header", "name": "x-token"}}},
		"correlation": m{"profile": "capacitylab_target_telemetry", "traceContext": "w3c", "loadRunIdHeader": "x-capacitylab-load-run-id"},
		"workflows": []any{m{"id": "w", "deploymentId": "target", "operationId": "get", "role": "load",
			"arrivals": m{"kind": "open"}, "maxInFlight": 10_000,
			"drainSeconds": 10, "program": m{"id": "w", "name": "w", "steps": []any{step}},
			"phases": []any{m{"id": "s1", "startsAfterSeconds": 0, "durationSeconds": seconds,
				"startRateMilli": int64(rate * 1000), "rateMilli": int64(rate * 1000)}}}},
	}
	for k, v := range extra {
		p[k] = v
	}
	raw, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "plan.json")
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// tokenTarget — simtarget, который запоминает, пришёл ли секрет.
type tokenTarget struct {
	*simtarget.Target
	bad int
}

func (tt *tokenTarget) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Header.Get("x-token") != "s3cret" {
		tt.bad++
	}
	return tt.Target.RoundTrip(req)
}

type run struct {
	code    int
	summary summary.Summary
	lines   []string
	logs    []string
	bad     int
}

// offlineRun — офлайн-прогон по файлам против simtarget; stopAfter > 0 закрывает stop через столько времени
// (то же, что делает SIGTERM в cmd).
func offlineRun(t *testing.T, seconds int64, stopAfter time.Duration) run {
	t.Helper()
	dir := t.TempDir()
	cfg := offline.Config{PlanPath: writePlan(t, dir, 20, seconds), SummaryPath: filepath.Join(dir, "summary.json"),
		SecretsPath: filepath.Join(dir, "secrets.json"), RunID: "offline_test"}
	if err := os.WriteFile(cfg.SecretsPath, []byte(`{"CAPACITYLAB_SECRET_0":"s3cret"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	target := &tokenTarget{Target: simtarget.New(1)}
	var out run
	stop := make(chan struct{})
	if stopAfter > 0 {
		time.AfterFunc(stopAfter, func() { close(stop) })
	}
	var stdout bytes.Buffer
	logf := func(s string) { out.logs = append(out.logs, s) }
	load := runner.Load(runner.Options{NewRoundTripper: func() http.RoundTripper { return target }, Logf: logf})
	out.code = offline.Run(context.Background(), cfg, load, stop, &stdout, logf)
	sc := bufio.NewScanner(&stdout)
	for sc.Scan() {
		out.lines = append(out.lines, sc.Text())
	}
	body, err := os.ReadFile(cfg.SummaryPath)
	if err != nil {
		t.Fatalf("summary file: %v", err)
	}
	if err := json.Unmarshal(body, &out.summary); err != nil {
		t.Fatalf("summary: %v", err)
	}
	if strings.Contains(string(body), "s3cret") || strings.Contains(strings.Join(out.lines, ""), "s3cret") {
		t.Fatal("secret in the summary or stdout")
	}
	out.bad = target.bad
	return out
}

func result(t *testing.T, lines []string) offline.Result {
	t.Helper()
	if len(lines) == 0 {
		t.Fatal("no stdout")
	}
	var r offline.Result
	if err := json.Unmarshal([]byte(lines[len(lines)-1]), &r); err != nil || r.Schema != offline.ResultSchema {
		t.Fatalf("last line %q: %v", lines[len(lines)-1], err)
	}
	return r
}

// План до конца: снимки раз в секунду строками stdout, сводка summary/2 в файле, исход completed.
func TestOfflineRunWritesSummaryAndSnapshots(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		out := offlineRun(t, 10, 0)
		if out.code != offline.ExitOK {
			t.Fatalf("exit %d, logs %v", out.code, out.logs)
		}
		if r := result(t, out.lines); r.Outcome != "completed" || r.RunID != "offline_test" {
			t.Fatalf("result %+v", r)
		}
		if out.summary.Schema != summary.Schema || out.summary.Requests != 200 {
			t.Fatalf("summary schema %q, requests %d", out.summary.Schema, out.summary.Requests)
		}
		if out.bad != 0 {
			t.Fatalf("%d requests without the secret", out.bad)
		}
		snapshots := 0
		for _, l := range out.lines[:len(out.lines)-1] {
			if !strings.Contains(l, `"schema":"capacitylab.progress/2"`) {
				t.Fatalf("stdout line %q", l)
			}
			snapshots++
		}
		if snapshots < 9 {
			t.Fatalf("%d snapshots", snapshots)
		}
	})
}

// Путь SIGTERM: stop на 10-й секунде прогона в 60 s — нагрузка встаёт, сводка того, что успели, исход stopped.
func TestOfflineRunStopsOnSignal(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		out := offlineRun(t, 60, 10*time.Second)
		if out.code != offline.ExitOK {
			t.Fatalf("exit %d, logs %v", out.code, out.logs)
		}
		if r := result(t, out.lines); r.Outcome != "stopped" || r.Reason != "stopped" {
			t.Fatalf("result %+v", r)
		}
		if d := time.Since(start); d > 15*time.Second {
			t.Fatalf("run took %v after the stop at 10 s", d)
		}
		if n := out.summary.Requests; n < 180 || n > 220 {
			t.Fatalf("requests %d, want about 200 (20/s for 10 s)", n)
		}
	})
}

// Плохие входы — код 2 до нагрузки, сводки нет.
func TestOfflineRunRefusesBadInput(t *testing.T) {
	dir := t.TempDir()
	plan := writePlan(t, dir, 1, 1)
	bad := filepath.Join(dir, "bad.json")
	if err := os.WriteFile(bad, []byte(`{"TOKEN": 1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	cases := []offline.Config{
		{PlanPath: filepath.Join(dir, "missing.json"), SummaryPath: filepath.Join(dir, "s.json")},
		{PlanPath: plan, SummaryPath: filepath.Join(dir, "no-dir", "s.json")},
		{PlanPath: plan, SummaryPath: filepath.Join(dir, "s.json"), SecretsPath: bad},
		{PlanPath: plan},
	}
	for i, cfg := range cases {
		code := offline.Run(context.Background(), cfg, nil, nil, &bytes.Buffer{}, func(string) {})
		if code != offline.ExitUsage {
			t.Errorf("case %d: exit %d", i, code)
		}
	}
}

// Битый план — обрыв с кодом 1, но сводка (пустая) записана и исход назван.
func TestOfflineRunAbortsOnBadPlan(t *testing.T) {
	dir := t.TempDir()
	cfg := offline.Config{PlanPath: filepath.Join(dir, "plan.json"), SummaryPath: filepath.Join(dir, "s.json")}
	if err := os.WriteFile(cfg.PlanPath, []byte(`{"schema":"nope"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	var stdout bytes.Buffer
	code := offline.Run(context.Background(), cfg, runner.Load(runner.Options{}), nil, &stdout, func(string) {})
	if code != offline.ExitAborted {
		t.Fatalf("exit %d", code)
	}
	if r := result(t, strings.Split(strings.TrimSpace(stdout.String()), "\n")); r.Outcome != "aborted" || r.Reason == "" {
		t.Fatalf("result %+v", r)
	}
	if _, err := os.Stat(cfg.SummaryPath); err != nil {
		t.Fatalf("summary: %v", err)
	}
}

// Секреты, открытые группе или всем, — предупреждение в лог; прогон идёт.
func TestOfflineRunWarnsOnOpenSecretsFile(t *testing.T) {
	dir := t.TempDir()
	cfg := offline.Config{PlanPath: filepath.Join(dir, "plan.json"), SummaryPath: filepath.Join(dir, "s.json"),
		SecretsPath: filepath.Join(dir, "secrets.json")}
	if err := os.WriteFile(cfg.PlanPath, []byte(`{"schema":"nope"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfg.SecretsPath, []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(cfg.SecretsPath, 0o644); err != nil {
		t.Fatal(err)
	}
	var logs []string
	offline.Run(context.Background(), cfg, runner.Load(runner.Options{}), nil, &bytes.Buffer{}, func(s string) { logs = append(logs, s) })
	if !strings.Contains(strings.Join(logs, "\n"), "readable by group or others (mode 0644)") {
		t.Fatalf("logs %v", logs)
	}
}

// Задача 21a: офлайн-образ Enterprise ищет ёмкость и экспортирует прогон в OTel Collector клиента без Worker и без
// сервиса. Цель держит 200 it/s (10 обработчиков по 50 ms ± 5%), поиск 20…400 с точностью 20%: граница найдена в
// пределах точности, ход идёт строками stdout, приёмник получает метрики, span каждой ступени поиска и span прогона с
// заголовком из файла секретов, сводка считает ушедшее. Значение заголовка не попадает ни в сводку, ни в stdout.
func TestOfflineSearchExportsToCollector(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		dir := t.TempDir()
		cfg := offline.Config{SummaryPath: filepath.Join(dir, "summary.json"), SecretsPath: filepath.Join(dir, "secrets.json"), RunID: "offline_search"}
		cfg.PlanPath = writePlanWith(t, dir, 20, 60, m{
			"search":         m{"fromMilli": 20_000, "toMilli": 400_000, "precision": 0.2},
			"adaptiveHold":   m{"minSeconds": 20},
			"stopConditions": m{"windowSeconds": 3600, "conditions": []any{m{"label": "SLO", "bounds": []any{m{"metric": "latency", "percentile": 95, "maxMs": 250}}}}},
			"telemetry": m{"otlp": m{"endpoint": "https://otel.corp.internal", "headers": []any{m{"name": "api-key", "env": "CAPACITYLAB_SECRET_1"}}},
				"traces": m{"exportRatio": 0.01, "propagateSampled": 1}},
		})
		if err := os.WriteFile(cfg.SecretsPath, []byte(`{"CAPACITYLAB_SECRET_0":"s3cret","CAPACITYLAB_SECRET_1":"otlp-s3cret"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		target := simtarget.New(7)
		target.Workers = 10
		target.Latency = func(_ time.Duration, _ int, rng *rand.Rand) time.Duration {
			return time.Duration(50 * (1 + 0.05*(2*rng.Float64()-1)) * float64(time.Millisecond))
		}
		recv := &simtarget.OTLP{}
		var stdout bytes.Buffer
		var logs []string
		logf := func(s string) { logs = append(logs, s) }
		load := runner.Load(runner.Options{NewRoundTripper: func() http.RoundTripper { return target }, OTLPTransport: recv,
			RequestTimeout: 30 * time.Second, Logf: logf})
		if code := offline.Run(context.Background(), cfg, load, nil, &stdout, logf); code != offline.ExitOK {
			t.Fatalf("exit %d, logs %v", code, logs)
		}
		lines := strings.Split(strings.TrimSpace(stdout.String()), "\n")
		if r := result(t, lines); r.Outcome != "completed" {
			t.Fatalf("result %+v", r)
		}
		body, err := os.ReadFile(cfg.SummaryPath)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(body), "otlp-s3cret") || strings.Contains(stdout.String(), "otlp-s3cret") {
			t.Fatal("OTLP header value in the summary or stdout")
		}
		var s summary.Summary
		if err := json.Unmarshal(body, &s); err != nil {
			t.Fatal(err)
		}
		if s.Search == nil || s.Search.LastPass == nil || s.Search.FirstFail == nil {
			t.Fatalf("search %+v", s.Search)
		}
		if lp, ff := *s.Search.LastPass, *s.Search.FirstFail; s.Search.End != "precision" || lp < 200*0.8 || lp > 200 || ff < 200*0.95 || (ff-lp)/lp > 0.2 {
			t.Fatalf("search end %s, boundary %v…%v, true 200", s.Search.End, lp, ff)
		}
		if s.OTLP == nil || s.OTLP.Exported.Points == 0 || s.OTLP.Exported.Seconds == 0 || s.OTLP.Dropped.Points != 0 || s.OTLP.LastError != "" {
			t.Fatalf("otlp %+v", s.OTLP)
		}
		t.Logf("search %s %v…%v, %d stages, otlp %+v", s.Search.End, *s.Search.LastPass, *s.Search.FirstFail, len(s.Search.Decisions), *s.OTLP)
		stages, runs := 0, 0
		for _, sp := range recv.Spans() {
			switch {
			case strings.HasPrefix(sp.Name, "stage "):
				stages++
			case sp.Name == "capacitylab run":
				runs++
			}
		}
		if stages != len(s.Search.Decisions) || runs != 1 {
			t.Fatalf("stage spans %d for %d search stages, run spans %d", stages, len(s.Search.Decisions), runs)
		}
		if len(recv.Metrics("http.client.request.duration")) == 0 {
			t.Fatal("no request duration metric")
		}
		for _, h := range recv.Headers() {
			if h.Get("Api-Key") != "otlp-s3cret" {
				t.Fatalf("receiver header %q", h.Get("Api-Key"))
			}
		}
		progress := 0
		for _, l := range lines[:len(lines)-1] {
			if strings.Contains(l, `"schema":"capacitylab.progress/2"`) {
				progress++
			}
		}
		if progress < 60 {
			t.Fatalf("%d progress lines", progress)
		}
	})
}
