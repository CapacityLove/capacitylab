//go:build go1.25

package runner

import (
	"encoding/json"
	"math"
	"math/rand/v2"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/simtarget"
	"capacitylab.dev/engine/internal/summary"
	"capacitylab.dev/engine/internal/workflow"
)

// Возможности задачи 14 сквозь собранный движок в пузыре testing/synctest: долгие сессии WebSocket (hold,
// keepalive, closed_early, таймаут ответа, отказ апгрейда), потоки SSE (обрыв, hold ленты, таймаут, событие
// ошибки), закрытая модель, фоновые workflow, отметки кеша, setup и teardown. Цель — simtarget без сокетов ОС.

// featureJob — задание с операциями ops и сценариями workflows против http://target.test.
func featureJob(t *testing.T, ops, workflows []any, extra m) []byte {
	t.Helper()
	p := m{
		"schema": plan.Schema, "compilerVersion": "test", "loadPlanDigest": "sha256:features",
		"targets": m{"target": "http://target.test"}, "operations": ops,
		"requiredSecretEnv": []any{}, "secrets": []any{},
		"correlation": m{"profile": "capacitylab_target_telemetry", "traceContext": "w3c", "loadRunIdHeader": "x-capacitylab-load-run-id"},
		"workflows":   workflows,
	}
	for k, v := range extra {
		p[k] = v
	}
	raw, err := json.Marshal(m{"run_id": "run-test", "plan": p, "secrets": m{}})
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func op(id, method, path string, statuses []any, body any) m {
	o := m{"id": id, "method": method, "path": path, "headers": m{}, "expectedStatuses": statuses,
		"responseChecks": []any{}, "businessRefusals": []any{}}
	if body != nil {
		o["body"] = m{"kind": "json", "value": body}
	}
	return o
}

func step(id, operation string, extra m) m {
	s := m{"stepId": id, "operationId": operation, "parameters": []any{}, "replacements": []any{},
		"successCriteria": []any{}, "outputs": m{}}
	for k, v := range extra {
		s[k] = v
	}
	return s
}

// flow — сценарий из шагов steps: role load или background, arrivals open (частота rate весь duration) или своя.
func flow(id, role string, rate float64, duration int64, arrivals m, steps ...any) m {
	phase := "s1"
	if role == "background" {
		phase = "background"
	}
	if arrivals == nil {
		arrivals = m{"kind": "open"}
	}
	return m{"id": id, "deploymentId": "target", "operationId": steps[0].(m)["operationId"], "role": role,
		"arrivals": arrivals, "maxInFlight": 10_000, "drainSeconds": 10,
		"phases": []any{m{"id": phase, "startsAfterSeconds": 0, "durationSeconds": duration,
			"startRateMilli": int64(rate * 1000), "rateMilli": int64(rate * 1000)}},
		"program": m{"id": id, "name": id, "steps": steps}}
}

// realtimeTarget — HTTP-цель и потоки SSE по пути: /chat — поток, остальное — обычные ответы.
type realtimeTarget struct {
	http *simtarget.Target
	sse  *simtarget.SSE
}

func (rt realtimeTarget) RoundTrip(req *http.Request) (*http.Response, error) {
	if strings.HasPrefix(req.URL.Path, "/chat") {
		return rt.sse.RoundTrip(req)
	}
	return rt.http.RoundTrip(req)
}

func runFeature(t *testing.T, raw []byte, target http.RoundTripper, ws *simtarget.WS, maxSeconds int) outcome {
	t.Helper()
	o := Options{StopGrace: time.Second}
	if ws != nil {
		o.DialSession = ws.Dial
	}
	return runJob(t, raw, target, maxSeconds, o)
}

func wsStep(messages []any, extra m) m {
	w := m{"messages": messages}
	for k, v := range extra {
		w[k] = v
	}
	return step("chat", "ws", m{"websocket": w})
}

// 600 сессий по часу: ответ на первое сообщение, час удержания с heartbeat каждые 30 s и ответами на ping
// сервера, прощание. Все доходят до конца, рукопожатие — запрос нагрузки, время ответа — от сообщения.
func TestWebsocketHourLongSessions(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ws := &simtarget.WS{ReplyDelay: 40 * time.Millisecond, Push: 20 * time.Second, Heartbeat: "hb"}
		raw := featureJob(t, []any{op("ws", "GET", "/ws", []any{101}, []any{"hello", nil, "bye"})},
			[]any{flow("chat", "load", 20, 30, nil, wsStep([]any{
				m{"reply": m{"contains": "hello"}, "timeoutMs": 5000},
				m{"holdMs": 3_600_000},
				m{"reply": m{"exactly": "bye"}, "timeoutMs": 5000},
			}, m{"heartbeat": m{"everyMs": 30_000, "send": "hb"},
				"answers": []any{m{"when": m{"pointer": "/type", "equals": "ping"}, "send": `{"type":"pong"}`}}}))}, nil)
		out := runFeature(t, raw, simtarget.New(31), ws, 4000)
		if out.code != job.ExitOK || out.exitCode() != "0" {
			t.Fatalf("code %d, exit %q, reason %q", out.code, out.exitCode(), out.reason())
		}
		s := out.summary
		w := s.Websocket
		if w == nil || w.Sessions != 600 || w.Dropped != 0 || s.Requests != 600 || s.FailedRate != 0 {
			t.Fatalf("websocket %+v, requests %d, failed %v", w, s.Requests, s.FailedRate)
		}
		if w.ReplyMs.Med < 39 || w.ReplyMs.Med > 42 || w.SessionMs.Med < 3600_000 || w.SessionMs.Med > 3601_000 {
			t.Fatalf("reply %+v, session %+v", w.ReplyMs, w.SessionMs)
		}
		sessions, peak, open, heartbeats, pongs := ws.Stats()
		if sessions != 600 || peak != 600 || open != 0 {
			t.Fatalf("sessions %d, peak %d, open %d", sessions, peak, open)
		}
		// 120 heartbeat и 180 ping за час на сессию (± граница).
		if heartbeats < 600*119 || heartbeats > 600*121 || pongs < 600*179 || pongs > 600*181 || w.Messages < 600*181 {
			t.Fatalf("heartbeats %d, pongs %d, messages %d", heartbeats, pongs, w.Messages)
		}
		if st := s.Stages[0].Websocket; st == nil || st.Sessions != 600 {
			t.Fatalf("stage websocket %+v", st)
		}
	})
}

