package workflow

import (
	"context"
	"strings"
	"testing"
)

func structuredOneStep(t *testing.T, ops []any, node m, outputs m) *Engine {
	t.Helper()
	workflows := m{"w": m{"inputs": m{}, "inputSchema": m{"type": "object", "properties": m{}}, "outputs": outputs,
		"steps": []any{node}}}
	e, err := Load(structuredPlan(t, workflows, "w", ops, m{}), Options{LoadRunID: "r"})
	if err != nil {
		t.Fatal(err)
	}
	return e
}

// Структурная программа просит тело, только если его читает хоть одно её выражение: критерий, выход, XPath,
// шаблон или проверка ответа операции.
func TestStructuredProgramAsksForTheBodyOnlyWhenItReadsIt(t *testing.T) {
	plain := []any{operation("a", "GET", "/a", nil)}
	checked := operation("a", "GET", "/a", nil)
	checked["responseChecks"] = []any{m{"kind": "text_contains", "expected": "v"}}
	withCriterion := func(c m) m {
		n := request("a", "a", []string{}, 0, nil)
		n["successCriteria"] = []any{c}
		return n
	}
	for name, c := range map[string]struct {
		ops  []any
		node m
		want bool
	}{
		"status only":    {plain, request("a", "a", []string{}, 0, nil), false},
		"header output":  {plain, request("a", "a", []string{}, 0, m{"outputs": m{"h": "$response.header.content-type"}}), false},
		"body output":    {plain, request("a", "a", []string{}, 0, m{"outputs": m{"v": "$response.body#/v"}}), true},
		"template":       {plain, request("a", "a", []string{}, 0, m{"outputs": m{"v": "x-{$response.body#/v}"}}), true},
		"node criterion": {plain, withCriterion(m{"left": "$response.body#/v", "op": "==", "right": "A"}), true},
		"response check": {[]any{checked}, request("a", "a", []string{}, 0, nil), true},
	} {
		e := structuredOneStep(t, c.ops, c.node, m{})
		s := &concurrentSender{sent: map[string]*Request{}, bodies: map[string]string{"/a": `{"v":"A"}`}}
		out, err := e.Scenario("w").Run(context.Background(), &Iteration{Sender: s})
		if err != nil || out.Outcome != "completed" {
			t.Fatalf("%s: outcome %+v %v", name, out, err)
		}
		if got := s.sent["/a"].ReadBody; got != c.want {
			t.Errorf("%s: ReadBody %v, want %v", name, got, c.want)
		}
	}
}

// План, который увёл бы запрос с origin цели, отклоняется до первого запроса, даже если Worker его пропустил.
func TestLoadRejectsPathsAndTargetsOffTheOrigin(t *testing.T) {
	load := func(target, path string) error {
		p := structuredPlan(t, m{"w": m{"inputs": m{}, "inputSchema": m{"type": "object", "properties": m{}}, "outputs": m{},
			"steps": []any{request("a", "a", []string{}, 0, nil)}}}, "w", []any{operation("a", "GET", path, nil)}, m{})
		p.Targets["target"] = target
		_, err := Load(p, Options{LoadRunID: "r"})
		return err
	}
	for _, target := range []string{"https://t.example", "http://t.example:8080", "https://t.example/"} {
		if err := load(target, "//a?x=https://evil.example"); err != nil {
			t.Errorf("%s: %v", target, err)
		}
	}
	for _, path := range []string{"", "a", ".evil.example/a", "@evil.example/a", ":8080/a", "{host}/a"} {
		if err := load("https://t.example", path); err == nil || !strings.Contains(err.Error(), `must start with "/"`) {
			t.Errorf("path %q: %v", path, err)
		}
	}
	for _, target := range []string{"", "https:", "t.example", "ftp://t.example", "https://u:p@t.example",
		"https://t.example/api", "https://t.example?x=1", "https://t.example#x"} {
		if err := load(target, "/a"); err == nil || !strings.Contains(err.Error(), "must be an http(s) origin") {
			t.Errorf("target %q: %v", target, err)
		}
	}
}

// Итоговый адрес сверяется с origin цели и перед самой отправкой.
func TestRequestURLStaysOnTheTargetOrigin(t *testing.T) {
	e := structuredOneStep(t, []any{operation("a", "GET", "/a", nil)}, request("a", "a", []string{}, 0, nil), m{})
	r := &run{e: e, prog: e.Scenario("w")}
	sr := e.Scenario("w").requests()[0]
	if _, full, err := r.urlOf(sr, &target{path: "/a?b=1"}); err != nil || full != "https://t.example/a?b=1" {
		t.Fatalf("%q %v", full, err)
	}
	for _, path := range []string{".evil.example/a", "@evil.example/a", ":8080/a"} {
		if _, full, err := r.urlOf(sr, &target{path: path}); err == nil {
			t.Errorf("%s allowed", full)
		}
	}
}

// Структурный шаг с output больше предела называет его своим id из LOAD/, а не id листа программы.
func TestStructuredStepNamesTheOversizeOutput(t *testing.T) {
	e := structuredOneStep(t, []any{operation("a", "GET", "/a", nil)},
		request("a", "a", []string{}, 0, m{"outputs": m{"list": "$response.body#/v"}}), m{})
	s := &concurrentSender{sent: map[string]*Request{}, bodies: map[string]string{"/a": `{"v":"` + strings.Repeat("x", 5000) + `"}`}}
	rec := &clientRecorder{}
	if out, err := e.Scenario("w").Run(context.Background(), &Iteration{Sender: s, Recorder: rec}); err != nil || out.Outcome != "failed" {
		t.Fatalf("outcome %+v %v", out, err)
	}
	want := OutputLimit{Step: "a", Output: "list", Bytes: 5000, Limit: 4096}
	if len(rec.records) != 1 || rec.records[0].OutputLimit == nil || *rec.records[0].OutputLimit != want {
		t.Fatalf("records %+v", rec.records)
	}
}
