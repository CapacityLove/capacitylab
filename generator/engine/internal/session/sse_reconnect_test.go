package session

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func TestSSEReconnectLastEventIDAndRetry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		spec := &StreamSpec{
			Format: "sse",
			Reconnect: &ReconnectSpec{
				MaxAttempts:  3,
				Delay:        200 * time.Millisecond,
				RespectRetry: true,
				OnBroken:     true,
			},
		}
		var gotHeaders []string
		var callTimes []time.Time
		calls := 0
		do := func(req *http.Request) (*http.Response, error) {
			calls++
			gotHeaders = append(gotHeaders, req.Header.Get("Last-Event-ID"))
			callTimes = append(callTimes, time.Now())
			if calls == 1 {
				// Dispatches id: 42 + retry: 300, then partial uncommitted id: 43 before drop!
				pr, pw := io.Pipe()
				go func() {
					_, _ = io.WriteString(pw, "id: 42\nretry: 300\ndata: first\n\nid: 43\ndata: partial")
					_ = pw.CloseWithError(errors.New("connection reset"))
				}()
				return &http.Response{StatusCode: 200, ProtoMajor: 2, Body: pr, Header: http.Header{"X-Init": {"1"}}}, nil
			}
			// Second connection stays open until hold expires (30s).
			pr, pw := io.Pipe()
			go func() {
				_, _ = io.WriteString(pw, "id: 44\ndata: resumed\n\n")
				<-req.Context().Done()
				_ = pw.CloseWithError(req.Context().Err())
			}()
			return &http.Response{StatusCode: 200, ProtoMajor: 2, Body: pr}, nil
		}

		req, _ := http.NewRequest("GET", "https://example.com/events", nil)
		resp, st, _, err := StreamWithOptions(context.Background(), do, req, 2*time.Second, 0,
			StreamOptions{Spec: spec, ExpectedStatuses: map[int]bool{200: true}})
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if resp.Header.Get("X-Init") != "1" {
			t.Fatalf("expected initial response headers, got %+v", resp.Header)
		}
		if st.End != Held || st.Reconnects != 1 || st.ReconnectFailed != 0 || st.Events != 2 || st.ProtoMajor != 2 {
			t.Fatalf("unexpected stream result: %+v", st)
		}
		if gotHeaders[0] != "" || gotHeaders[1] != "42" {
			t.Fatalf("Last-Event-ID headers = %v; want [\"\" \"42\"] (uncommitted 43 must NOT be sent)", gotHeaders)
		}
		if delta := callTimes[1].Sub(callTimes[0]); delta < 300*time.Millisecond {
			t.Fatalf("retry delay was %v, want >= 300ms", delta)
		}
	})
}

