package workflow

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/plan"
)

type clientStubSender struct {
	statuses []int
	seen     []*Request
}

func (s *clientStubSender) Send(_ context.Context, req *Request) (*Response, error) {
	s.seen = append(s.seen, req)
	status := 200
	if len(s.statuses) > 0 {
		status = s.statuses[0]
		s.statuses = s.statuses[1:]
	}
	return &Response{Status: status, Header: []Header{{"Content-Type", "application/json"}}, Body: []byte("{\"v\":\"ok\"}")}, nil
}

type clientRecorder struct{ records []Record }

func (r *clientRecorder) Record(rec Record) { r.records = append(r.records, rec) }

func clientPlan(t *testing.T, step map[string]any, segment string) *plan.Plan {
	t.Helper()
	if step["successCriteria"] == nil {
		step["successCriteria"] = []any{m{"left": "$statusCode", "op": "==", "right": 200}}
	}
	p := m{
		"schema": plan.Schema, "compilerVersion": "test", "loadPlanDigest": "sha256:test",
		"targets": m{"target": "https://t.example"},
		"operations": []any{m{"id": "op", "method": "POST", "path": "/x", "headers": m{"content-type": "application/json"},
			"body": m{"kind": "json", "value": m{"id": "fixed"}}, "expectedStatuses": []any{200},
			"responseChecks": []any{}, "businessRefusals": []any{}}},
		"requiredSecretEnv": []any{}, "secrets": []any{},
		"correlation":      m{"profile": "capacitylab_target_telemetry", "traceContext": "w3c", "loadRunIdHeader": "x-capacitylab-load-run-id"},
		"executionSegment": segment, "executionSegmentSequence": "0,1/2,1",
		"workflows": []any{m{"id": "w", "deploymentId": "target", "operationId": "op", "role": "load",
			"arrivals": m{"kind": "open"}, "phases": []any{m{"id": "s", "startsAfterSeconds": 0, "durationSeconds": 30, "startRateMilli": 1000, "rateMilli": 1000}},
			"maxInFlight": 1, "drainSeconds": 10,
			"program": m{"id": "w", "name": "w", "steps": []any{step}}}},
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

func runPauses(t *testing.T, p *plan.Plan, runID, key string) ([]time.Duration, []time.Duration) {
	t.Helper()
	eng, err := Load(p, Options{LoadRunID: runID})
	if err != nil {
		t.Fatal(err)
	}
	sender := &clientStubSender{}
	rec := &clientRecorder{}
	var slept []time.Duration
	shifted := time.Duration(0)
	out, err := eng.Scenario("w").Run(context.Background(), &Iteration{
		Sender: sender, Recorder: rec, IterationKey: key,
		ShiftIntended: func(d time.Duration) { shifted = d },
		Sleep: func(_ context.Context, d time.Duration) error {
			slept = append(slept, d)
			return nil
		},
	})
	if err != nil || out.Outcome != "completed" {
		t.Fatalf("outcome %+v err %v", out, err)
	}
	return slept, []time.Duration{shifted}
}

func TestClientPauseDeterministicAcrossRunsAndParts(t *testing.T) {
	step := m{
		"stepId": "s", "operationId": "op",
		"client": m{"pause": m{"beforeMinMs": 100, "beforeMaxMs": 500, "afterMinMs": 1000, "afterMaxMs": 3000}},
	}
	p := clientPlan(t, step, "0:1/2")
	slept1, shift1 := runPauses(t, p, "run-a", "tick:1")
	slept2, shift2 := runPauses(t, p, "run-a", "tick:1")
	if len(slept1) != 2 || slept1[0] != slept2[0] || slept1[1] != slept2[1] || shift1[0] != shift2[0] {
		t.Fatalf("same run not reproducible: %v vs %v, shift %v/%v", slept1, slept2, shift1, shift2)
	}
	if shift1[0] != slept1[0] {
		t.Fatalf("intended shift %v, before pause %v", shift1[0], slept1[0])
	}
	if slept1[0] < 100*time.Millisecond || slept1[0] > 500*time.Millisecond || slept1[1] < time.Second || slept1[1] > 3*time.Second {
		t.Fatalf("pauses out of range: %v", slept1)
	}
	other, _ := runPauses(t, p, "run-b", "tick:1")
	if other[0] == slept1[0] && other[1] == slept1[1] {
		t.Fatalf("different run gave identical pauses %v", other)
	}
	part2 := clientPlan(t, step, "1/2:1")
	partPauses, _ := runPauses(t, part2, "run-a", "tick:1")
	if partPauses[0] == slept1[0] && partPauses[1] == slept1[1] {
		t.Fatalf("different parts gave identical pauses %v", partPauses)
	}
}

func TestClientRetryAttemptsAndOneMaterializedRequest(t *testing.T) {
	step := m{
		"stepId": "s", "operationId": "op",
		"client":  m{"retry": m{"maxAttempts": 3, "on": []any{"503"}, "backoff": "fixed", "delayMs": 0, "maxDelayMs": 0, "jitter": "none", "respectRetryAfter": true}},
		"outputs": m{"v": "$response.body#/v"},
	}
	p := clientPlan(t, step, "")
	eng, err := Load(p, Options{LoadRunID: "run-retry"})
	if err != nil {
		t.Fatal(err)
	}
	sender := &clientStubSender{statuses: []int{503, 200}}
	rec := &clientRecorder{}
	var slept []time.Duration
	out, err := eng.Scenario("w").Run(context.Background(), &Iteration{
		Sender: sender, Recorder: rec, IterationKey: "tick:1",
		Sleep: func(_ context.Context, d time.Duration) error { slept = append(slept, d); return nil },
	})
	if err != nil || out.Outcome != "completed" {
		t.Fatalf("outcome %+v err %v", out, err)
	}
	if len(sender.seen) != 2 || len(rec.records) != 2 || !rec.records[0].Failed || rec.records[0].Reason != "503" || rec.records[1].Failed {
		t.Fatalf("attempt counts seen=%d records=%+v", len(sender.seen), rec.records)
	}
	if string(sender.seen[0].Body) != string(sender.seen[1].Body) || sender.seen[0].URL != sender.seen[1].URL {
		t.Fatalf("request changed between attempts: %q vs %q", sender.seen[0].Body, sender.seen[1].Body)
	}
	traceparent := func(req *Request) string {
		for _, h := range req.Header {
			if h.Name == "traceparent" {
				return h.Value
			}
		}
		return ""
	}
	if traceparent(sender.seen[0]) == "" || traceparent(sender.seen[0]) == traceparent(sender.seen[1]) {
		t.Fatalf("retry reused traceparent span-id: %q vs %q", traceparent(sender.seen[0]), traceparent(sender.seen[1]))
	}
	if len(slept) != 0 {
		t.Fatalf("waits %v", slept)
	}
}

func TestClientAfterPauseDoesNotRewriteBusinessRefusal(t *testing.T) {
	step := m{
		"stepId": "s", "operationId": "op",
		"client": m{"pause": m{"afterMinMs": 50, "afterMaxMs": 50}},
	}
	p := clientPlan(t, step, "")
	refusals := []plan.Refusal{{ID: "sold_out", Statuses: []int{409}}}
	p.Operations[0].BusinessRefusals = &refusals
	eng, err := Load(p, Options{LoadRunID: "run-refused"})
	if err != nil {
		t.Fatal(err)
	}
	rec := &clientRecorder{}
	out, err := eng.Scenario("w").Run(context.Background(), &Iteration{
		Sender: &clientStubSender{statuses: []int{409}}, Recorder: rec, IterationKey: "tick:1",
		Sleep: func(_ context.Context, _ time.Duration) error { return context.DeadlineExceeded },
	})
	if err != nil || out.Outcome != "refused" {
		t.Fatalf("outcome %+v err %v, want refused", out, err)
	}
	if len(rec.records) != 1 || !rec.records[0].Refused || rec.records[0].Failed {
		t.Fatalf("records %+v", rec.records)
	}
}

func TestClientPlanRejectsNullAndEmptyClient(t *testing.T) {
	for _, raw := range []string{`{"client":{}}`, `{"client":{"pause":null}}`, `{"client":{"retry":null}}`} {
		var step plan.Step
		if err := json.Unmarshal([]byte(raw), &step); err == nil {
			t.Fatalf("%s: expected plan error", raw)
		}
	}
}

func TestClientRetryAfterOnlyCurrentResponseAndCapped(t *testing.T) {
	step := m{
		"stepId": "s", "operationId": "op",
		"client": m{"retry": m{"maxAttempts": 3, "on": []any{"429", "503"}, "backoff": "exponential", "delayMs": 100, "maxDelayMs": 2000, "jitter": "none", "respectRetryAfter": true}},
	}
	p := clientPlan(t, step, "")
	eng, err := Load(p, Options{LoadRunID: "run-ra"})
	if err != nil {
		t.Fatal(err)
	}
	// custom sender with Retry-After headers: 429 -> 10s, then 503 without header, then 200
	var seen int
	var slept []time.Duration
	s := senderWith(func(req *Request) *Response {
		seen++
		switch seen {
		case 1:
			return &Response{Status: 429, Header: []Header{{"Retry-After", "10"}}}
		case 2:
			return &Response{Status: 503}
		default:
			return &Response{Status: 200, Body: []byte("{\"v\":\"ok\"}")}
		}
	})
	out, err := eng.Scenario("w").Run(context.Background(), &Iteration{
		Sender: s, Recorder: &clientRecorder{}, IterationKey: "tick:1",
		Sleep: func(_ context.Context, d time.Duration) error { slept = append(slept, d); return nil },
	})
	if err != nil || out.Outcome != "completed" {
		t.Fatalf("outcome %+v err %v", out, err)
	}
	want := []time.Duration{2 * time.Second, 200 * time.Millisecond}
	if fmt.Sprint(slept) != fmt.Sprint(want) {
		t.Fatalf("waits %v, want %v", slept, want)
	}
}

type funcSender func(*Request) *Response

func (s funcSender) Send(_ context.Context, req *Request) (*Response, error) { return s(req), nil }

func senderWith(fn func(*Request) *Response) Sender { return funcSender(fn) }
