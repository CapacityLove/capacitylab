package session

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
)

func parseStreamSpecJSON(t *testing.T, format, rawJSON string) *StreamSpec {
	t.Helper()
	var raw jsonv.Raw
	if err := raw.UnmarshalJSON([]byte(rawJSON)); err != nil {
		t.Fatalf("unmarshal streamConfig: %v", err)
	}
	spec, err := ParseStreamSpec(format, raw)
	if err != nil {
		t.Fatalf("ParseStreamSpec: %v", err)
	}
	spec.Step = "mcp"
	return spec
}

func TestResolveCommandPathSSRF(t *testing.T) {
	base := "https://api.example.com"
	prefixedBase := "https://api.example.com/tenant-a"

	allowed := []struct {
		raw, base string
		vars      map[string]any
		want      string
	}{
		{"$session.ep", base, map[string]any{"ep": "/messages?session_id=abc&range=1..10"}, "https://api.example.com/messages?session_id=abc&range=1..10"},
		{"/sessions/{$session.id}/commands", base, map[string]any{"id": "s_42"}, "https://api.example.com/sessions/s_42/commands"},
		{"/tenant-a/messages?q=a..b", prefixedBase, nil, "https://api.example.com/tenant-a/messages?q=a..b"},
		{"/tenant-a", prefixedBase, nil, "https://api.example.com/tenant-a"},
	}
	for _, tc := range allowed {
		got, ok := resolveCommandPath(tc.raw, tc.base, &state{vars: tc.vars})
		if !ok || got != tc.want {
			t.Errorf("resolveCommandPath(%q, %q) = (%q, %v), want (%q, true)", tc.raw, tc.base, got, ok, tc.want)
		}
	}

	refused := []struct {
		name, raw, base string
		vars            map[string]any
	}{
		{"percent dotdot", "$session.ep", base, map[string]any{"ep": "/%2e%2e/admin"}},
		{"upper percent dotdot", "$session.ep", base, map[string]any{"ep": "/%2E%2E/admin"}},
		{"literal dotdot", "$session.ep", base, map[string]any{"ep": "/a/../admin"}},
		{"backslash prefix", "$session.ep", base, map[string]any{"ep": `/\evil.com/x`}},
		{"percent backslash lower", "$session.ep", base, map[string]any{"ep": "/a/%5c/b"}},
		{"percent backslash upper", "$session.ep", base, map[string]any{"ep": "/a/%5C/b"}},
		{"scheme URL", "$session.ep", base, map[string]any{"ep": "https://169.254.169.254/latest/meta-data"}},
		{"protocol relative", "$session.ep", base, map[string]any{"ep": "//evil.com/path"}},
		{"hash fragment", "$session.ep", base, map[string]any{"ep": "/msg#frag"}},
		{"whitespace", "$session.ep", base, map[string]any{"ep": "/msg path"}},
		{"control crlf", "$session.ep", base, map[string]any{"ep": "/msg\r\nX-Inject: 1"}},
		{"percent nul", "$session.ep", base, map[string]any{"ep": "/msg%00"}},
		{"malformed percent", "$session.ep", base, map[string]any{"ep": "/msg%2"}},
		{"empty interpolated segment", "/sessions/{$session.id}/commands", base, map[string]any{"id": ""}},
		{"slash in interpolated segment", "/sessions/{$session.id}/commands", base, map[string]any{"id": "a/b"}},
		{"dotdot in interpolated segment", "/sessions/{$session.id}/commands", base, map[string]any{"id": ".."}},
		{"unresolved session var", "$session.missing", base, nil},
		{"escape path prefix", "$session.ep", prefixedBase, map[string]any{"ep": "/admin"}},
		{"prefix lookalike", "$session.ep", prefixedBase, map[string]any{"ep": "/tenant-ab/messages"}},
		{"too long", "$session.ep", base, map[string]any{"ep": "/" + strings.Repeat("a", 4096)}},
	}
	for _, tc := range refused {
		if got, ok := resolveCommandPath(tc.raw, tc.base, &state{vars: tc.vars}); ok {
			t.Errorf("%s: expected refusal for %q, got %q", tc.name, tc.raw, got)
		}
	}
}