// Сервер закрывает сессию сам через 10 s — closed_early; ответ дольше таймаута — timeout; отказ апгрейда — 503.
func TestWebsocketEndings(t *testing.T) {
	ops := []any{op("ws", "GET", "/ws", []any{101}, []any{"hello", nil})}
	script := []any{m{"reply": m{"contains": "hello"}, "timeoutMs": 1000}, m{"holdMs": 60_000}}
	cases := []struct {
		name   string
		ws     *simtarget.WS
		reason string
	}{
		{"closed_early", &simtarget.WS{CloseAfter: 10 * time.Second}, "closed_early"},
		{"timeout", &simtarget.WS{ReplyDelay: 2 * time.Second}, "timeout"},
		{"refused", &simtarget.WS{Refuse: 503}, "503"},
		// Сервер перестал читать: запись упирается в срок, сессия кончается, прогон отдаёт сводку.
		{"stop_reading", &simtarget.WS{StopReading: true}, "closed_early"},
		// Сообщение больше предела чтения рвёт сессию, а не память генератора.
		{"oversize", &simtarget.WS{Oversize: true}, "closed_early"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				raw := featureJob(t, ops, []any{flow("chat", "load", 5, 10, nil, wsStep(script, nil))}, nil)
				out := runFeature(t, raw, simtarget.New(32), c.ws, 300)
				if out.results != 1 || out.exitCode() != "0" {
					t.Fatalf("results %d, exit %q %q", out.results, out.exitCode(), out.reason())
				}
				s := out.summary
				if s.Requests != 50 || s.FailedRate != 1 || failures(s, c.reason) != 50 {
					t.Fatalf("exit %q %q, requests %d, failed %v, failures %+v, logs %q", out.exitCode(), out.reason(), s.Requests, s.FailedRate, s.Failures, out.logs)
				}
				w := s.Websocket
				dropped := int64(0)
				if c.reason == "closed_early" {
					dropped = 50
				}
				if w == nil || w.Sessions != 50 || w.Dropped != dropped {
					t.Fatalf("websocket %+v", w)
				}
				if c.reason == "refused" && w.ConnectMs.Med != 0 {
					t.Fatalf("refused session has a handshake: %+v", w.ConnectMs)
				}
			})
		})
	}
}

