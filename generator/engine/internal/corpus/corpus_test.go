// Общий корпус (testdata/golden): входы — план от настоящего компилятора и заготовленные ответы — пишет
// cli/test/engine-corpus.test.ts, ожидаемое (expect) — сам движок с -update; человек проверяет его в диффе
// PR (design.md, «Общий корпус»). go test исполняет каждый случай workflows.json интерпретатором движка и
// сверяет запросы, учёт и исход с expect. Набор RFC 9535 гоняет internal/jsonpath, выражения —
// internal/workflow.
package corpus

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/workflow"
)

const testdata = "../../testdata"

var update = flag.Bool("update", false, "записать expect в testdata/golden/workflows.json из движка")

// nowMs — часы корпуса стоят на этом моменте и не идут.
const nowMs = 1_800_000_000_000

func readJSON(t *testing.T, name string, into any) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(testdata, name))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, into); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
}

type corpusCase struct {
	Name                string                          `json:"name"`
	Plan                json.RawMessage                 `json:"plan"`
	Run                 string                          `json:"run"`
	Iteration           int64                           `json:"iteration"`
	IterationInInstance int64                           `json:"iterationInInstance"`
	LoadRunID           string                          `json:"loadRunId"`
	Secrets             map[string]string               `json:"secrets"`
	SetupOutputs        map[string]map[string]jsonv.Raw `json:"setupOutputs"`
	Responses           []struct {
		Status    int       `json:"status"`
		Headers   jsonv.Raw `json:"headers"`
		Body      *string   `json:"body"`
		ErrorCode int       `json:"error_code"`
	} `json:"responses"`
	Expect jsonv.Raw `json:"expect"`
}

func loadCases(t *testing.T) []corpusCase {
	var corpus struct {
		Cases []corpusCase `json:"cases"`
	}
	readJSON(t, "golden/workflows.json", &corpus)
	if len(corpus.Cases) < 30 {
		t.Fatalf("want the whole corpus, got %d cases", len(corpus.Cases))
	}
	return corpus.Cases
}

// sender — цель с заготовленными ответами по порядку; запросы записываются, как их видит корпус.
type sender struct {
	c         *corpusCase
	next      int
	requests  []any
	exhausted bool
}

func (s *sender) Send(_ context.Context, req *workflow.Request) (*workflow.Response, error) {
	o := jsonv.NewObject()
	o.Set("method", req.Method)
	o.Set("url", req.URL)
	headers := jsonv.NewObject()
	for _, h := range req.Header {
		if h.Name != "traceparent" { // trace id и span id движок выбирает сам
			headers.Set(h.Name, h.Value)
		}
	}
	o.Set("headers", headers)
	if len(req.Cookies) > 0 {
		cookies := jsonv.NewObject()
		for _, c := range req.Cookies {
			cookies.Set(c.Name, c.Value)
		}
		o.Set("cookies", cookies)
	}
	if req.HasBody {
		o.Set("body", string(req.Body))
	} else {
		o.Set("body", nil)
	}
	if req.Timeout > 0 {
		o.Set("timeout", strconv.FormatInt(req.Timeout.Milliseconds(), 10)+"ms")
	}
	s.requests = append(s.requests, o)
	if s.next >= len(s.c.Responses) {
		s.exhausted = true
		return nil, os.ErrNotExist
	}
	r := s.c.Responses[s.next]
	s.next++
	resp := &workflow.Response{Status: r.Status, TimedOut: r.ErrorCode == 1050}
	if h := r.Headers.Object(); h != nil {
		for i, k := range h.Keys {
			v, _ := h.Vals[i].(string)
			resp.Header = append(resp.Header, workflow.Header{Name: k, Value: v})
		}
	}
	if r.Body != nil {
		resp.Body = []byte(*r.Body)
	}
	return resp, nil
}

type recorder struct{ records []any }

func (r *recorder) Record(rec workflow.Record) {
	o := jsonv.NewObject()
	o.Set("operation", rec.Operation)
	if rec.Refused {
		o.Set("refused", true)
	} else if rec.Failed {
		o.Set("failed", true)
		o.Set("reason", rec.Reason)
	}
	r.records = append(r.records, o)
}

