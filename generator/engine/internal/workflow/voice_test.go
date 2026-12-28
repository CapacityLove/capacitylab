package workflow

import (
	"context"
	"io"
	"strings"
	"testing"

	"capacitylab.dev/engine/internal/media"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/session"
)

type voiceRecord struct {
	op     string
	failed bool
	reason string
}

type voiceStubSender struct {
	reply   func(req *Request) (*Response, error)
	records []voiceRecord
}

func (s *voiceStubSender) Send(_ context.Context, req *Request) (*Response, error) {
	return s.reply(req)
}
func (s *voiceStubSender) Record(r Record) {
	s.records = append(s.records, voiceRecord{op: r.Operation, failed: r.Failed, reason: r.Reason})
}

func TestVoiceStepResolvesReferencesAndRunsTurns(t *testing.T) {
	planJSON := `{
		"schema": "capacitylab.load-plan/1",
		"compilerVersion": "test",
		"loadPlanDigest": "sha256:test",
		"targets": {"target": "https://voice.example.com"},
		"operations": [{"id": "call", "method": "POST", "path": "/voice-sessions", "headers": {"content-type": "application/json"}, "body": {"kind": "json", "value": {"channel": "web"}}, "expectedStatuses": [200]}],
		
		"requiredSecretEnv": [],
		"secrets": [],
		"correlation": {"profile": "capacitylab_target_telemetry", "traceContext": "w3c", "loadRunIdHeader": "x-capacitylab-load-run-id"},
		"workflows": [{
			"id": "callflow", "deploymentId": "target", "role": "load",
			"arrivals": {"kind": "once"},
			"phases": [{"id": "smoke", "startsAfterSeconds": 0, "durationSeconds": 60, "startRateMilli": 1000, "rateMilli": 1000}],
			"maxInFlight": 1, "drainSeconds": 10,
			"program": {"id": "callflow", "name": "callflow", "steps": [{
				"stepId": "call", "operationId": "call",
				"parameters": [{"in": "header", "name": "Origin", "value": "https://load.example.com"}, {"in": "cookie", "name": "sid", "value": "cookie-1"}],
				"successCriteria": [{"kind": "simple", "left": "$statusCode", "op": "==", "right": 200}],
				"outputs": {"token": "$response.body#/token"},
				"voice": {
					"transport": "livekit", "host": "voice.example.com",
					"livekit": {"token": "$response.body#/token", "url": "$response.body#/url"},
					"turns": [
						{"kind": "say", "clip": "tone", "durationMs": 1020},
						{"kind": "listen", "timeoutMs": 5000, "silenceMs": 500, "thresholdDb": -40}
					]
				}
			}]}
		}]
	}`
	p, err := plan.Decode([]byte(planJSON))
	if err != nil {
		t.Fatalf("plan.Decode: %v", err)
	}
	eng, err := Load(p, Options{LoadRunID: "r1"})
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	var got *media.VoiceCall
	sender := &voiceStubSender{reply: func(req *Request) (*Response, error) {
		return &Response{Status: 200, Body: []byte(`{"token":"tok-secret","url":"wss://voice.example.com"}`)}, nil
	}}
	out, err := eng.Scenario("callflow").Run(context.Background(), &Iteration{
		Sender: sender, Recorder: sender,
		Voice: func(_ context.Context, step string, call *media.VoiceCall) media.VoiceResult {
			got = call
			return media.VoiceResult{Turns: 1, Completed: 1, TurnMs: []float64{400}, SpeechMs: []float64{1200}, Media: media.Result{Connected: true}}
		},
	})
	if err != nil || out.Outcome != "completed" {
		t.Fatalf("outcome %+v err %v", out, err)
	}
	if got == nil || got.Spec.LiveKit.Token != "tok-secret" || got.Spec.LiveKit.URL != "wss://voice.example.com" {
		t.Fatalf("resolved call %+v", got)
	}
	if got.Headers.Get("Origin") != "https://load.example.com" {
		t.Fatalf("headers %v", got.Headers)
	}
	if len(got.Cookies) != 1 || got.Cookies[0].Name != "sid" || got.Cookies[0].Value != "cookie-1" {
		t.Fatalf("cookies %+v", got.Cookies)
	}
	if len(sender.records) != 1 || sender.records[0].failed {
		t.Fatalf("records %+v", sender.records)
	}
}

func TestVoiceRuntimeHostMismatchAndFailure(t *testing.T) {
	makePlan := func(voiceJSON string) *plan.Plan {
		raw := `{
			"schema": "capacitylab.load-plan/1",
			"compilerVersion": "test", "loadPlanDigest": "sha256:test",
			"targets": {"target": "https://voice.example.com"},
			"operations": [{"id": "call", "method": "POST", "path": "/voice", "headers": {"content-type": "application/json"}, "body": {"kind": "json", "value": {}}, "expectedStatuses": [200]}],
			"requiredSecretEnv": [], "secrets": [],
			"correlation": {"profile": "capacitylab_target_telemetry", "traceContext": "w3c", "loadRunIdHeader": "x-capacitylab-load-run-id"},
			"workflows": [{"id": "callflow", "deploymentId": "target", "role": "load", "arrivals": {"kind": "once"},
				"phases": [{"id": "smoke", "startsAfterSeconds": 0, "durationSeconds": 60, "startRateMilli": 1000, "rateMilli": 1000}],
				"maxInFlight": 1, "drainSeconds": 10,
				"program": {"id": "callflow", "name": "callflow", "steps": [{"stepId": "call", "operationId": "call",
					"successCriteria": [{"kind": "simple", "left": "$statusCode", "op": "==", "right": 200}],
					"voice": ` + voiceJSON + `}]}}]
		}`
		p, err := plan.Decode([]byte(raw))
		if err != nil {
			t.Fatalf("plan.Decode: %v", err)
		}
		return p
	}
	voice := `{"transport":"livekit","host":"voice.example.com","livekit":{"token":"$response.body#/token","url":"$response.body#/url"},"turns":[{"kind":"say","clip":"tone","durationMs":1020}]}`
	eng, err := Load(makePlan(voice), Options{LoadRunID: "r1"})
	if err != nil {
		t.Fatal(err)
	}
	called := false
	sender := &voiceStubSender{reply: func(req *Request) (*Response, error) {
		return &Response{Status: 200, Body: []byte(`{"token":"tok-security","url":"wss://other.example.com"}`)}, nil
	}}
	out, err := eng.Scenario("callflow").Run(context.Background(), &Iteration{
		Sender: sender, Recorder: sender,
		Voice: func(_ context.Context, step string, call *media.VoiceCall) media.VoiceResult {
			called = true
			return media.VoiceResult{Turns: 1, Completed: 1}
		},
	})
	if err != nil || out.Outcome != "failed" || out.BreakingStep != "call" || called {
		t.Fatalf("host mismatch: out=%+v called=%v err=%v", out, called, err)
	}
	if len(sender.records) != 1 || !sender.records[0].failed || sender.records[0].reason != media.FailConnect {
		t.Fatalf("records %+v", sender.records)
	}
}

// Keep imports used in this test file.
var _ = io.NopCloser
var _ = strings.NewReader
var _ = session.Done