func TestStreamCommandsLegacyMCPEarlyReplyAndCookie(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pr, pw := io.Pipe()
		var mu sync.Mutex
		var gotCookie, gotPath, gotBody string
		var postCount int

		spec := parseStreamSpecJSON(t, "sse", `{
			"capture": [{"when": {"event": "endpoint"}, "set": {"endpoint": "$data"}}],
			"commands": [
				{"expect": {"event": "endpoint"}, "timeoutMs": 5000},
				{
					"send": {
						"method": "POST",
						"path": "$session.endpoint",
						"body": {"jsonrpc": "2.0", "id": 1, "method": "tools/call"},
						"statuses": [200, 202]
					},
					"reply": {"pointer": "/id", "equals": 1},
					"timeoutMs": 5000,
					"name": "tools_call"
				}
			]
		}`)

		var jarCookies []*http.Cookie
		var jarMu sync.Mutex

		doStream := func(req *http.Request) (*http.Response, error) {
			go func() {
				_, _ = io.WriteString(pw, "event: endpoint\ndata: /messages?session_id=abc&range=1..10\n\n")
			}()
			h := http.Header{}
			h.Add("Set-Cookie", "sid=mcp_secret_cookie; Path=/")
			return &http.Response{StatusCode: 200, ProtoMajor: 1, Header: h, Body: pr}, nil
		}

		cmdDo := func(req *http.Request) (*http.Response, error) {
			b, _ := io.ReadAll(req.Body)
			mu.Lock()
			postCount++
			gotPath = req.URL.RequestURI()
			gotBody = string(b)
			if c, err := req.Cookie("sid"); err == nil {
				gotCookie = c.Value
			}
			mu.Unlock()
			// Ранний ответ приходит в SSE через 15 ms, а HTTP 202 — ещё через 5 ms (на 20 ms).
			time.Sleep(15 * time.Millisecond)
			_, _ = io.WriteString(pw, "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}\n\n")
			time.Sleep(5 * time.Millisecond)
			return &http.Response{StatusCode: 202, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(""))}, nil
		}

		req, _ := http.NewRequest("GET", "https://mcp.example.com/sse", nil)
		_, st, _, err := StreamWithOptions(context.Background(), doStream, req, 0, 0, StreamOptions{
			Spec:             spec,
			BaseURL:          "https://mcp.example.com",
			ExpectedStatuses: map[int]bool{200: true},
			OnHeaders: func(h http.Header) {
				jarMu.Lock()
				jarCookies = append(jarCookies, (&http.Response{Header: h}).Cookies()...)
				jarMu.Unlock()
			},
			CookiesFor: func(*url.URL) []*http.Cookie {
				jarMu.Lock()
				defer jarMu.Unlock()
				return jarCookies
			},
			CommandDo: cmdDo,
		})
		_ = pw.Close()
		if err != nil {
			t.Fatalf("StreamWithOptions error: %v", err)
		}
		if st.End != Done {
			t.Fatalf("End = %q, want %q", st.End, Done)
		}
		if postCount != 1 || gotCookie != "mcp_secret_cookie" || gotPath != "/messages?session_id=abc&range=1..10" {
			t.Fatalf("unexpected POST: count=%d cookie=%q path=%q body=%q", postCount, gotCookie, gotPath, gotBody)
		}
		if len(st.Replies) != 1 || st.Replies[0] != 15*time.Millisecond {
			t.Fatalf("Replies = %v, want [15ms] (captured before 202 at 20ms)", st.Replies)
		}
		if st.ReplyUnanswered != 0 || !st.HasReplySpec {
			t.Fatalf("ReplyUnanswered=%d HasReplySpec=%v, want 0/true", st.ReplyUnanswered, st.HasReplySpec)
		}
		mv := st.Moves["tools_call"]
		if mv == nil || mv.Sent != 1 || len(mv.Replies) != 1 || mv.Replies[0] != 15*time.Millisecond || mv.Unanswered != 0 {
			t.Fatalf("unexpected move: %+v", mv)
		}
	})
}