func sseFlow(holdMs, timeoutMs int64) m {
	extra := m{"stream": "sse"}
	if holdMs > 0 {
		extra["streamHoldMs"] = holdMs
	}
	if timeoutMs > 0 {
		extra["timeoutMilliseconds"] = timeoutMs
	}
	return flow("llm", "load", 10, 10, nil, step("ask", "chat", extra))
}

// Потоки SSE: первое событие, события и токены; обрыв после первого токена — stream_error; лента до hold — не
// провал; срок шага — timeout; событие ошибки — stream_error.
func TestSSEStreams(t *testing.T) {
	ops := []any{op("chat", "POST", "/chat", []any{200}, m{"prompt": "hi"})}
	cases := []struct {
		name          string
		sse           *simtarget.SSE
		hold, timeout int64
		reason        string
		events        int64
	}{
		{"done", &simtarget.SSE{Every: 100 * time.Millisecond, Events: 20}, 0, 0, "", 20},
		{"drop", &simtarget.SSE{Every: 100 * time.Millisecond, Events: 20, BreakAfter: 1}, 0, 0, "stream_error", 1},
		{"held", &simtarget.SSE{Every: time.Second, Events: 1000}, 10_500, 0, "", 10},
		{"timeout", &simtarget.SSE{Every: time.Second, Events: 1000}, 0, 3_500, "timeout", 3},
		{"error", &simtarget.SSE{Every: 100 * time.Millisecond, Events: 5, Error: true}, 0, 0, "stream_error", 1},
		// Отказ до заголовков ответа — обрыв потока (детектор target_stop может остановить прогон раньше).
		{"fail", &simtarget.SSE{Fail: true}, 0, 0, "stream_error", 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				raw := featureJob(t, ops, []any{sseFlow(c.hold, c.timeout)}, nil)
				out := runFeature(t, raw, realtimeTarget{http: simtarget.New(33), sse: c.sse}, nil, 300)
				s := out.summary
				st := s.Stream
				want := int64(100)
				if c.name == "fail" {
					want = max(s.Requests, 50)
				}
				if s.Requests != want || st == nil || st.Requests != want || st.Events != want*c.events {
					t.Fatalf("requests %d, stream %+v", s.Requests, st)
				}
				if c.reason == "" {
					if s.FailedRate != 0 {
						t.Fatalf("failures %+v", s.Failures)
					}
				} else if failures(s, c.reason) != want {
					t.Fatalf("failures %+v", s.Failures)
				}
				if c.name == "done" && (st.OutputTokens != 2000 || st.FirstEventMs.Med < 99 || st.FirstEventMs.Med > 101 ||
					st.DurationMs.Med < 1990 || st.DurationMs.Med > 2010 || s.LatencyMs.Med < 1990) {
					t.Fatalf("stream %+v, latency %+v", st, s.LatencyMs)
				}
				if c.name == "held" && (st.DurationMs.Med < 10_490 || st.DurationMs.Med > 10_510) {
					t.Fatalf("held stream %+v", st.DurationMs)
				}
			})
		})
	}
}

