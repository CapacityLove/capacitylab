//go:build go1.25

package runner

import (
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/job"
)

type rtFunc func(*http.Request) (*http.Response, error)

func (f rtFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func twoChannelJob(t *testing.T, streamConfig m, rate float64, durSec int64) []byte {
	t.Helper()
	ops := []any{op("mcp", "GET", "/sse", []any{200}, nil)}
	st := step("mcp", "mcp", m{
		"stream":          "sse",
		"streamConfig":    streamConfig,
		"successCriteria": []any{m{"left": "$statusCode", "op": "==", "right": 200}},
	})
	return featureJob(t, ops, []any{flow("mcp_wf", "load", rate, durSec, nil, st)}, nil)
}

func TestRunnerTwoChannelSSEEndToEnd(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var mu sync.Mutex
		pipes := map[string]*io.PipeWriter{}
		var seq atomic.Int64
		var cookiesSeen atomic.Int64

		rt := rtFunc(func(req *http.Request) (*http.Response, error) {
			if req.Method == "GET" && req.URL.Path == "/sse" {
				id := fmt.Sprintf("s%d", seq.Add(1))
				pr, pw := io.Pipe()
				mu.Lock()
				pipes[id] = pw
				mu.Unlock()
				go func() {
					_, _ = io.WriteString(pw, "event: endpoint\ndata: /messages?sid="+id+"&range=1..10\n\n")
				}()
				h := http.Header{"Content-Type": []string{"text/event-stream"}}
				h.Add("Set-Cookie", "mcp_sid="+id+"; Path=/")
				return &http.Response{StatusCode: 200, ProtoMajor: 1, Header: h, Body: pr}, nil
			}
			if req.Method == "POST" && req.URL.Path == "/messages" {
				sid := req.URL.Query().Get("sid")
				if c, err := req.Cookie("mcp_sid"); err == nil && c.Value == sid {
					cookiesSeen.Add(1)
				}
				mu.Lock()
				pw := pipes[sid]
				mu.Unlock()
				if pw != nil {
					time.Sleep(10 * time.Millisecond)
					_, _ = io.WriteString(pw, "event: message\ndata: {\"id\":1,\"ok\":true}\n\n")
				}
				return &http.Response{StatusCode: 202, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(""))}, nil
			}
			return &http.Response{StatusCode: 404, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(""))}, nil
		})

		cfg := m{
			"capture": []any{m{"when": m{"event": "endpoint"}, "set": m{"ep": "$data"}}},
			"commands": []any{
				m{"expect": m{"event": "endpoint"}, "timeoutMs": 5000},
				m{
					"send": m{
						"method": "POST", "path": "$session.ep",
						"body": m{"id": 1, "method": "tools/list"}, "statuses": []any{200, 202},
					},
					"reply":     m{"pointer": "/id", "equals": 1},
					"timeoutMs": 5000,
					"name":      "tools_list",
				},
			},
		}
		out := runFeature(t, twoChannelJob(t, cfg, 5, 2), rt, nil, 60)
		if out.code != job.ExitOK {
			t.Fatalf("code=%d reason=%q", out.code, out.reason())
		}
		s := out.summary
		// commands[].send НЕ входят в summary.requests и summary.statuses — 1 запрос на сессию.
		if s.Requests != 10 || s.Statuses["200"] != 10 || s.Statuses["202"] != 0 {
			t.Fatalf("requests=%d statuses=%v, want 10 and only 200:10", s.Requests, s.Statuses)
		}
		if cookiesSeen.Load() != 10 {
			t.Fatalf("cookiesSeen=%d, want 10 (Set-Cookie from GET /sse)", cookiesSeen.Load())
		}
		if s.FailedRate != 0 || s.Stream == nil {
			t.Fatalf("failedRate=%v stream=%+v", s.FailedRate, s.Stream)
		}
		if s.Stream.ReplyUnanswered == nil || *s.Stream.ReplyUnanswered != 0 || s.Stream.ReplyHist == nil {
			t.Fatalf("expected explicit reply_unanswered=0 and reply_hist, got %+v", s.Stream)
		}
		mv := s.Stream.Moves["tools_list"]
		if mv == nil || mv.Step != "mcp" || mv.Sent != 10 || mv.Replies != 10 || mv.Unanswered != 0 || mv.ReplyHist == nil {
			t.Fatalf("unexpected move summary: %+v", mv)
		}
		// stages[].stream.moves не дублирует reply_hist ради бюджета 512 KB, а stages[].steps[].stream не несёт moves.
		if st := s.Stages[0].Stream; st == nil || st.Moves["tools_list"] == nil || st.Moves["tools_list"].ReplyHist != nil {
			t.Fatalf("unexpected stage stream moves: %+v", st)
		}
		if stepSt := s.Stages[0].Steps[0].Stream; stepSt == nil || stepSt.Moves != nil || stepSt.ReplyHist == nil {
			t.Fatalf("unexpected step stage stream: %+v", stepSt)
		}
	})
}

