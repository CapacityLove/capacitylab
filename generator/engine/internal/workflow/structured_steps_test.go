package workflow

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
	"capacitylab.dev/engine/internal/media"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/session"
)

// Структурный workflow исполняет те же шаги, что и список: повторы и паузы клиента, WebSocket, голос, setup.

func graphOf(t *testing.T, ops []any, steps ...any) *plan.Plan {
	t.Helper()
	return structuredPlan(t, m{"main": m{"inputs": m{}, "inputSchema": m{"type": "object", "properties": m{}}, "outputs": m{},
		"steps": steps}}, "main", ops, m{})
}

func runGraph(t *testing.T, p *plan.Plan, it *Iteration) (Outcome, records) {
	t.Helper()
	e, err := Load(p, Options{LoadRunID: "run"})
	if err != nil {
		t.Fatal(err)
	}
	var got records
	it.Recorder = &got
	o, err := e.Scenario("main").Run(context.Background(), it)
	if err != nil {
		t.Fatal(err)
	}
	return o, got
}

var retries = m{"retry": m{"maxAttempts": 3, "on": []any{"503"}, "backoff": "fixed", "delayMs": 1000, "maxDelayMs": 1000,
	"jitter": "none", "respectRetryAfter": false}}

func TestStructuredRetriesSpendTheRequestBudget(t *testing.T) {
	for _, c := range []struct {
		budget  int
		outcome string
		sent    int
	}{{3, "completed", 3}, {2, "failed", 2}} {
		p := graphOf(t, []any{operation("a", "POST", "/a", m{"q": 1})}, request("s", "a", nil, 0, m{"client": retries}))
		p.Workflows[0].Program.Program.Limits.MaxRequests = c.budget
		o, got := runGraph(t, p, &Iteration{Sender: &clientStubSender{statuses: []int{503, 503, 200}},
			Sleep: func(context.Context, time.Duration) error { return nil }})
		if o.Outcome != c.outcome || len(got) != c.sent {
			t.Errorf("бюджет %d: %+v, запросов %d", c.budget, o, len(got))
		}
	}
}

// Ожидание повтора не занимает место параллельного шага: при одном месте второй шаг уходит, пока первый ждёт.
func TestStructuredRetryWaitFreesTheSlot(t *testing.T) {
	p := graphOf(t, []any{operation("a", "POST", "/a", m{"q": 1}), operation("b", "POST", "/b", m{"q": 1})},
		request("slow", "a", []string{}, 0, m{"client": retries}), request("other", "b", []string{}, 0, nil))
	p.Workflows[0].Program.Program.Limits.MaxConcurrency = 1
	sent := make(chan struct{})
	var once sync.Once
	sender := senderFunc(func(r *Request) (*Response, error) {
		if r.Operation == "b" {
			close(sent)
			return &Response{Status: 200}, nil
		}
		status := 200
		once.Do(func() { status = 503 })
		return &Response{Status: status}, nil
	})
	o, _ := runGraph(t, p, &Iteration{Sender: sender, Sleep: func(context.Context, time.Duration) error {
		select {
		case <-sent:
			return nil
		case <-time.After(5 * time.Second):
			return errors.New("второй шаг не ушёл")
		}
	}})
	if o.Outcome != "completed" {
		t.Fatalf("%+v", o)
	}
}

type senderFunc func(*Request) (*Response, error)

func (f senderFunc) Send(_ context.Context, r *Request) (*Response, error) { return f(r) }

func TestStructuredWebsocketStep(t *testing.T) {
	op := operation("ws", "GET", "/ws", nil)
	op["expectedStatuses"], op["websocket"] = []any{101}, true
	step := request("live", "ws", nil, 0, m{"websocket": m{"messages": []any{m{"holdMs": 1000}}},
		"successCriteria": []any{m{"left": "$statusCode", "op": "==", "right": 101}}})
	opened := 0
	o, got := runGraph(t, graphOf(t, []any{op}, step), &Iteration{Sender: senderFunc(func(r *Request) (*Response, error) {
		if r.Websocket != nil {
			opened++
		}
		return &Response{Status: 101, Websocket: &session.WSResult{End: session.Done}}, nil
	})})
	if o.Outcome != "completed" || opened != 1 || len(got) != 1 {
		t.Fatalf("%+v, сессий %d, записей %d", o, opened, len(got))
	}
}

