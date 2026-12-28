package workflow

import (
	"context"
	"encoding/json"
	"testing"

	"capacitylab.dev/engine/internal/plan"
)

// instantSender отвечает сразу: в замере остаётся только работа исполнителя.
type instantSender struct{}

func (instantSender) Send(context.Context, *Request) (*Response, error) {
	return &Response{Status: 200, Header: []Header{{"Content-Type", "application/json"}}, Body: []byte(`{"id":"a1","n":7}`)}, nil
}

func benchIterations(b *testing.B, p *plan.Plan) {
	e, err := Load(p, Options{LoadRunID: "bench"})
	if err != nil {
		b.Fatal(err)
	}
	prog := e.Scenario("main")
	b.ReportAllocs()
	b.ResetTimer()
	for i := range b.N {
		o, err := prog.Run(context.Background(), &Iteration{Iteration: int64(i), TraceID: "0123456789abcdef0123456789abcdef",
			TraceSeed: "bench", Sender: instantSender{}})
		if err != nil || o.Outcome != "completed" {
			b.Fatal(o, err)
		}
	}
}

// Итерация из трёх шагов: выход первого уходит в следующие, у каждого — критерий статуса.
var benchOps = []any{operation("a", "POST", "/a", m{"q": 1}), operation("b", "GET", "/b/{id}", nil)}

func benchParam() m {
	return m{"parameters": []any{m{"in": "path", "name": "id", "value": "$steps.first.outputs.id"}}}
}

func BenchmarkSimpleIteration(b *testing.B) {
	p := structuredPlan(b, m{"main": m{"steps": []any{}}}, "main", benchOps, m{})
	step := func(id, op string, extra m) m { return request(id, op, nil, 0, extra)["request"].(m) }
	steps := []any{step("first", "a", m{"outputs": m{"id": "$response.body#/id"}}), step("second", "b", benchParam()), step("third", "b", benchParam())}
	p.Workflows[0].Program = decodeProgram(b, m{"id": "main", "name": "main", "steps": steps})
	benchIterations(b, p)
}

func BenchmarkStructuredIteration(b *testing.B) {
	benchIterations(b, structuredPlan(b, m{"main": m{"inputs": m{}, "inputSchema": m{"type": "object", "properties": m{}}, "outputs": m{}, "steps": []any{
		request("first", "a", []string{}, 0, m{"outputs": m{"id": "$response.body#/id"}}),
		request("second", "b", []string{"first"}, 0, benchParam()),
		request("third", "b", []string{"second"}, 0, benchParam()),
	}}}, "main", benchOps, m{}))
}

func decodeProgram(b testing.TB, program m) plan.Program {
	b.Helper()
	raw, err := json.Marshal(program)
	if err != nil {
		b.Fatal(err)
	}
	var out plan.Program
	if err := json.Unmarshal(raw, &out); err != nil {
		b.Fatal(err)
	}
	return out
}