func runCase(t *testing.T, c *corpusCase) any {
	return runCaseSleeping(t, c, func(context.Context, time.Duration) error { return nil })
}

func runCaseSleeping(t *testing.T, c *corpusCase, sleep func(context.Context, time.Duration) error) any {
	t.Helper()
	p, err := plan.Decode(c.Plan)
	if err != nil {
		t.Fatal(err)
	}
	e, err := workflow.Load(p, workflow.Options{LoadRunID: c.LoadRunID, Secrets: c.Secrets})
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	role := ""
	var prog *workflow.Program
	phase := ""
	switch c.Run {
	case "setup":
		role, prog = "setup", e.Setup()
	case "teardown":
		role, prog = "teardown", e.Teardown()
	default:
		prog = e.Scenario(c.Run)
	}
	if prog == nil {
		t.Fatalf("no program %s", c.Run)
	}
	seed := p.LoadPlanDigest + ":" + role
	if role == "" {
		seed = p.LoadPlanDigest + ":" + c.Run + ":" + strconv.FormatInt(c.Iteration, 10)
	}
	sum := sha256.Sum256([]byte(seed))
	setup := map[string]map[string]any{}
	for step, outs := range c.SetupOutputs {
		setup[step] = map[string]any{}
		for name, v := range outs {
			setup[step][name] = v.V
		}
	}
	now := time.UnixMilli(nowMs)
	s := &sender{c: c}
	rec := &recorder{}
	it := &workflow.Iteration{
		Iteration: c.Iteration, IterationInInstance: c.IterationInInstance, Phase: phase, Role: role,
		TraceID: hex.EncodeToString(sum[:])[:32], TraceSeed: seed, SetupOutputs: setup,
		Sender: s, Recorder: rec,
		Now:   func() time.Time { return now },
		Sleep: sleep,
	}
	if role != "" {
		it.Deadline = now.Add(45 * time.Second)
	}
	outcome, runErr := prog.Run(context.Background(), it)
	if s.exhausted {
		t.Fatalf("the engine asked for more responses than the case gives: %s", jsonv.MustStringify(s.requests))
	}
	if s.next != len(c.Responses) {
		t.Fatalf("%d responses were not asked for: %s", len(c.Responses)-s.next, jsonv.MustStringify(s.requests))
	}
	got := jsonv.NewObject()
	got.Set("requests", append([]any{}, s.requests...))
	got.Set("records", append([]any{}, rec.records...))
	if runErr != nil {
		got.Set("error", runErr.Error())
		return got
	}
	o := jsonv.NewObject()
	o.Set("outcome", outcome.Outcome)
	o.Set("breakingStep", outcome.BreakingStep)
	if outcome.FailureScope != "" {
		o.Set("failureScope", outcome.FailureScope)
	}
	got.Set("outcome", o)
	if role != "" {
		got.Set("outputs", outcome.Outputs)
	}
	return got
}

func TestWorkflowCorpus(t *testing.T) {
	cases := loadCases(t)
	var doc any
	if *update {
		raw, err := os.ReadFile(filepath.Join(testdata, "golden/workflows.json"))
		if err != nil {
			t.Fatal(err)
		}
		if doc, err = jsonv.Parse(raw); err != nil {
			t.Fatal(err)
		}
	}
	passed := 0
	for i := range cases {
		c := &cases[i]
		t.Run(c.Name, func(t *testing.T) {
			got := runCase(t, c)
			if *update {
				docCases, _ := doc.(*jsonv.Object).Get("cases")
				docCases.([]any)[i].(*jsonv.Object).Set("expect", got)
			} else if !c.Expect.Set {
				t.Fatal("no expect: run bun run engine-corpus")
			} else if !jsonv.Equal(got, c.Expect.V) {
				t.Fatalf("\n got %s\nwant %s", jsonv.MustStringify(got), jsonv.MustStringify(c.Expect.V))
			}
			passed++
		})
	}
	if passed != len(cases) {
		t.Fatalf("passed %d of %d corpus cases", passed, len(cases))
	}
	if *update {
		writeGolden(t, filepath.Join(testdata, "golden/workflows.json"), doc)
	}
	t.Logf("corpus: %d of %d cases", passed, len(cases))
}

