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

	"capacitylab.dev/engine/internal/jsonv"
)

type timedEvent struct {
	after time.Duration
	data  string
}

func runTimedStream(t *testing.T, format, cfg string, events []timedEvent) *StreamResult {
	t.Helper()
	var raw jsonv.Raw
	if cfg != "" {
		if err := raw.UnmarshalJSON([]byte(cfg)); err != nil {
			t.Fatalf("unmarshal streamConfig: %v", err)
		}
	}
	spec, err := ParseStreamSpec(format, raw)
	if err != nil {
		t.Fatalf("ParseStreamSpec: %v", err)
	}
	var res *StreamResult
	synctest.Test(t, func(t *testing.T) {
		do := func(req *http.Request) (*http.Response, error) {
			pr, pw := io.Pipe()
			go func() {
				defer pw.Close()
				for _, ev := range events {
					time.Sleep(ev.after)
					if _, err := io.WriteString(pw, "data: "+ev.data+"\n\n"); err != nil {
						return
					}
				}
			}()
			return &http.Response{StatusCode: 200, ProtoMajor: 1, Body: pr}, nil
		}
		req, _ := http.NewRequest("POST", "https://example.com/chat", nil)
		_, got, _, err := StreamWithOptions(context.Background(), do, req, 5*time.Second, 0,
			StreamOptions{Spec: spec, ExpectedStatuses: map[int]bool{200: true}})
		if err != nil {
			t.Fatalf("StreamWithOptions: %v", err)
		}
		res = got
	})
	return res
}

func openAIDelta(content string) string {
	return "{\"choices\":[{\"delta\":{\"content\":\"" + content + "\"}}]}"
}

func TestLLMMetricsITLTPOTFinishAndCost(t *testing.T) {
	cfg := "{\"pricing\":{\"input_per_mtok\":0.15,\"output_per_mtok\":0.6}}"
	body := runTimedStream(t, "sse", cfg, []timedEvent{
		{0, "{\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}"},
		{100 * time.Millisecond, openAIDelta("Hello")},
		{50 * time.Millisecond, openAIDelta(" world")},
		{250 * time.Millisecond, "{\"choices\":[{\"delta\":{\"content\":\"!\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1000,\"completion_tokens\":5}}"},
	})
	if !body.HasFirstText {
		t.Fatalf("missing first text: %+v", body)
	}
	if body.ITLGaps != 2 || body.ITL.Count != 2 {
		t.Fatalf("ITL gaps=%d count=%d, want 2/2", body.ITLGaps, body.ITL.Count)
	}
	if med := body.ITL.Quantile(0.5); med < 40_000 || med > 300_000 {
		t.Fatalf("ITL median %v out of expected range", med)
	}
	if !body.HasTPOT || body.TPOT != 75*time.Millisecond {
		t.Fatalf("TPOT=%v has=%v, want 75ms", body.TPOT, body.HasTPOT)
	}
	if body.NoTPOT || body.Finish != "stop" {
		t.Fatalf("noTPOT=%v finish=%q", body.NoTPOT, body.Finish)
	}
	if !body.HasPricing || !body.HasCost || body.CostMicros != 153 || body.NoCost {
		t.Fatalf("cost=%d has=%v pricing=%v noCost=%v, want 153", body.CostMicros, body.HasCost, body.HasPricing, body.NoCost)
	}
}

func TestLLMMetricsDograhMetadataNotOutput(t *testing.T) {
	cfg := "{\"accumulate\":{\"text\":[{\"when\":{\"pointer\":\"/type\",\"equals\":\"message\"},\"pointer\":\"/message/text\"}]}}"
	res := runTimedStream(t, "sse", cfg, []timedEvent{
		{10 * time.Millisecond, "{\"type\":\"session\"}"},
		{90 * time.Millisecond, "{\"type\":\"message\",\"message\":{\"text\":\"Hello\"}}"},
		{80 * time.Millisecond, "{\"type\":\"message\",\"message\":{\"text\":\" world\"}}"},
		{40 * time.Millisecond, "{\"type\":\"complete\",\"usage\":{\"completion_tokens\":2}}"},
	})
	if res.ITLGaps != 1 {
		t.Fatalf("ITL gaps=%d, want 1 (session/complete are not output events)", res.ITLGaps)
	}
	if !res.HasTPOT || res.TPOT != 80*time.Millisecond {
		t.Fatalf("TPOT=%v has=%v, want 80ms", res.TPOT, res.HasTPOT)
	}
}

func TestLLMMetricsGenericFallback(t *testing.T) {
	res := runTimedStream(t, "sse", "", []timedEvent{
		{50 * time.Millisecond, "a"},
		{100 * time.Millisecond, "b"},
	})
	if res.ITLGaps != 1 {
		t.Fatalf("ITL gaps=%d, want 1", res.ITLGaps)
	}
	if res.HasTPOT || !res.NoTPOT {
		t.Fatalf("hasTPOT=%v noTPOT=%v, want noTPOT", res.HasTPOT, res.NoTPOT)
	}
}

func TestLLMMetricsReasoningAndToolDeltas(t *testing.T) {
	res := runTimedStream(t, "sse", "", []timedEvent{
		{50 * time.Millisecond, "{\"choices\":[{\"delta\":{\"reasoning_content\":\"plan\"}}]}"},
		{40 * time.Millisecond, "{\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"search\",\"arguments\":\"{}\"}}]}}]}"},
		{110 * time.Millisecond, "{\"choices\":[{\"delta\":{\"content\":\"done\"}}],\"usage\":{\"completion_tokens\":4}}"},
	})
	if res.ITLGaps != 2 {
		t.Fatalf("ITL gaps=%d, want 2", res.ITLGaps)
	}
	if !res.HasTPOT || res.TPOT != 50*time.Millisecond {
		t.Fatalf("TPOT=%v has=%v, want 50ms", res.TPOT, res.HasTPOT)
	}
}