// Закрытая модель: 10 пользователей, потолок 5 it/s, разгон 10 s, удержание 60 s, паузы 1–2 s. Частота не
// выше потолка, итераций не больше потолка × секунды, на одного пользователя — не чаще раза в 2 s.
func TestClosedModel(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(34)
		target.Latency = func(time.Duration, int, *rand.Rand) time.Duration { return 100 * time.Millisecond }
		w := flow("users", "load", 5, 70, m{"kind": "closed", "maxRateMilli": 5000, "thinkMinMs": 1000,
			"thinkMaxMs": 2000, "rampUpSeconds": 10, "holdSeconds": 60}, step("get", "get", nil))
		w["maxInFlight"] = 10
		raw := featureJob(t, []any{op("get", "GET", "/", []any{200}, nil)}, []any{w}, nil)
		out := runFeature(t, raw, target, nil, 300)
		if out.code != job.ExitOK || out.exitCode() != "0" {
			t.Fatalf("code %d, exit %q, reason %q", out.code, out.exitCode(), out.reason())
		}
		s := out.summary
		if s.Requests < 250 || s.Requests > 350 || s.FailedRate != 0 {
			t.Fatalf("requests %d, failed %v", s.Requests, s.FailedRate)
		}
		// Ни одна секунда таймлайна не превышает потолок с запасом на ступенчатость.
		for _, p := range s.Timeline {
			if p.RPS > 6 || p.InFlight > 10 {
				t.Fatalf("point %+v", p)
			}
		}
		if len(s.Stages) != 1 || s.Stages[0].BusinessOperations != s.Requests {
			t.Fatalf("stages %+v", s.Stages)
		}
		if !strings.Contains(strings.Join(s.CapabilitiesUsed, ","), "arrivals.closed") {
			t.Fatalf("capabilities %v", s.CapabilitiesUsed)
		}
	})
}

// Фоновый workflow идёт своей частотой и учитывается отдельно: не в запросах нагрузки, не ступенью.
// Ответы с отметкой кеша — в cache_hits по шагам.
func TestBackgroundAndCacheHits(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(35)
		target.Header = http.Header{"Cf-Cache-Status": {"HIT"}}
		raw := featureJob(t, []any{op("get", "GET", "/", []any{200}, nil), op("poll", "GET", "/bg", []any{200}, nil)},
			[]any{flow("load", "load", 10, 30, nil, step("get", "get", nil)),
				flow("poller", "background", 2, 30, nil, step("poll", "poll", nil))}, nil)
		out := runFeature(t, raw, target, nil, 300)
		s := out.summary
		if s.Requests != 300 || len(s.Stages) != 1 || s.Stages[0].Requests != 300 {
			t.Fatalf("requests %d, stages %+v", s.Requests, s.Stages)
		}
		if len(s.Background) != 1 || s.Background[0].Workflow != "poller" || s.Background[0].Iterations != 60 ||
			s.Background[0].Requests != 60 || s.BackgroundIterations == nil || *s.BackgroundIterations != 60 {
			t.Fatalf("background %+v, iterations %v", s.Background, s.BackgroundIterations)
		}
		// Фоновый poller в `workflows` не попадает; длительность итерации load — не короче её запроса.
		if len(s.Workflows) != 1 || s.Workflows[0].Workflow != "load" || s.Workflows[0].Iterations != 300 ||
			s.Workflows[0].DurationMs.P95 < s.LatencyMs.P95 {
			t.Fatalf("workflows %+v, latency %+v", s.Workflows, s.LatencyMs)
		}
		if len(s.CacheHits) != 1 || s.CacheHits[0].Operation != "get" || s.CacheHits[0].Hits != 300 ||
			s.CacheHits[0].Sources["cloudflare"] != 300 {
			t.Fatalf("cache hits %+v", s.CacheHits)
		}
	})
}

// Кеш отвечал промахами — строка с нулём попаданий; ответы без признаков кеша строки не дают.
func TestCacheMissesAreARowWithZeroHits(t *testing.T) {
	for name, c := range map[string]struct {
		header http.Header
		rows   int
	}{
		"miss": {http.Header{"X-Cache": {"MISS"}}, 1},
		"none": {nil, 0},
	} {
		synctest.Test(t, func(t *testing.T) {
			target := simtarget.New(35)
			target.Header = c.header
			raw := featureJob(t, []any{op("get", "GET", "/", []any{200}, nil)},
				[]any{flow("load", "load", 10, 30, nil, step("get", "get", nil))}, nil)
			rows := runFeature(t, raw, target, nil, 300).summary.CacheHits
			if len(rows) != c.rows {
				t.Fatalf("%s: cache hits %+v", name, rows)
			}
			if c.rows == 1 && (rows[0].Hits != 0 || rows[0].Requests != 300 || rows[0].Sources == nil || len(rows[0].Sources) != 0) {
				t.Fatalf("%s: cache hits %+v", name, rows)
			}
		})
	}
}