func TestRunnerTwoChannelSSRFAnd5xxTargetStopContract(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var postCount atomic.Int64
		rt := rtFunc(func(req *http.Request) (*http.Response, error) {
			if req.Method == "GET" && req.URL.Path == "/sse" {
				pr, pw := io.Pipe()
				go func() {
					_, _ = io.WriteString(pw, "event: endpoint\ndata: /%2e%2e/admin\n\n")
				}()
				return &http.Response{StatusCode: 200, ProtoMajor: 1, Header: http.Header{"Content-Type": []string{"text/event-stream"}}, Body: pr}, nil
			}
			postCount.Add(1)
			return &http.Response{StatusCode: 503, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("err"))}, nil
		})
		cfg := m{
			"capture": []any{m{"when": m{"event": "endpoint"}, "set": m{"ep": "$data"}}},
			"commands": []any{
				m{"expect": m{"event": "endpoint"}, "timeoutMs": 2000},
				m{"send": m{"method": "POST", "path": "$session.ep", "statuses": []any{200}}, "timeoutMs": 2000},
			},
		}
		out := runFeature(t, twoChannelJob(t, cfg, 2, 1), rt, nil, 30)
		if out.code != job.ExitOK {
			t.Fatalf("code=%d reason=%q", out.code, out.reason())
		}
		if postCount.Load() != 0 {
			t.Fatalf("SSRF refused must not send POST, got %d", postCount.Load())
		}
		s := out.summary
		if s.Stream == nil || s.Stream.Endings["refused"] != 2 {
			t.Fatalf("expected endings.refused=2, got %+v", s.Stream)
		}
		if len(s.Failures) == 0 || s.Failures[0].Reasons["refused"] != 2 {
			t.Fatalf("expected failure reason refused=2, got %+v", s.Failures)
		}
		if s.TargetStop != nil {
			t.Fatalf("refused must not trigger target_stop, got %+v", s.TargetStop)
		}
	})

	// 5xx от commands[].send считается stop.Answered (не target_stop) и пишет точную причину "503" + reply_unanswered.
	synctest.Test(t, func(t *testing.T) {
		rt := rtFunc(func(req *http.Request) (*http.Response, error) {
			if req.Method == "GET" && req.URL.Path == "/sse" {
				pr, _ := io.Pipe()
				return &http.Response{StatusCode: 200, ProtoMajor: 1, Header: http.Header{"Content-Type": []string{"text/event-stream"}}, Body: pr}, nil
			}
			return &http.Response{StatusCode: 503, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("busy"))}, nil
		})
		cfg := m{
			"commands": []any{
				m{
					"send":      m{"method": "POST", "path": "/cmd", "statuses": []any{200, 202}},
					"reply":     m{"pointer": "/ok", "equals": true},
					"timeoutMs": 2000,
					"name":      "call",
				},
			},
		}
		out := runFeature(t, twoChannelJob(t, cfg, 5, 1), rt, nil, 30)
		if out.code != job.ExitOK {
			t.Fatalf("code=%d reason=%q", out.code, out.reason())
		}
		s := out.summary
		if s.TargetStop != nil {
			t.Fatalf("5xx from commands[].send must NOT trigger target_stop, got %+v", s.TargetStop)
		}
		if len(s.Failures) == 0 || s.Failures[0].Reasons["503"] != 5 {
			t.Fatalf("expected failure reason 503=5, got %+v", s.Failures)
		}
		if s.Stream == nil || s.Stream.ReplyUnanswered == nil || *s.Stream.ReplyUnanswered != 5 {
			t.Fatalf("expected reply_unanswered=5, got %+v", s.Stream)
		}
	})
}