func TestLLMMetricsReconnectResetsITLAndCountsNoTPOT(t *testing.T) {
	spec := &StreamSpec{Format: "sse", Reconnect: &ReconnectSpec{MaxAttempts: 1, Delay: 300 * time.Millisecond, RespectRetry: true, OnBroken: true}}
	var st *StreamResult
	synctest.Test(t, func(t *testing.T) {
		calls := 0
		do := func(req *http.Request) (*http.Response, error) {
			calls++
			pr, pw := io.Pipe()
			go func() {
				if calls == 1 {
					_, _ = io.WriteString(pw, "id: 1\ndata: "+openAIDelta("one")+"\n\n")
					time.Sleep(10 * time.Millisecond)
					_ = pw.CloseWithError(errors.New("reset"))
					return
				}
				_, _ = io.WriteString(pw, "data: "+openAIDelta("two")+"\n\n")
				_ = pw.Close()
			}()
			return &http.Response{StatusCode: 200, ProtoMajor: 1, Body: pr}, nil
		}
		req, _ := http.NewRequest("GET", "https://example.com/events", nil)
		_, res, _, err := StreamWithOptions(context.Background(), do, req, 5*time.Second, 0,
			StreamOptions{Spec: spec, ExpectedStatuses: map[int]bool{200: true}})
		if err != nil {
			t.Fatalf("StreamWithOptions: %v", err)
		}
		st = res
	})
	if st.Reconnects != 1 {
		t.Fatalf("reconnects=%d", st.Reconnects)
	}
	if st.ITLGaps != 0 {
		t.Fatalf("ITL gaps=%d, want 0 (no gap across reconnect)", st.ITLGaps)
	}
	if st.HasTPOT || !st.NoTPOT {
		t.Fatalf("hasTPOT=%v noTPOT=%v, want noTPOT", st.HasTPOT, st.NoTPOT)
	}
}

func TestLLMMetricsFailedOutcomesCountNoTPOTButKeepITL(t *testing.T) {
	body := "data: " + openAIDelta("one") + "\n\ndata: " + openAIDelta("two") + "\n\n"
	cases := []struct {
		name string
		held bool
		hit  func(error) bool
		want string
	}{
		{"timeout", false, func(error) bool { return true }, Timeout},
		{"broken", false, func(error) bool { return false }, Broken},
		{"held", true, func(error) bool { return true }, Held},
	}
	for _, tc := range cases {
		rc := io.NopCloser(io.MultiReader(strings.NewReader(body), errReader{errors.New("reset")}))
		res := ReadWithOptions(rc, time.Now(), tc.held, tc.hit, StreamOptions{Spec: &StreamSpec{Format: "sse"}})
		if res.End != tc.want || res.ITLGaps != 1 || res.HasTPOT || !res.NoTPOT {
			t.Fatalf("%s: end=%q gaps=%d hasTPOT=%v noTPOT=%v", tc.name, res.End, res.ITLGaps, res.HasTPOT, res.NoTPOT)
		}
	}
}

func TestLLMMetricsCommandsSkipTiming(t *testing.T) {
	rs := newStreamRunState(time.Now().Add(-time.Second), 0, StreamOptions{Spec: &StreamSpec{Format: "sse", Commands: []StreamCommand{{Kind: "hold", Hold: time.Second}}}})
	if !rs.res.SkipTiming {
		t.Fatal("commands step must skip timing")
	}
	rs.handleEvent("message", openAIDelta("one"))
	rs.handleEvent("message", openAIDelta("two"))
	rs.res.End = Done
	res := rs.finalize(time.Second)
	if res.ITLGaps != 0 || res.HasTPOT || res.NoTPOT {
		t.Fatalf("commands result: %+v", res)
	}
}

func TestLLMMetricsOutcomesAndPricingParsing(t *testing.T) {
	res := runTimedStream(t, "sse", "", []timedEvent{
		{20 * time.Millisecond, openAIDelta("one")},
		{30 * time.Millisecond, openAIDelta("two")},
		{10 * time.Millisecond, "{\"error\":{\"message\":\"overloaded\"}}"},
	})
	if res.End != Error || res.ITLGaps != 1 || res.HasTPOT || !res.NoTPOT {
		t.Fatalf("error outcome: end=%q gaps=%d hasTPOT=%v noTPOT=%v", res.End, res.ITLGaps, res.HasTPOT, res.NoTPOT)
	}
	if normalizeFinish("") != "" || normalizeFinish("  ") != "" || normalizeFinish("STOP") != "stop" || normalizeFinish("bad!") != "other" {
		t.Fatal("finish normalization mismatch")
	}
	var good jsonv.Raw
	_ = good.UnmarshalJSON([]byte("{\"pricing\":{\"output_per_mtok\":0.6}}"))
	if spec, err := ParseStreamSpec("sse", good); err != nil || spec.Pricing == nil || spec.Pricing.OutputPerMTok == nil {
		t.Fatalf("valid pricing: spec=%+v err=%v", spec, err)
	}
	for _, bad := range []string{
		"{\"pricing\":{}}",
		"{\"pricing\":{\"input_per_mtok\":-1}}",
		"{\"pricing\":{\"input_per_mtok\":100001}}",
		"{\"pricing\":{\"output_per_mtok\":\"0.6\"}}",
		"{\"pricing\":{\"input_per_mtok\":0.1,\"unknown\":1}}",
	} {
		var r jsonv.Raw
		_ = r.UnmarshalJSON([]byte(bad))
		if _, err := ParseStreamSpec("sse", r); err == nil {
			t.Fatalf("expected pricing refusal for %s", bad)
		}
	}
}