// Признак кеша в заголовках: источник попадания, промах или ничего.
func TestCacheSource(t *testing.T) {
	for _, c := range []struct{ name, value, want string }{
		{"Cf-Cache-Status", "HIT", "cloudflare"}, {"Cf-Cache-Status", "MISS", summary.CacheMiss},
		{"Cf-Cache-Status", "DYNAMIC", summary.CacheMiss},
		{"X-Vercel-Cache", "STALE", "vercel"}, {"X-Vercel-Cache", "MISS", summary.CacheMiss},
		{"Cache-Status", "edge; hit; ttl=3", "cache_status"}, {"Cache-Status", "edge; fwd=uri-miss; stored", summary.CacheMiss},
		{"Cache-Status", "edge", ""},
		{"X-Cache", "TCP_HIT from a", "x_cache"}, {"X-Cache", "Miss from cloudfront", summary.CacheMiss}, {"X-Cache", "", ""},
		{"Age", "12", "age"}, {"Age", "0", summary.CacheMiss}, {"Age", "x", ""},
		{"Content-Type", "text/html", ""},
	} {
		if got := cacheSource([]workflow.Header{{Name: c.name, Value: c.value}}); got != c.want {
			t.Errorf("%s: %s = %q, want %q", c.name, c.value, got, c.want)
		}
	}
	// Кеши стоят друг за другом: попадание одного важнее промаха другого.
	if got := cacheSource([]workflow.Header{{Name: "Cf-Cache-Status", Value: "MISS"}, {Name: "X-Cache", Value: "HIT"}}); got != "x_cache" {
		t.Errorf("stacked caches: %q", got)
	}
}

// setup и teardown — один раз вне нагрузки, итог в сводке; провал setup обрывает прогон с шагом и статусом.
func TestSetupTeardownInSummary(t *testing.T) {
	role := func(id, operation string) m {
		return m{"id": id, "deploymentId": "target", "program": m{"id": id, "name": id, "steps": []any{step(id, operation, nil)}}}
	}
	ops := []any{op("get", "GET", "/", []any{200}, nil), op("login", "POST", "/login", []any{200}, nil),
		op("logout", "POST", "/logout", []any{200}, nil)}
	synctest.Test(t, func(t *testing.T) {
		raw := featureJob(t, ops, []any{flow("load", "load", 5, 10, nil, step("get", "get", nil))},
			m{"setup": role("login", "login"), "teardown": role("logout", "logout")})
		target := simtarget.New(36)
		out := runFeature(t, raw, target, nil, 300)
		s := out.summary
		if s.Setup == nil || !s.Setup.OK || s.Teardown == nil || !s.Teardown.OK || s.Requests != 50 {
			t.Fatalf("setup %+v, teardown %+v, requests %d", s.Setup, s.Teardown, s.Requests)
		}
		if got, _ := target.Requests(); got != 52 {
			t.Fatalf("target saw %d", got)
		}
	})
	synctest.Test(t, func(t *testing.T) {
		raw := featureJob(t, ops, []any{flow("load", "load", 5, 10, nil, step("get", "get", nil))},
			m{"setup": role("login", "login"), "teardown": role("logout", "logout")})
		target := simtarget.New(37)
		target.Status = func(time.Duration, *rand.Rand) int { return 401 }
		out := runFeature(t, raw, target, nil, 300)
		s := out.summary
		if out.exitCode() != "1" || s.Setup == nil || s.Setup.OK || s.Setup.Step == nil || *s.Setup.Step != "login" ||
			s.Setup.Status != 401 || s.Teardown != nil || s.Requests != 0 {
			t.Fatalf("exit %q, setup %+v, teardown %+v", out.exitCode(), s.Setup, s.Teardown)
		}
	})
}