// Звонок не останавливает соседний шаг и может провалить свой.
func TestStructuredVoiceStep(t *testing.T) {
	voice := m{"transport": "livekit", "host": "voice.example.com",
		"livekit": m{"token": "$response.body#/token", "url": "wss://voice.example.com"},
		"turns":   []any{m{"kind": "say", "clip": "tone", "durationMs": 1020}}}
	for _, fail := range []string{"", media.FailToken} {
		beside := make(chan struct{})
		p := graphOf(t, []any{operation("call", "POST", "/call", m{"q": 1}), operation("b", "POST", "/b", m{"q": 1})},
			request("call", "call", []string{}, 0, m{"voice": voice}), request("other", "b", []string{}, 0, nil))
		called := make(chan struct{})
		o, _ := runGraph(t, p, &Iteration{
			Sender: senderFunc(func(r *Request) (*Response, error) {
				if r.Operation == "b" {
					<-called
					close(beside)
				}
				return &Response{Status: 200, Header: []Header{{"Content-Type", "application/json"}}, Body: []byte(`{"token":"t"}`)}, nil
			}),
			Voice: func(context.Context, string, *media.VoiceCall) media.VoiceResult {
				close(called)
				select {
				case <-beside:
					return media.VoiceResult{Fail: fail}
				case <-time.After(5 * time.Second):
					return media.VoiceResult{Fail: "blocked"}
				}
			}})
		want := "completed"
		if fail != "" {
			want = "failed"
		}
		if o.Outcome != want {
			t.Errorf("голос %q: %+v", fail, o)
		}
	}
}

// Структурный setup отдаёт нагрузке выходы своих шагов и укладывается в свой срок.
func TestStructuredSetup(t *testing.T) {
	p := graphOf(t, []any{operation("a", "POST", "/a", m{"q": 1})},
		request("create", "a", nil, 0, m{"outputs": m{"id": "$response.body#/id"}}), request("more", "a", nil, 0, nil))
	load := structuredPlan(t, m{"main": m{"inputs": m{"id": m{"kind": "setup", "from": "$steps.create.outputs.id"}},
		"inputSchema": m{"type": "object", "properties": m{}}, "outputs": m{}, "steps": []any{request("s", "a", nil, 0, nil)}}},
		"main", []any{operation("a", "POST", "/a", m{"q": 1})}, m{})
	load.Setup = &plan.RoleWorkflow{DeploymentID: p.Workflows[0].DeploymentID, Program: p.Workflows[0].Program}
	e, err := Load(load, Options{LoadRunID: "run"})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1000, 0)
	timeouts := []time.Duration{}
	run := func(took time.Duration) Outcome {
		clock := now
		o, err := e.Setup().Run(context.Background(), &Iteration{Role: "setup", Recorder: new(records),
			Now: func() time.Time { return clock }, Deadline: now.Add(20 * time.Second),
			Sender: senderFunc(func(r *Request) (*Response, error) {
				timeouts = append(timeouts, r.Timeout)
				clock = clock.Add(took)
				return &Response{Status: 200, Header: []Header{{"Content-Type", "application/json"}}, Body: []byte(`{"id":"p1"}`)}, nil
			})})
		if err != nil {
			t.Fatal(err)
		}
		return o
	}
	o := run(9 * time.Second)
	if o.Outcome != "completed" {
		t.Fatalf("%+v", o)
	}
	step, _ := o.Outputs.Get("create")
	if s := jsonv.MustStringify(step); s != `{"id":"p1"}` {
		t.Fatalf("выходы %s", s)
	}
	if timeouts[0] != 15*time.Second || timeouts[1] != 10500*time.Millisecond {
		t.Fatalf("сроки %v", timeouts)
	}
	if o := run(20 * time.Second); o.Outcome != "failed" {
		t.Fatalf("срок вышел: %+v", o)
	}
}

// Каждый заход в шаг выбирает паузу клиента заново.
func TestStructuredPausePerVisit(t *testing.T) {
	step := request("s", "a", nil, 0, m{"client": m{"pause": m{"beforeMinMs": 1, "beforeMaxMs": 600000}}})
	controls := step["controls"].(m)
	controls["maxVisits"] = 3
	controls["onSuccess"] = []any{m{"kind": "goto", "name": "again", "target": m{"kind": "step", "stepId": "s"}, "criteria": []any{}}}
	seen := map[time.Duration]bool{}
	runGraph(t, graphOf(t, []any{operation("a", "POST", "/a", m{"q": 1})}, step), &Iteration{Sender: &clientStubSender{},
		Now:   func() time.Time { return time.Unix(0, 0) },
		Sleep: func(_ context.Context, d time.Duration) error { seen[d] = true; return nil }})
	if len(seen) < 2 {
		t.Fatalf("паузы %v", seen)
	}
}

