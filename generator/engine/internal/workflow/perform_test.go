package workflow

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/plan"
)

type oneAnswer struct{ resp Response }

func (s oneAnswer) Send(context.Context, *Request) (*Response, error) { r := s.resp; return &r, nil }

type records []Record

func (r *records) Record(rec Record) { *r = append(*r, rec) }

// Scenario: The same step in a list and in a graph. Один и тот же ответ оба обхода судят и учитывают одинаково.
func TestOneStepIsJudgedAlikeInBothWalks(t *testing.T) {
	order := operation("a", "POST", "/a", m{"q": 1})
	order["businessRefusals"] = []any{m{"statuses": []any{409}}}
	fields := m{"outputs": m{"id": "$response.body#/id"}}
	programs := map[string]*plan.Plan{}
	graph := func() *plan.Plan {
		return structuredPlan(t, m{"main": m{"inputs": m{}, "inputSchema": m{"type": "object", "properties": m{}}, "outputs": m{},
			"steps": []any{request("first", "a", []string{}, 0, fields)}}}, "main", []any{order}, m{})
	}
	programs["graph"] = graph()
	list := graph()
	list.Workflows[0].Program = decodeProgram(t, m{"id": "main", "name": "main",
		"steps": []any{request("first", "a", nil, 0, fields)["request"]}})
	programs["list"] = list
	for _, c := range []struct {
		status        int
		body, outcome string
		record        string
	}{
		{200, `{"id":"a1"}`, "completed", "failed=false refused=false reason= limit=false"},
		{500, `{}`, "failed", "failed=true refused=false reason=500 limit=false"},
		{409, `{}`, "refused", "failed=false refused=true reason= limit=false"},
		{200, `{}`, "failed", "failed=true refused=false reason=check limit=false"},
		{200, `{"id":"` + strings.Repeat("x", 5000) + `"}`, "failed", "failed=true refused=false reason=check limit=true"},
	} {
		for walk, p := range programs {
			e, err := Load(p, Options{LoadRunID: "run"})
			if err != nil {
				t.Fatal(err)
			}
			var got records
			o, err := e.Scenario("main").Run(context.Background(), &Iteration{TraceSeed: "s", Recorder: &got,
				Sender: oneAnswer{Response{Status: c.status, Header: []Header{{"Content-Type", "application/json"}}, Body: []byte(c.body)}}})
			if err != nil || o.Outcome != c.outcome || len(got) != 1 {
				t.Fatalf("%s %d: %+v %v, записей %d", walk, c.status, o, err, len(got))
			}
			r := got[0]
			if s := fmt.Sprintf("failed=%v refused=%v reason=%s limit=%v", r.Failed, r.Refused, r.Reason, r.OutputLimit != nil); s != c.record {
				t.Errorf("%s %d: %s, ждали %s", walk, c.status, s, c.record)
			}
		}
	}
}

// Пауза после шага выдерживается и тогда, когда запрос не собрался: иначе пользователь закрытой модели спешит.
func TestPauseAfterAStepThatWasNotSent(t *testing.T) {
	e, err := Load(clientPlan(t, m{"stepId": "s", "operationId": "op",
		"client":     m{"pause": m{"afterMinMs": 5000, "afterMaxMs": 5000}},
		"parameters": []any{m{"in": "cookie", "name": "sid", "value": "bad value"}}}, "0:1"), Options{LoadRunID: "run"})
	if err != nil {
		t.Fatal(err)
	}
	var slept []time.Duration
	var got records
	o, err := e.Scenario("w").Run(context.Background(), &Iteration{Recorder: &got, Sender: oneAnswer{Response{Status: 200}},
		Sleep: func(_ context.Context, d time.Duration) error { slept = append(slept, d); return nil }})
	if err != nil || o.Outcome != "failed" || len(got) != 0 || len(slept) != 1 || slept[0] != 5*time.Second {
		t.Fatalf("%+v %v, записей %d, паузы %v", o, err, len(got), slept)
	}
}

type pages int

func (p *pages) Send(context.Context, *Request) (*Response, error) {
	*p++
	return &Response{Status: 200, Header: []Header{{"Content-Type", "application/json"}},
		Body: fmt.Appendf(nil, `{"cursor":"c%d"}`, *p)}, nil
}

// Выход, который читает выход своего же шага, видит прошлый заход, а не этот.
func TestAnOutputReadsThePreviousVisit(t *testing.T) {
	page := request("page", "a", nil, 0, m{"outputs": m{"cursor": "$response.body#/cursor", "prev": m{"x": "$steps.page.outputs.cursor"}}})
	controls := page["controls"].(m)
	controls["maxVisits"] = 2
	controls["onSuccess"] = []any{m{"kind": "goto", "name": "again", "target": m{"kind": "step", "stepId": "page"},
		"criteria": []any{m{"kind": "simple", "left": "$response.body#/cursor", "op": "==", "right": "c1"}}}}
	use := request("use", "b", nil, 0, m{"replacements": []any{m{"target": "/v", "value": "$steps.page.outputs.prev"}}})
	e, err := Load(structuredPlan(t, m{"main": m{"inputs": m{}, "inputSchema": m{"type": "object", "properties": m{}}, "outputs": m{},
		"steps": []any{page, use}}}, "main", []any{operation("a", "POST", "/a", m{"q": 1}), operation("b", "POST", "/b", m{"v": 1})}, m{}),
		Options{LoadRunID: "run"})
	if err != nil {
		t.Fatal(err)
	}
	last := &lastBody{next: new(pages)}
	if o, err := e.Scenario("main").Run(context.Background(), &Iteration{Sender: last, Recorder: new(records)}); err != nil || o.Outcome != "completed" {
		t.Fatalf("%+v %v", o, err)
	}
	if last.body != `{"v":{"x":"c1"}}` {
		t.Fatalf("ушло %s", last.body)
	}
}

type lastBody struct {
	next *pages
	body string
}

func (s *lastBody) Send(ctx context.Context, r *Request) (*Response, error) {
	s.body = string(r.Body)
	return s.next.Send(ctx, r)
}