// Output шага больше 4 КБ: сводка называет шаг, output, размер и предел — и у нагрузки, и у setup.
func TestOversizeOutputIsNamed(t *testing.T) {
	ops := []any{op("get", "GET", "/", []any{200}, nil)}
	list := step("categories", "get", m{"outputs": m{"small": "$response.body#/n", "list": "$response.body#/items"}})
	body := `{"n":1,"items":"` + strings.Repeat("x", 72<<10) + `"}`
	want := summary.OutputLimit{Step: "categories", Output: "list", Bytes: 72 << 10, Limit: 4096}
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(36)
		target.Body = body
		s := runFeature(t, featureJob(t, ops, []any{flow("load", "load", 5, 10, nil, list)}, nil), target, nil, 300).summary
		if len(s.Failures) != 1 || s.Failures[0].Reasons["check"] != 50 || s.Failures[0].OutputLimit == nil ||
			*s.Failures[0].OutputLimit != want {
			t.Fatalf("failures %+v", s.Failures)
		}
	})
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(37)
		target.Body = body
		raw := featureJob(t, ops, []any{flow("load", "load", 5, 10, nil, step("get", "get", nil))}, m{"setup": m{"id": "seed",
			"deploymentId": "target", "program": m{"id": "seed", "name": "seed", "steps": []any{list}}}})
		s := runFeature(t, raw, target, nil, 300).summary
		if s.Setup == nil || s.Setup.OK || s.Setup.OutputLimit == nil || *s.Setup.OutputLimit != want {
			t.Fatalf("setup %+v", s.Setup)
		}
	})
	// Провал по другой причине об output не говорит.
	synctest.Test(t, func(t *testing.T) {
		s := runFeature(t, featureJob(t, ops, []any{flow("load", "load", 5, 10, nil, list)}, nil), simtarget.New(38), nil, 300).summary
		if len(s.Failures) != 1 || s.Failures[0].OutputLimit != nil {
			t.Fatalf("failures %+v", s.Failures)
		}
	})
}

// Длинная единственная ступень делится на четверти: p95 растёт от q1 к q4 вместе с дрейфом цели.
func TestSoakQuarters(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		raw := buildJob(t, planSpec{phases: []phase{{id: "soak", duration: 1200, from: 5, to: 5}}})
		target := simtarget.New(38)
		target.Latency = func(elapsed time.Duration, _ int, rng *rand.Rand) time.Duration {
			ms := math.Max(1, 80+100*elapsed.Seconds()/1200+rng.NormFloat64()*2)
			return time.Duration(ms * float64(time.Millisecond))
		}
		out := runJob(t, raw, target, 1400, Options{})
		q := out.summary.SoakQuarters
		if len(q) != 4 || q[0].Quarter != "q1" || q[3].Quarter != "q4" || q[0].Requests != 1500 || q[0].LatencyHist == nil {
			t.Fatalf("quarters %+v", q)
		}
		if !(q[0].LatencyMs.P95 < q[1].LatencyMs.P95 && q[1].LatencyMs.P95 < q[2].LatencyMs.P95 && q[2].LatencyMs.P95 < q[3].LatencyMs.P95) {
			t.Fatalf("p95 by quarter %v %v %v %v", q[0].LatencyMs, q[1].LatencyMs, q[2].LatencyMs, q[3].LatencyMs)
		}
		if raw2 := buildJob(t, planSpec{phases: []phase{{id: "short", duration: 30, from: 5, to: 5}}}); len(raw2) > 0 {
			if out := runJob(t, raw2, simtarget.New(39), 100, Options{}); out.summary.SoakQuarters != nil {
				t.Fatal("short run has soak quarters")
			}
		}
	})
}

// closeCounter — цель, которая считает CloseIdleConnections своих транспортов.
type closeCounter struct {
	http.RoundTripper
	closes atomic.Int64
}

func (c *closeCounter) CloseIdleConnections() { c.closes.Add(1) }

// connections: per-iteration из плана доходит до пула: каждая итерация закрывает свои соединения; shared — нет.
func TestPerIterationConnectionsFromPlan(t *testing.T) {
	for _, mode := range []string{"per-iteration", "shared"} {
		synctest.Test(t, func(t *testing.T) {
			w := flow("load", "load", 5, 10, nil, step("get", "get", nil))
			w["connections"] = mode
			raw := featureJob(t, []any{op("get", "GET", "/", []any{200}, nil)}, []any{w}, nil)
			target := &closeCounter{RoundTripper: simtarget.New(40)}
			out := runFeature(t, raw, target, nil, 100)
			closes := target.closes.Load()
			if out.summary.Requests != 50 || (mode == "per-iteration" && closes < 50) || (mode == "shared" && closes > 10) {
				t.Fatalf("%s: requests %d, closes %d", mode, out.summary.Requests, closes)
			}
		})
	}
}

