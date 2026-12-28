package workflow

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
	"capacitylab.dev/engine/internal/plan"
)

type m = map[string]any

func controls(deps []string, before float64) m {
	return m{"maxVisits": 10, "schedule": m{"kind": "dependencies", "steps": deps},
		"repetition": m{"kind": "once"}, "beforeSeconds": before, "afterSeconds": 0,
		"onSuccess": []any{}, "onFailure": []any{}}
}

func request(step, op string, deps []string, before float64, req m) m {
	r := m{"stepId": step, "operationId": op, "parameters": []any{}, "replacements": []any{},
		"successCriteria": []any{m{"left": "$statusCode", "op": "==", "right": 200}}, "outputs": m{}}
	for k, v := range req {
		r[k] = v
	}
	return m{"kind": "request", "request": r, "successCriteria": []any{}, "controls": controls(deps, before)}
}

func operation(id, method, path string, body any) m {
	o := m{"id": id, "method": method, "path": path, "headers": m{}, "expectedStatuses": []any{200},
		"responseChecks": []any{}, "businessRefusals": []any{}}
	if body != nil {
		o["headers"] = m{"content-type": "application/json"}
		o["body"] = m{"kind": "json", "value": body}
	}
	return o
}

// structuredPlan — план с одной структурной программой; leaves — шаги для пределов.
func structuredPlan(t testing.TB, workflows m, entry string, ops []any, inputs m) *plan.Plan {
	t.Helper()
	var leaves []any
	for wid, w := range workflows {
		for _, n := range w.(m)["steps"].([]any) {
			if r, ok := n.(m)["request"].(m); ok {
				leaves = append(leaves, m{"stepId": leafID(wid, r["stepId"].(string)), "operationId": r["operationId"],
					"maxExecutions": 5, "parameters": []any{}, "replacements": []any{}, "successCriteria": []any{}, "outputs": m{}})
			}
		}
	}
	p := m{
		"schema": plan.Schema, "compilerVersion": "test", "loadPlanDigest": "sha256:test",
		"targets": m{"target": "https://t.example"}, "operations": ops,
		"requiredSecretEnv": []any{}, "secrets": []any{},
		"inputSecretEnvironment": m{"PASSWORD": "CAPACITYLAB_SECRET_0"},
		"correlation":            m{"profile": "capacitylab_target_telemetry", "traceContext": "w3c", "loadRunIdHeader": "x-capacitylab-load-run-id"},
		"workflows": []any{m{"id": entry, "deploymentId": "target", "operationId": "a", "role": "load",
			"arrivals": m{"kind": "once"}, "phases": []any{m{"id": "smoke"}},
			"program": m{"id": entry, "name": entry, "inputs": inputs, "steps": leaves,
				"program": m{"entry": entry, "workflows": workflows, "limits": m{"maxRequests": 100, "maxTransitions": 100,
					"maxDepth": 16, "maxConcurrency": 8, "maxDurationSeconds": 300, "maxValueBytes": 65536, "maxDataBytes": 1048576}}}}},
	}
	raw, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := plan.Decode(raw)
	if err != nil {
		t.Fatal(err)
	}
	return decoded
}

type concurrentSender struct {
	mu       sync.Mutex
	inFlight int
	peak     int
	sent     map[string]*Request
	bodies   map[string]string
}

func (s *concurrentSender) Send(_ context.Context, req *Request) (*Response, error) {
	path := strings.TrimPrefix(req.URL, "https://t.example")
	s.mu.Lock()
	s.inFlight++
	s.peak = max(s.peak, s.inFlight)
	s.sent[path] = req
	s.mu.Unlock()
	time.Sleep(20 * time.Millisecond)
	s.mu.Lock()
	s.inFlight--
	s.mu.Unlock()
	return &Response{Status: 200, Header: []Header{{"Content-Type", "application/json"}}, Body: []byte(s.bodies[path])}, nil
}