// writeGolden пишет корпус, как JSON.stringify(doc, null, 1) в cli/test/engine-corpus.test.ts.
func writeGolden(t *testing.T, path string, doc any) {
	t.Helper()
	var b bytes.Buffer
	if err := json.Indent(&b, []byte(jsonv.MustStringify(doc)), "", " "); err != nil {
		t.Fatal(err)
	}
	b.WriteByte('\n')
	if err := os.WriteFile(path, b.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
}

// Опечатка в имени ловится при загрузке плана, до первого запроса (спека «Iteration state is a
// fixed set of slots»).
func TestMisspelledNameFailsTheLoad(t *testing.T) {
	cases := loadCases(t)
	typos := map[string][2]string{
		"chain-token-and-row":            {"$steps.login.outputs.token", "$steps.login.outputs.tokn"},
		"structured-nested-workflow":     {"$steps.auth.outputs.session", "$steps.auth.outputs.sesion"},
		"json-replacements-and-literals": {"$inputs.", "$inputs.x"},
	}
	for _, c := range cases {
		typo, ok := typos[c.Name]
		if !ok {
			continue
		}
		delete(typos, c.Name)
		text := string(c.Plan)
		if !strings.Contains(text, typo[0]) {
			t.Fatalf("%s: no %q in the plan", c.Name, typo[0])
		}
		p, err := plan.Decode([]byte(strings.Replace(text, typo[0], typo[1], 1)))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := workflow.Load(p, workflow.Options{LoadRunID: "r"}); err == nil {
			t.Errorf("%s: %s loaded", c.Name, typo[1])
		} else {
			t.Logf("%s: %v", c.Name, err)
		}
	}
	if len(typos) > 0 {
		t.Fatalf("cases not found: %v", typos)
	}
}

// Паузы шагов beforeSeconds/afterSeconds идут таймером итерации и не меняют запросы и исход.
func TestStepPausesSleep(t *testing.T) {
	for _, c := range loadCases(t) {
		if c.Name != "structured-nested-workflow" {
			continue
		}
		text := strings.Replace(string(c.Plan), `"beforeSeconds": 0`, `"beforeSeconds": 0.25`, 1)
		c.Plan = []byte(strings.Replace(text, `"afterSeconds": 0`, `"afterSeconds": 2`, 1))
		var slept []time.Duration
		got := runCaseSleeping(t, &c, func(_ context.Context, d time.Duration) error {
			slept = append(slept, d)
			return nil
		})
		if !jsonv.Equal(got, c.Expect.V) {
			t.Fatalf("pauses changed the run: %s", jsonv.MustStringify(got))
		}
		if len(slept) != 2 || slept[0] != 250*time.Millisecond || slept[1] != 2*time.Second {
			t.Fatalf("slept %v", slept)
		}
		return
	}
	t.Fatal("case not found")
}

// Cookie итерации ведёт себя как cookie-jar браузера: выход удаляет cookie (Max-Age=0 или Expires в
// прошлом), Path ограничивает, куда она уходит.
func TestCookieDeletionAndPath(t *testing.T) {
	for _, c := range loadCases(t) {
		if c.Name != "csrf-form-login-cookies" {
			continue
		}
		c.Responses[0].Headers.Object().Set("set-cookie", "scoped=1; Path=/elsewhere")
		second := c.Responses[1].Headers.Object()
		second.Set("set-cookie", "csrftoken=; Max-Age=0; Path=/")
		second.Set("SET-COOKIE", "seen=1; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT")
		got := runCase(t, &c).(*jsonv.Object)
		requests, _ := got.Get("requests")
		cookies := func(i int) string {
			v, ok := requests.([]any)[i].(*jsonv.Object).Get("cookies")
			if !ok {
				return "{}"
			}
			return jsonv.MustStringify(v)
		}
		if cookies(1) != `{"csrftoken":"c1"}` {
			t.Fatalf("login sent %s", cookies(1))
		}
		if cookies(2) != `{"sessionid":"s9"}` {
			t.Fatalf("after logout of csrftoken sent %s", cookies(2))
		}
		return
	}
	t.Fatal("case not found")
}
