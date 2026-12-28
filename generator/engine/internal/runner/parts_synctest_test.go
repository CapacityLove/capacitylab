//go:build go1.25

package runner

import (
	"encoding/json"
	"flag"
	"io"
	"net/http"
	"os"
	"reflect"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/simtarget"
)

var updateParts = flag.Bool("update", false, "переписать test/fixtures/engine-parts.json")

// Настоящие сводки движка для сведения машин (test/merge-engine.test.ts): один план целиком и двумя частями 1:3.
// Цель отвечает по часам прогона, а не случайно, поэтому части видят ровно те же ответы, что и целый прогон.
const partsFixture = "../../../../test/fixtures/engine-parts.json"

// clockTarget — задержка и статус зависят только от пути и времени от начала прогона.
type clockTarget struct{ start time.Time }

func (c clockTarget) RoundTrip(req *http.Request) (*http.Response, error) {
	at := time.Since(c.start)
	delay := 20*time.Millisecond + time.Duration(at.Milliseconds()%97)*time.Millisecond
	status, cache := http.StatusOK, "MISS"
	switch {
	case req.URL.Path == "/buy":
		delay *= 3
		if at.Milliseconds()/100%7 == 0 {
			status = http.StatusServiceUnavailable
		}
	case at.Milliseconds()/100%3 == 0:
		cache = "HIT"
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-req.Context().Done():
		return nil, req.Context().Err()
	}
	body := `{"ok":true}`
	return &http.Response{StatusCode: status, Status: http.StatusText(status), Proto: "HTTP/1.1", ProtoMajor: 1, ProtoMinor: 1,
		Header: http.Header{"Content-Type": {"application/json"}, "X-Cache": {cache}}, Body: io.NopCloser(strings.NewReader(body)),
		ContentLength: int64(len(body)), Request: req}, nil
}

func ramp(f m, phases ...any) m { f["phases"] = phases; return f }

func rate(id string, after, duration int, from, to float64) m {
	return m{"id": id, "startsAfterSeconds": after, "durationSeconds": duration, "startRateMilli": int64(from * 1000), "rateMilli": int64(to * 1000)}
}

type fixtureCase struct {
	Name  string            `json:"name"`
	Whole json.RawMessage   `json:"whole"`
	Parts []json.RawMessage `json:"parts"`
}

func TestPartsFixture(t *testing.T) {
	cases := []struct {
		name   string
		ops    []any
		flows  func() []any
		target func() http.RoundTripper
		ws     func() *simtarget.WS
	}{
		{"http", []any{op("list", "GET", "/list", []any{200}, nil), op("buy", "POST", "/buy", []any{200}, m{"a": 1}), op("poll", "GET", "/poll", []any{200}, nil)},
			func() []any {
				return []any{
					ramp(flow("browse", "load", 1, 1, nil, step("list", "list", nil)), rate("s1", 0, 20, 4, 16), rate("s2", 20, 20, 16, 16)),
					ramp(flow("order", "load", 1, 1, nil, step("list", "list", nil), step("buy", "buy", nil)), rate("s1", 0, 20, 1, 4), rate("s2", 20, 20, 4, 4)),
					flow("poller", "background", 2, 40, nil, step("poll", "poll", nil)),
				}
			}, func() http.RoundTripper { return clockTarget{time.Now()} }, nil},
		{"sse", []any{op("chat", "POST", "/chat", []any{200}, m{"q": 1})},
			func() []any {
				return []any{flow("chat", "load", 4, 20, nil, step("chat", "chat", m{"stream": "sse"}))}
			}, func() http.RoundTripper {
				return realtimeTarget{simtarget.New(1), &simtarget.SSE{Every: 40 * time.Millisecond, Events: 8}}
			}, nil},
		{"websocket", []any{op("ws", "GET", "/ws", []any{101}, []any{"hello", "bye"})},
			func() []any {
				return []any{flow("chat", "load", 4, 20, nil, wsStep([]any{
					m{"name": "hi", "reply": m{"contains": "hello"}, "timeoutMs": 5000},
					m{"holdMs": 3000, "reply": m{"exactly": "bye"}, "timeoutMs": 5000},
				}, nil))}
			}, func() http.RoundTripper { return simtarget.New(1) },
			func() *simtarget.WS { return &simtarget.WS{ReplyDelay: 40 * time.Millisecond} }},
	}
	var out []fixtureCase
	for _, c := range cases {
		run := func(segment string) json.RawMessage {
			var body json.RawMessage
			synctest.Test(t, func(t *testing.T) {
				extra := m{}
				if segment != "" {
					extra["executionSegment"], extra["executionSegmentSequence"] = segment, "0,1/4,1"
				}
				var ws *simtarget.WS
				if c.ws != nil {
					ws = c.ws()
				}
				o := runFeature(t, featureJob(t, c.ops, c.flows(), extra), c.target(), ws, 120)
				if o.exitCode() != "0" {
					t.Fatalf("%s %s: exit %q, %s", c.name, segment, o.exitCode(), o.reason())
				}
				raw, err := json.Marshal(o.summary)
				if err != nil {
					t.Fatal(err)
				}
				body = raw
			})
			return body
		}
		out = append(out, fixtureCase{Name: c.name, Whole: run(""), Parts: []json.RawMessage{run("0:1/4"), run("1/4:1")}})
	}
	got, err := json.Marshal(out)
	if err != nil {
		t.Fatal(err)
	}
	if *updateParts {
		if err := os.WriteFile(partsFixture, append(got, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(partsFixture)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(reproducible(t, got), reproducible(t, want)) {
		t.Fatal("движок шлёт другие сводки: go test ./internal/runner -run TestPartsFixture -update")
	}
}

// reproducible — сводки без того, что от прогона к прогону своё: самоконтроль процесса, trace_id примеров, мгновенный in_flight.
func reproducible(t *testing.T, raw []byte) any {
	t.Helper()
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	var strip func(any)
	strip = func(v any) {
		switch v := v.(type) {
		case map[string]any:
			for _, own := range []string{"generator", "exemplars", "in_flight", "invalid_seconds", "lateness_ms", "unreliable"} {
				delete(v, own)
			}
			for _, x := range v {
				strip(x)
			}
		case []any:
			for _, x := range v {
				strip(x)
			}
		}
	}
	strip(v)
	return v
}
