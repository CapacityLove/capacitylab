package workflow

import (
	"context"
	"io"
	"strings"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/session"
)

type streamStubSender struct {
	reply   func(req *Request) (*Response, error)
	seen    []*Request
	records []Record
}

func (s *streamStubSender) Send(_ context.Context, req *Request) (*Response, error) {
	s.seen = append(s.seen, req)
	return s.reply(req)
}

func (s *streamStubSender) Record(r Record) { s.records = append(s.records, r) }

func TestStreamCaptureOutputsToNextStep(t *testing.T) {
	planJSON := `{
		"schema": "capacitylab.load-plan/1",
		"targets": {"default": "https://api.example.com"},
		"correlation": {"profile": "capacitylab_target_telemetry", "traceContext": "w3c", "loadRunIdHeader": "x-capacitylab-load-run-id"},
		"operations": [
			{"id": "turn1", "method": "POST", "path": "/chat/stream", "headers": {"content-type": "application/json"}, "body": {"kind": "json", "value": {"q": "hi"}}, "expectedStatuses": [200]},
			{"id": "turn2", "method": "POST", "path": "/chat/follow", "headers": {"content-type": "application/json"}, "body": {"kind": "json", "value": {"cid": "placeholder"}}, "expectedStatuses": [200]}
		],
		"workflows": [{
			"id": "dialog", "deploymentId": "default", "role": "mix",
			"arrivals": {"kind": "open"},
			"program": {
				"id": "dialog", "name": "dialog",
				"steps": [
					{
						"stepId": "turn1", "operationId": "turn1",
						"stream": "sse",
						"streamConfig": {
							"capture": [{"when": {"event": "meta"}, "on": "first", "set": {"cid": "/conversation_id"}}],
							"expect": [{"all": [{"event": "done"}, {"pointer": "/ok", "equals": true}]}]
						},
						"successCriteria": [{"kind": "simple", "left": "$statusCode", "op": "==", "right": 200}],
						"outputs": {"cid": "$session.cid"}
					},
					{
						"stepId": "turn2", "operationId": "turn2",
						"replacements": [{"target": "/cid", "value": "$steps.turn1.outputs.cid"}],
						"successCriteria": [{"kind": "simple", "left": "$statusCode", "op": "==", "right": 200}]
					}
				]
			}
		}]
	}`
	p, err := plan.Decode([]byte(planJSON))
	if err != nil {
		t.Fatalf("plan.Decode: %v", err)
	}
	eng, err := Load(p, Options{})
	if err != nil {
		t.Fatalf("Load: %v", err)
	}

	// Happy path: turn1 captures cid and satisfies expect -> turn2 sends {"cid":"conv-99"}.
	sender := &streamStubSender{reply: func(req *Request) (*Response, error) {
		if req.Stream {
			body := "event: meta\ndata: {\"conversation_id\":\"conv-99\"}\n\nevent: done\ndata: {\"type\":\"finish\",\"ok\":true}\n\n"
			st := session.ReadWithOptions(io.NopCloser(strings.NewReader(body)), time.Now(), false, func(error) bool { return false },
				session.StreamOptions{Spec: req.StreamSpec, Env: req.StreamEnv})
			return &Response{Status: 200, Stream: st}, nil
		}
		return &Response{Status: 200, Body: []byte(`{"ok":true}`)}, nil
	}}
	out, err := eng.Scenario("dialog").Run(context.Background(), &Iteration{Sender: sender, Recorder: sender})
	if err != nil || out.Outcome != "completed" {
		t.Fatalf("happy path: out=%+v err=%v", out, err)
	}
	if len(sender.seen) != 2 || !strings.Contains(string(sender.seen[1].Body), `"conv-99"`) {
		t.Fatalf("turn2 body: %q", string(sender.seen[1].Body))
	}

	// Missing captured output fails turn1 and skips turn2.
	senderMissing := &streamStubSender{reply: func(req *Request) (*Response, error) {
		body := "event: done\ndata: {\"type\":\"finish\",\"ok\":true}\n\n"
		st := session.ReadWithOptions(io.NopCloser(strings.NewReader(body)), time.Now(), false, func(error) bool { return false },
			session.StreamOptions{Spec: req.StreamSpec, Env: req.StreamEnv})
		return &Response{Status: 200, Stream: st}, nil
	}}
	out, err = eng.Scenario("dialog").Run(context.Background(), &Iteration{Sender: senderMissing, Recorder: senderMissing})
	if err != nil || out.Outcome != "failed" || out.BreakingStep != "turn1" || len(senderMissing.seen) != 1 {
		t.Fatalf("missing output: out=%+v seen=%d err=%v", out, len(senderMissing.seen), err)
	}
}