// Два готовых шага идут одновременно (go test -race), их выходы и выход вложенного workflow
// читают следующие шаги уже после того, как массивы слотов вернулись в пул.
func TestParallelStepsAndNestedOutputs(t *testing.T) {
	workflows := m{
		"par": m{"inputs": m{}, "inputSchema": m{"type": "object", "properties": m{}}, "outputs": m{},
			"steps": []any{
				request("a", "a", []string{}, 0.01, m{"outputs": m{"va": "$response.body#/v"}}),
				request("b", "b", []string{}, 0, m{"outputs": m{"vb": "$response.body#/v"}}),
				request("c", "c", []string{"a", "b"}, 0, m{"replacements": []any{
					m{"target": "/x", "value": "$steps.a.outputs.va"}, m{"target": "/y", "value": "$steps.b.outputs.vb"}}}),
				m{"kind": "call", "stepId": "d", "workflowId": "inner", "arguments": m{}, "outputs": m{},
					"successCriteria": []any{}, "controls": controls([]string{"c"}, 0)},
				request("e", "e", []string{"d"}, 0, m{"parameters": []any{
					m{"in": "header", "name": "X-R", "value": "$workflows.inner.outputs.r"}}}),
			}},
		"inner": m{"inputs": m{}, "inputSchema": m{"type": "object", "properties": m{}},
			"outputs": m{"r": "$steps.i.outputs.r"},
			"steps":   []any{request("i", "i", []string{}, 0, m{"outputs": m{"r": "$response.body#/r"}})}},
	}
	ops := []any{operation("a", "GET", "/a", nil), operation("b", "GET", "/b", nil),
		operation("c", "POST", "/c", m{"x": "", "y": ""}), operation("e", "GET", "/e", nil), operation("i", "GET", "/i", nil)}
	e, err := Load(structuredPlan(t, workflows, "par", ops, m{}), Options{LoadRunID: "r"})
	if err != nil {
		t.Fatal(err)
	}
	for round := 0; round < 3; round++ {
		s := &concurrentSender{sent: map[string]*Request{}, bodies: map[string]string{
			"/a": `{"v":"A"}`, "/b": `{"v":"B"}`, "/c": `{}`, "/i": `{"r":"inner-r"}`, "/e": `{}`}}
		var slept []time.Duration
		var mu sync.Mutex
		out, err := e.Scenario("par").Run(context.Background(), &Iteration{Sender: s,
			Sleep: func(_ context.Context, d time.Duration) error {
				mu.Lock()
				slept = append(slept, d)
				mu.Unlock()
				time.Sleep(d)
				return nil
			}})
		if err != nil || out.Outcome != "completed" {
			t.Fatalf("outcome %+v %v", out, err)
		}
		if s.peak != 2 {
			t.Fatalf("peak in flight %d, want the two ready steps together", s.peak)
		}
		if body := string(s.sent["/c"].Body); body != `{"x":"A","y":"B"}` {
			t.Fatalf("c sent %s", body)
		}
		got := ""
		for _, h := range s.sent["/e"].Header {
			if h.Name == "X-R" {
				got = h.Value
			}
		}
		if got != "inner-r" {
			t.Fatalf("e sent X-R %q", got)
		}
		if len(slept) != 1 || slept[0] != 10*time.Millisecond {
			t.Fatalf("slept %v", slept)
		}
	}
}

// Структурная программа проходит те же проверки загрузки: h2-multiplex с per-iteration, setup-ссылки во входах,
// а StreamReplyOps видит её потоковые шаги.
func TestStructuredProgramLoadChecks(t *testing.T) {
	ops := []any{operation("a", "GET", "/a", nil), operation("seed", "GET", "/seed", nil)}
	schema := m{"type": "object", "properties": m{}}
	raw := func(s string) jsonv.Raw {
		var r jsonv.Raw
		if err := r.UnmarshalJSON([]byte(s)); err != nil {
			t.Fatal(err)
		}
		return r
	}

	multiplex := m{"w": m{"inputs": m{}, "inputSchema": schema, "outputs": m{},
		"steps": []any{request("a", "a", nil, 0, m{"stream": "sse", "streamConfig": m{"transport": "h2-multiplex"}})}}}
	p := structuredPlan(t, multiplex, "w", ops, m{})
	p.Workflows[0].Connections = "per-iteration"
	if _, err := Load(p, Options{LoadRunID: "r"}); err == nil || !strings.Contains(err.Error(), "h2-multiplex") {
		t.Fatalf("per-iteration h2-multiplex: %v", err)
	}

	setupRef := m{"w": m{"inputs": m{"x": m{"kind": "setup", "from": "$steps.seed.outputs.missing"}},
		"inputSchema": schema, "outputs": m{}, "steps": []any{request("a", "a", nil, 0, nil)}}}
	p = structuredPlan(t, setupRef, "w", ops, m{})
	p.Setup = &plan.RoleWorkflow{ID: "setup", DeploymentID: "target", Program: plan.Program{
		ID: "setup", Name: "setup", Inputs: raw("{}"), InputSchema: raw(`{"type":"object","properties":{}}`),
		Steps: []plan.Step{{StepID: "seed", OperationID: "seed", Outputs: raw(`{"known":"$response.body#/known"}`)}}}}
	if _, err := Load(p, Options{LoadRunID: "r"}); err == nil || !strings.Contains(err.Error(), `setup declares no output "missing" of step "seed"`) {
		t.Fatalf("setup input reference: %v", err)
	}

	commands := m{"w": m{"inputs": m{}, "inputSchema": schema, "outputs": m{},
		"steps": []any{request("a", "a", nil, 0, m{"stream": "sse", "streamConfig": m{"commands": []any{
			m{"send": m{"path": "/cmd"}, "reply": m{"pointer": "/id", "equals": 1}, "timeoutMs": 5000},
		}}})}}}
	e, err := Load(structuredPlan(t, commands, "w", ops, m{}), Options{LoadRunID: "r"})
	if err != nil {
		t.Fatal(err)
	}
	if got := e.Scenario("w").StreamReplyOps(); len(got) != 1 || !got["a"] {
		t.Fatalf("StreamReplyOps: %v", got)
	}
}