// hold сильнее ответа: сообщение с holdMs ничего не отправляет и ответа не ждёт.
func TestWebsocketHoldWinsOverReply(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ws := &simtarget.WS{}
		raw := featureJob(t, []any{op("ws", "GET", "/ws", []any{101}, []any{"x"})},
			[]any{flow("chat", "load", 5, 10, nil, wsStep([]any{m{"holdMs": 2000, "reply": m{"contains": "x"}, "timeoutMs": 500}}, nil))}, nil)
		out := runFeature(t, raw, simtarget.New(41), ws, 300)
		w := out.summary.Websocket
		if out.summary.FailedRate != 0 || w == nil || w.Sessions != 50 || w.Messages != 0 || w.SessionMs.Med < 1999 {
			t.Fatalf("failures %+v, websocket %+v", out.summary.Failures, w)
		}
	})
}

// Закрытая модель, где паузы держат пользователей ниже потолка: задержка отправки — только опоздание таймера,
// секунды достоверны, план ступени равен отправленному.
func TestClosedModelBelowCeilingIsReliable(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := flow("users", "load", 10, 60, m{"kind": "closed", "maxRateMilli": 10_000, "thinkMinMs": 2000,
			"thinkMaxMs": 3000, "rampUpSeconds": 0, "holdSeconds": 60}, step("get", "get", nil))
		w["maxInFlight"] = 5
		raw := featureJob(t, []any{op("get", "GET", "/", []any{200}, nil)}, []any{w}, nil)
		out := runFeature(t, raw, simtarget.New(42), nil, 300)
		s := out.summary
		st := s.Stages[0]
		if s.Requests < 100 || s.Requests > 160 || st.Planned == nil || *st.Planned != s.Requests ||
			st.InvalidSeconds != 0 || st.Unreliable || s.Generator == nil || s.Generator.InvalidSeconds != 0 {
			t.Fatalf("requests %d, stage %+v, generator %+v", s.Requests, st, s.Generator)
		}
		if st.DispatchDelayP99Ms == nil || *st.DispatchDelayP99Ms > 1 {
			t.Fatalf("dispatch delay p99 %v", st.DispatchDelayP99Ms)
		}
	})
}

// Пуассоновские интервалы сквозь движок: тот же план (60 s × 100 it/s — 6 000 итераций), счёт за секунду гуляет
// около 100, а промежутки между тиками не делают секунды недостоверными и не идут в unsent_dispatch.
func TestPoissonArrivals(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(36)
		target.Latency = func(time.Duration, int, *rand.Rand) time.Duration { return 20 * time.Millisecond }
		raw := featureJob(t, []any{op("get", "GET", "/", []any{200}, nil)},
			[]any{flow("load", "load", 100, 60, m{"kind": "open", "intervals": "poisson"}, step("get", "get", nil))}, nil)
		out := runFeature(t, raw, target, nil, 300)
		if out.code != job.ExitOK || out.exitCode() != "0" {
			t.Fatalf("code %d, exit %q, reason %q", out.code, out.exitCode(), out.reason())
		}
		s := out.summary
		if s.Requests != 6_000 || len(s.Stages) != 1 || s.Stages[0].BusinessOperations != 6_000 {
			t.Fatalf("requests %d, stages %+v", s.Requests, s.Stages)
		}
		st := s.Stages[0]
		if (st.UnsentDispatch != nil && *st.UnsentDispatch != 0) || st.InvalidSeconds != 0 {
			t.Fatalf("stage %+v", st)
		}
		if s.Generator != nil && s.Generator.InvalidSeconds != 0 {
			t.Fatalf("generator %+v", s.Generator)
		}
		// Таймлайн может сливать секунды в точки: смотрим разброс частоты, а не ровную полку.
		lo, hi := math.Inf(1), 0.0
		for _, p := range s.Timeline {
			if p.TS >= 1 && p.TS < 59 {
				lo, hi = min(lo, p.RPS), max(hi, p.RPS)
			}
		}
		if hi-lo < 5 {
			t.Fatalf("timeline rps %v..%v: no bursts", lo, hi)
		}
		if !strings.Contains(strings.Join(s.CapabilitiesUsed, ","), "arrivals.poisson") {
			t.Fatalf("capabilities %v", s.CapabilitiesUsed)
		}
	})
}