func TestStructuredStreamingToolLoop(t *testing.T) {
	calls := 0
	var toolBody string
	streamSender := &streamStubSender{reply: func(req *Request) (*Response, error) {
		path := strings.TrimPrefix(req.URL, "https://t.example")
		if path == "/chat" {
			calls++
			var body string
			if calls == 1 {
				body = "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"lookup\",\"arguments\":\"{\\\"city\\\":\\\"Moscow\\\"}\"}}]}}],\"usage\":{\"completion_tokens\":2}}\n\ndata: [DONE]\n\n"
			} else {
				body = "data: {\"choices\":[{\"delta\":{\"content\":\"done\"}}],\"usage\":{\"completion_tokens\":2}}\n\ndata: [DONE]\n\n"
			}
			st := session.ReadWithOptions(io.NopCloser(strings.NewReader(body)), time.Now(), false, func(error) bool { return false },
				session.StreamOptions{Spec: req.StreamSpec, Env: req.StreamEnv})
			return &Response{Status: 200, Stream: st}, nil
		}
		toolBody = string(req.Body)
		return &Response{Status: 200, Body: []byte(`{"ok":true}`)}, nil
	}}
	chat := request("chat", "chat", nil, 0, m{
		"stream":       "sse",
		"streamConfig": m{"pricing": m{"output_per_mtok": 2.0}},
		"outputs":      m{"tools": "$stream.tool_calls", "text": "$stream.text"},
	})
	chat["controls"] = m{
		"maxVisits": 4, "schedule": m{"kind": "sequence"}, "repetition": m{"kind": "once"},
		"beforeSeconds": 0, "afterSeconds": 0, "onFailure": []any{},
		"onSuccess": []any{
			m{"kind": "goto", "name": "more", "target": m{"kind": "step", "stepId": "call_tool"},
				"criteria": []any{m{"kind": "simple", "left": "$steps.chat.outputs.tools#/0/name", "op": "exists"}}},
			m{"kind": "end", "name": "finish",
				"criteria": []any{m{"kind": "simple", "left": "$steps.chat.outputs.tools#/0/name", "op": "not_exists"}}},
		},
	}
	call := request("call_tool", "call", nil, 0, m{
		"replacements": []any{
			m{"target": "/name", "value": "$steps.chat.outputs.tools#/0/name"},
			m{"target": "/arguments", "value": "$steps.chat.outputs.tools#/0/arguments"},
		},
	})
	call["controls"] = m{
		"maxVisits": 4, "schedule": m{"kind": "sequence"}, "repetition": m{"kind": "once"},
		"beforeSeconds": 0, "afterSeconds": 0, "onFailure": []any{},
		"onSuccess": []any{
			m{"kind": "goto", "name": "again", "target": m{"kind": "step", "stepId": "chat"},
				"criteria": []any{m{"kind": "simple", "left": "$statusCode", "op": "==", "right": 200}}},
		},
	}
	workflows := m{"main": m{"inputs": m{}, "inputSchema": m{"type": "object", "properties": m{}}, "outputs": m{},
		"steps": []any{chat, call}}}
	ops := []any{
		operation("chat", "POST", "/chat", m{"stream": true}),
		operation("call", "POST", "/tool", m{"name": "", "arguments": m{"city": ""}}),
	}
	e, err := Load(structuredPlan(t, workflows, "main", ops, m{}), Options{LoadRunID: "r"})
	if err != nil {
		t.Fatal(err)
	}
	out, err := e.Scenario("main").Run(context.Background(), &Iteration{Sender: streamSender, Recorder: streamSender})
	if err != nil || out.Outcome != "completed" {
		bodies := []string{}
		for _, s := range streamSender.seen {
			bodies = append(bodies, s.URL+" "+string(s.Body))
		}
		t.Fatalf("outcome %+v err %v calls=%d toolBody=%q seen=%v records=%+v", out, err, calls, toolBody, bodies, streamSender.records)
	}
	if calls != 2 {
		t.Fatalf("chat visited %d times, want 2", calls)
	}
	if !strings.Contains(toolBody, `"name":"lookup"`) || !strings.Contains(toolBody, `"city":"Moscow"`) {
		t.Fatalf("tool body %s", toolBody)
	}
	var cost int64
	for _, rec := range streamSender.records {
		if rec.Response != nil && rec.Response.Stream != nil {
			st := rec.Response.Stream
			if !st.HasPricing || !st.HasCost || st.CostMicros != 4 {
				t.Fatalf("structured stream pricing/cost: %+v", st)
			}
			cost += st.CostMicros
		}
	}
	if cost != 8 {
		t.Fatalf("total structured cost = %d, want 8 across two visits", cost)
	}
}