func TestJavaScriptOnlyRegexFailsTheLoad(t *testing.T) {
	ops := []any{operation("a", "GET", "/a", nil)}
	cases := map[string]m{
		"match lookahead": request("a", "a", []string{}, 0, m{"outputs": m{"x": m{"context": "$response.body",
			"selector": "$[?match(@.n, '(?=a)a')]", "type": "jsonpath"}}}),
		"search back-reference": {"kind": "request", "request": request("a", "a", nil, 0, nil)["request"],
			"successCriteria": []any{m{"kind": "jsonpath", "context": "$response.body", "condition": `$[?search(@.n, '(a)\\1')]`}},
			"controls":        controls([]string{}, 0)},
	}
	for name, node := range cases {
		workflows := m{"w": m{"inputs": m{}, "inputSchema": m{"type": "object", "properties": m{}}, "outputs": m{},
			"steps": []any{node}}}
		_, err := Load(structuredPlan(t, workflows, "w", ops, m{}), Options{LoadRunID: "r"})
		if err == nil || !strings.Contains(err.Error(), "regular expression") || !strings.Contains(err.Error(), "step a") {
			t.Errorf("%s: %v", name, err)
		}
	}
	workflows := m{"w": m{"inputs": m{}, "outputs": m{},
		"inputSchema": m{"type": "object", "properties": m{"n": m{"type": "string", "pattern": "^(?!x)"}}},
		"steps":       []any{request("a", "a", []string{}, 0, nil)}}}
	if _, err := Load(structuredPlan(t, workflows, "w", ops, m{}), Options{LoadRunID: "r"}); err == nil ||
		!strings.Contains(err.Error(), "input schema") {
		t.Errorf("schema lookahead: %v", err)
	}
	// I-Regexp без синтаксиса JS загружается.
	workflows = m{"w": m{"inputs": m{}, "inputSchema": m{"type": "object", "properties": m{}}, "outputs": m{},
		"steps": []any{request("a", "a", []string{}, 0, m{"outputs": m{"x": m{"context": "$response.body",
			"selector": "$[?match(@.n, '[a-z]+.')]", "type": "jsonpath"}}})}}}
	if _, err := Load(structuredPlan(t, workflows, "w", ops, m{}), Options{LoadRunID: "r"}); err != nil {
		t.Errorf("I-Regexp: %v", err)
	}
}

// Значение секрета не попадает в текст ошибки ни при загрузке, ни в итерации.
func TestErrorsNeverHoldSecrets(t *testing.T) {
	const secret = "tokn"
	ops := []any{operation("a", "GET", "/a", nil)}
	workflows := m{"w": m{"inputs": m{}, "inputSchema": m{"type": "object", "properties": m{}}, "outputs": m{},
		"steps": []any{request("a", "a", []string{}, 0, m{"parameters": []any{
			m{"in": "header", "name": "X", "value": "$steps.a.outputs.tokn"}}})}}}
	_, err := Load(structuredPlan(t, workflows, "w", ops, m{}), Options{LoadRunID: "r",
		Secrets: map[string]string{"CAPACITYLAB_SECRET_0": secret}})
	if err == nil || strings.Contains(err.Error(), secret) || !strings.Contains(err.Error(), "[redacted]") {
		t.Fatalf("load error %v", err)
	}
	// Вход-секрет, которого нет в окружении слота, обрывает итерацию; текст без значения.
	workflows = m{"w": m{"inputs": m{"p": m{"kind": "secret", "name": "MISSING"}},
		"inputSchema": m{"type": "object", "properties": m{}}, "outputs": m{},
		"steps": []any{request("a", "a", []string{}, 0, nil)}}}
	e, err := Load(structuredPlan(t, workflows, "w", ops, m{}), Options{LoadRunID: "r",
		Secrets: map[string]string{"CAPACITYLAB_SECRET_0": "input_unavailable"}})
	if err != nil {
		t.Fatal(err)
	}
	_, err = e.Scenario("w").Run(context.Background(), &Iteration{Sender: &concurrentSender{sent: map[string]*Request{}}})
	if err == nil || strings.Contains(err.Error(), "input_unavailable") {
		t.Fatalf("run error %v", err)
	}
}