func TestSSEReconnectDeadlineInBackoffAndExhausted(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		// 1. Deadline expires during 5s backoff on a hold: 2s feed -> Held (not failure).
		spec := &StreamSpec{
			Format: "sse",
			Reconnect: &ReconnectSpec{
				MaxAttempts:  3,
				Delay:        5 * time.Second,
				RespectRetry: true,
				OnBroken:     true,
			},
		}
		do := func(req *http.Request) (*http.Response, error) {
			pr, pw := io.Pipe()
			go func() {
				time.Sleep(1 * time.Second)
				_ = pw.CloseWithError(errors.New("drop"))
			}()
			return &http.Response{StatusCode: 200, ProtoMajor: 1, Body: pr}, nil
		}
		req, _ := http.NewRequest("GET", "https://example.com/events", nil)
		_, st, _, err := StreamWithOptions(context.Background(), do, req, 2*time.Second, 0,
			StreamOptions{Spec: spec, ExpectedStatuses: map[int]bool{200: true}})
		if err != nil || st.End != Held {
			t.Fatalf("backoff deadline on hold: err=%v st=%+v", err, st)
		}

		// 2. Exhausted maxAttempts (2 reconnects returning 503) -> Broken, Reconnects=2, ReconnectFailed=2.
		spec2 := &StreamSpec{
			Format: "sse",
			Reconnect: &ReconnectSpec{
				MaxAttempts:  2,
				Delay:        100 * time.Millisecond,
				RespectRetry: true,
				OnBroken:     true,
			},
		}
		calls := 0
		do503 := func(req *http.Request) (*http.Response, error) {
			calls++
			if calls == 1 {
				return &http.Response{StatusCode: 200, ProtoMajor: 1, Body: io.NopCloser(errReader{errors.New("reset")})}, nil
			}
			return &http.Response{StatusCode: 503, ProtoMajor: 1, Body: io.NopCloser(strings.NewReader("unavailable"))}, nil
		}
		_, st2, _, err := StreamWithOptions(context.Background(), do503, req, 10*time.Second, 0,
			StreamOptions{Spec: spec2, ExpectedStatuses: map[int]bool{200: true}})
		if err != nil || st2.End != Broken || st2.Reconnects != 2 || st2.ReconnectFailed != 2 {
			t.Fatalf("exhausted reconnects: err=%v st=%+v", err, st2)
		}

		// 3. Initial GET returns 503 -> NO reconnect.
		calls = 0
		doInit503 := func(req *http.Request) (*http.Response, error) {
			calls++
			return &http.Response{StatusCode: 503, ProtoMajor: 1, Body: io.NopCloser(strings.NewReader("bad"))}, nil
		}
		resp, st3, _, err := StreamWithOptions(context.Background(), doInit503, req, 10*time.Second, 0,
			StreamOptions{Spec: spec2, ExpectedStatuses: map[int]bool{200: true}})
		if err != nil || resp.StatusCode != 503 || st3.Reconnects != 0 || calls != 1 {
			t.Fatalf("initial 503 should not reconnect: calls=%d st=%+v", calls, st3)
		}

		// 4. Local framing error (> 1 MiB line) -> NO reconnect.
		calls = 0
		huge := "data: " + strings.Repeat("a", MaxLineBytes+10) + "\n\n"
		doHuge := func(req *http.Request) (*http.Response, error) {
			calls++
			return &http.Response{StatusCode: 200, ProtoMajor: 1, Body: io.NopCloser(strings.NewReader(huge))}, nil
		}
		_, st4, _, err := StreamWithOptions(context.Background(), doHuge, req, 10*time.Second, 0,
			StreamOptions{Spec: spec2, ExpectedStatuses: map[int]bool{200: true}})
		if err != nil || st4.End != Broken || st4.Reconnects != 0 || calls != 1 {
			t.Fatalf("framing error should not reconnect: calls=%d st=%+v", calls, st4)
		}
	})
}

func TestParseRetryMsAndBufferedDetection(t *testing.T) {
	if d, ok := parseRetryMs("50"); !ok || d != MinRetryDelay {
		t.Fatalf("clamp min: %v %v", d, ok)
	}
	if d, ok := parseRetryMs("999999999999999999999999999999"); !ok || d != MaxRetryDelay {
		t.Fatalf("overflow clamp max: %v %v", d, ok)
	}
	if _, ok := parseRetryMs("12ms"); ok {
		t.Fatal("non-digits should fail")
	}

	synctest.Test(t, func(t *testing.T) {
		// Buffered: 1.5s wait, then 5 events in 10ms -> Buffered == true.
		pr, pw := io.Pipe()
		go func() {
			time.Sleep(1500 * time.Millisecond)
			for i := 0; i < 5; i++ {
				_, _ = io.WriteString(pw, "data: tok\n\n")
			}
			_ = pw.Close()
		}()
		st := ReadWithOptions(pr, time.Now(), false, func(error) bool { return false }, StreamOptions{})
		if !st.Buffered {
			t.Fatalf("expected Buffered=true, got %+v", st)
		}

		// Reasoning LLM: 15s prefill + 1s streaming 5 events -> Buffered == false (tail 1s > 250ms).
		pr2, pw2 := io.Pipe()
		go func() {
			time.Sleep(15 * time.Second)
			for i := 0; i < 5; i++ {
				_, _ = io.WriteString(pw2, "data: tok\n\n")
				time.Sleep(250 * time.Millisecond)
			}
			_ = pw2.Close()
		}()
		st2 := ReadWithOptions(pr2, time.Now(), false, func(error) bool { return false }, StreamOptions{})
		if st2.Buffered {
			t.Fatalf("reasoning LLM should not be flagged Buffered: %+v", st2)
		}
	})
}