// Пауза перед параллельным шагом не двигает плановое начало, если запрос другого шага уже ушёл; засев у каждого
// захода свой, даже когда заходы идут рядом.
func TestStructuredParallelPauses(t *testing.T) {
	pause := m{"client": m{"pause": m{"beforeMinMs": 1000, "beforeMaxMs": 200000}}}
	call := func(id string) m {
		return m{"kind": "call", "stepId": id, "workflowId": "lib", "arguments": m{}, "outputs": m{}, "successCriteria": []any{},
			"controls": request("x", "a", []string{}, 0, nil)["controls"]}
	}
	empty := m{"type": "object", "properties": m{}}
	p := structuredPlan(t, m{
		"main": m{"inputs": m{}, "inputSchema": empty, "outputs": m{},
			"steps": []any{call("one"), call("two"), request("fast", "b", []string{}, 0, nil)}},
		"lib": m{"inputs": m{}, "inputSchema": empty, "outputs": m{}, "steps": []any{request("s", "a", nil, 0, pause)}},
	}, "main", []any{operation("a", "POST", "/a", m{"q": 1}), operation("b", "POST", "/b", m{"q": 1})}, m{})
	sent := make(chan struct{})
	var mu sync.Mutex
	pauses := map[time.Duration]bool{}
	shifted := false
	runGraph(t, p, &Iteration{
		Sender: senderFunc(func(r *Request) (*Response, error) {
			if r.Operation == "b" {
				close(sent)
			}
			return &Response{Status: 200}, nil
		}),
		ShiftIntended: func(time.Duration) { shifted = true },
		Sleep: func(_ context.Context, d time.Duration) error {
			mu.Lock()
			pauses[d] = true
			mu.Unlock()
			<-sent
			return nil
		}})
	if len(pauses) != 2 || shifted {
		t.Fatalf("паузы %v, сдвиг %v", pauses, shifted)
	}
}

func setupEngine(t *testing.T, input m, steps ...any) (*Engine, Outcome, error) {
	t.Helper()
	p := graphOf(t, []any{operation("a", "POST", "/a", m{"q": 1})}, steps...)
	load := structuredPlan(t, m{"main": m{"inputs": input, "inputSchema": m{"type": "object", "properties": m{}}, "outputs": m{},
		"steps": []any{request("s", "a", nil, 0, nil)}}}, "main", []any{operation("a", "POST", "/a", m{"q": 1})}, m{})
	load.Setup = &plan.RoleWorkflow{DeploymentID: p.Workflows[0].DeploymentID, Program: p.Workflows[0].Program}
	e, err := Load(load, Options{LoadRunID: "run"})
	if err != nil {
		t.Fatal(err)
	}
	body := []byte(`{"id":"` + strings.Repeat("x", 3000) + `"}`)
	o, err := e.Setup().Run(context.Background(), &Iteration{Role: "setup", Recorder: new(records),
		Sender: senderFunc(func(*Request) (*Response, error) {
			return &Response{Status: 200, Header: []Header{{"Content-Type", "application/json"}}, Body: body}, nil
		})})
	return e, o, err
}

// Предел — у выходов, которые нагрузка читает; остальные никуда не идут.
func TestStructuredSetupOutputLimits(t *testing.T) {
	outputs := m{"outputs": m{"id": "$response.body#/id"}}
	steps, reads := []any{}, m{}
	for i := range 22 {
		id := fmt.Sprintf("s%d", i)
		steps = append(steps, request(id, "a", nil, 0, outputs))
		reads[id] = m{"kind": "setup", "from": "$steps." + id + ".outputs.id"}
	}
	if _, _, err := setupEngine(t, reads, steps...); err == nil || !strings.Contains(err.Error(), "s21") {
		t.Fatalf("больше 64 КБ: %v", err)
	}
	delete(reads, "s3")
	if _, o, err := setupEngine(t, reads, steps...); err != nil || o.Outcome != "completed" {
		t.Fatalf("%v %v", o.Outcome, err)
	}
}

func TestSetupMissingOutput(t *testing.T) {
	outputs := m{"outputs": m{"id": "$response.body#/id"}}
	reads := m{"id": m{"kind": "setup", "from": "$steps.second.outputs.id"}}
	first, second := request("first", "a", nil, 0, nil), request("second", "a", nil, 0, outputs)
	e, o, err := setupEngine(t, reads, first, second)
	if err != nil || e.MissingSetupOutput(o) != "" {
		t.Fatalf("%v %q", err, e.MissingSetupOutput(o))
	}
	first["controls"].(m)["onSuccess"] = []any{m{"kind": "end", "name": "stop", "criteria": []any{}}}
	e, o, err = setupEngine(t, reads, first, second)
	if err != nil || o.Outcome != "completed" || e.MissingSetupOutput(o) != "$steps.second.outputs.id" {
		t.Fatalf("%v %+v %q", err, o.Outcome, e.MissingSetupOutput(o))
	}
}