func TestStreamCommandsTimeoutAbove60s(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pr, pw := io.Pipe()
		spec := parseStreamSpecJSON(t, "sse", `{
			"commands": [
				{
					"send": {"method": "POST", "path": "/slow", "statuses": [200]},
					"timeoutMs": 120000
				}
			]
		}`)
		doStream := func(req *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, ProtoMajor: 1, Header: http.Header{}, Body: pr}, nil
		}
		cmdDo := func(req *http.Request) (*http.Response, error) {
			select {
			case <-time.After(75 * time.Second):
				return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("ok"))}, nil
			case <-req.Context().Done():
				return nil, req.Context().Err()
			}
		}
		req, _ := http.NewRequest("GET", "https://mcp.example.com/sse", nil)
		_, st, d, err := StreamWithOptions(context.Background(), doStream, req, 0, 0, StreamOptions{
			Spec:             spec,
			BaseURL:          "https://mcp.example.com",
			ExpectedStatuses: map[int]bool{200: true},
			CommandDo:        cmdDo,
		})
		_ = pw.Close()
		if err != nil {
			t.Fatalf("err: %v", err)
		}
		if st.End != Done {
			t.Fatalf("End = %q, want done (waited 75s past 60s)", st.End)
		}
		if d < 75*time.Second {
			t.Fatalf("duration = %v, want >= 75s", d)
		}
	})
}

func TestStreamCommandsRefusedClosedEarlyAndErrors(t *testing.T) {
	t.Run("ssrf refused sends no request", func(t *testing.T) {
		pr, pw := io.Pipe()
		spec := parseStreamSpecJSON(t, "sse", `{
			"capture": [{"when": {"event": "endpoint"}, "set": {"endpoint": "$data"}}],
			"commands": [
				{"expect": {"event": "endpoint"}, "timeoutMs": 2000},
				{"send": {"method": "POST", "path": "$session.endpoint", "statuses": [200]}, "timeoutMs": 2000}
			]
		}`)
		called := false
		doStream := func(req *http.Request) (*http.Response, error) {
			go func() { _, _ = io.WriteString(pw, "event: endpoint\ndata: /%2e%2e/admin\n\n") }()
			return &http.Response{StatusCode: 200, ProtoMajor: 1, Header: http.Header{}, Body: pr}, nil
		}
		req, _ := http.NewRequest("GET", "https://mcp.example.com/sse", nil)
		_, st, _, _ := StreamWithOptions(context.Background(), doStream, req, 0, 0, StreamOptions{
			Spec: spec, BaseURL: "https://mcp.example.com", ExpectedStatuses: map[int]bool{200: true},
			CommandDo: func(*http.Request) (*http.Response, error) {
				called = true
				return nil, errors.New("must not be called")
			},
		})
		_ = pw.Close()
		if called {
			t.Fatal("SSRF path must not send HTTP command")
		}
		if st.End != Refused {
			t.Fatalf("End = %q, want refused", st.End)
		}
	})

	t.Run("early EOF during hold fails as closed_early", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			pr, pw := io.Pipe()
			spec := parseStreamSpecJSON(t, "sse", `{"commands": [{"holdMs": 30000}]}`)
			doStream := func(req *http.Request) (*http.Response, error) {
				go func() {
					time.Sleep(5 * time.Second)
					_ = pw.Close()
				}()
				return &http.Response{StatusCode: 200, ProtoMajor: 1, Header: http.Header{}, Body: pr}, nil
			}
			req, _ := http.NewRequest("GET", "https://mcp.example.com/sse", nil)
			_, st, d, _ := StreamWithOptions(context.Background(), doStream, req, 0, 0, StreamOptions{
				Spec: spec, BaseURL: "https://mcp.example.com", ExpectedStatuses: map[int]bool{200: true},
			})
			if st.End != ClosedEarly {
				t.Fatalf("End = %q, want closed_early", st.End)
			}
			if d != 5*time.Second {
				t.Fatalf("duration = %v, want 5s", d)
			}
		})
	})

	t.Run("unexpected send status records CommandStatus and reply_unanswered", func(t *testing.T) {
		pr, pw := io.Pipe()
		spec := parseStreamSpecJSON(t, "sse", `{
			"commands": [{
				"send": {"method": "POST", "path": "/cmd", "statuses": [200, 202]},
				"reply": {"pointer": "/ok", "equals": true},
				"timeoutMs": 2000,
				"name": "do_cmd"
			}]
		}`)
		doStream := func(req *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, ProtoMajor: 1, Header: http.Header{}, Body: pr}, nil
		}
		req, _ := http.NewRequest("GET", "https://mcp.example.com/sse", nil)
		_, st, _, _ := StreamWithOptions(context.Background(), doStream, req, 0, 0, StreamOptions{
			Spec: spec, BaseURL: "https://mcp.example.com", ExpectedStatuses: map[int]bool{200: true},
			CommandDo: func(*http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: 503, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("busy"))}, nil
			},
		})
		_ = pw.Close()
		if st.End != Error || st.CommandStatus != 503 || st.ReplyUnanswered != 1 {
			t.Fatalf("got End=%q CommandStatus=%d ReplyUnanswered=%d, want error/503/1", st.End, st.CommandStatus, st.ReplyUnanswered)
		}
		if mv := st.Moves["do_cmd"]; mv == nil || mv.Sent != 1 || mv.Unanswered != 1 {
			t.Fatalf("unexpected move: %+v", mv)
		}
	})

	t.Run("ring buffer overflow drops oldest without deadlock", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			fl := w.(http.Flusher)
			for i := 0; i < 80; i++ {
				fmt.Fprintf(w, "data: {\"seq\":%d}\n\n", i)
			}
			fl.Flush()
			<-r.Context().Done()
		}))
		defer srv.Close()
		spec := parseStreamSpecJSON(t, "sse", `{
			"commands": [
				{"expect": {"pointer": "/seq", "equals": 79}, "timeoutMs": 3000}
			]
		}`)
		req, _ := http.NewRequest("GET", srv.URL, nil)
		_, st, _, err := StreamWithOptions(context.Background(), srv.Client().Do, req, 0, 0, StreamOptions{
			Spec: spec, BaseURL: srv.URL, ExpectedStatuses: map[int]bool{200: true},
		})
		if err != nil || st.End != Done {
			t.Fatalf("err=%v End=%q, want nil/done", err, st.End)
		}
	})

	t.Run("undefined iteration ref fails cleanly and numeric headers use FormatNumber", func(t *testing.T) {
		st := &state{vars: map[string]any{}, values: map[string]any{"$steps.a.outputs.id": jsonv.Undefined}}
		if _, ok := resolveCommandPath("/items/{$steps.a.outputs.id}", "https://api.example.com", st); ok {
			t.Fatal("expected Undefined ref in path to be rejected")
		}
		if _, ok := resolveJSONTemplate("$steps.a.outputs.id", st); ok {
			t.Fatal("expected Undefined ref in JSON body to be rejected")
		}
		spec := parseStreamSpecJSON(t, "sse", `{
			"commands": [{
				"send": {"method": "POST", "path": "/cmd", "headers": {"X-Limit": 1000000}}
			}]
		}`)
		if got := spec.Commands[0].Send.Headers[0][1]; got != "1000000" {
			t.Fatalf("header X-Limit = %q, want 1000000", got)
		}
	})
}
