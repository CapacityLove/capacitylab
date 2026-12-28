package verdict

import (
	"bytes"
	"encoding/json"
	"flag"
	"os"
	"testing"

	"capacitylab.dev/engine/internal/summary"
)

// Общий корпус вердикта ступени (design.md, «Общий корпус»): входы (ступень summary/2, SLO, длительность,
// недостоверные секунды) пишет человек, ожидаемое (expect) — движок с -update; изменение expect человек проверяет в
// диффе PR. cli/test/stage-verdict-corpus.test.ts сверяет с тем же expect stageVerdict из shared/analysis/verdict.ts.
const corpusFile = "../../testdata/golden/stage-verdicts.json"

var update = flag.Bool("update", false, "записать expect в testdata/golden/stage-verdicts.json из движка")

type corpusCase struct {
	Name           string          `json:"name"`
	Stage          json.RawMessage `json:"stage"`
	Conditions     json.RawMessage `json:"conditions,omitempty"`
	Elapsed        *float64        `json:"elapsed,omitempty"`
	InvalidSeconds float64         `json:"invalidSeconds,omitempty"`
	Expect         *StageVerdict   `json:"expect,omitempty"`
}

func strict(t *testing.T, name string, raw json.RawMessage, into any) {
	t.Helper()
	if len(raw) == 0 {
		return
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(into); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
}

func TestStageVerdictCorpus(t *testing.T) {
	raw, err := os.ReadFile(corpusFile)
	if err != nil {
		t.Fatal(err)
	}
	var corpus struct {
		Cases []corpusCase `json:"cases"`
	}
	if err := json.Unmarshal(raw, &corpus); err != nil {
		t.Fatal(err)
	}
	if len(corpus.Cases) < 40 {
		t.Fatalf("want the whole corpus, got %d cases", len(corpus.Cases))
	}
	seen := map[Outcome]bool{}
	for i := range corpus.Cases {
		c := &corpus.Cases[i]
		var st summary.StageSummary
		var conditions []summary.StopCondition
		strict(t, c.Name, c.Stage, &st)
		strict(t, c.Name, c.Conditions, &conditions)
		got := Stage(st, Options{Elapsed: c.Elapsed, InvalidSeconds: c.InvalidSeconds, Conditions: conditions})
		seen[got.Outcome] = true
		if *update {
			c.Expect = &got
			continue
		}
		want, _ := json.Marshal(c.Expect)
		have, _ := json.Marshal(got)
		if !bytes.Equal(want, have) {
			t.Errorf("%s:\n got  %s\n want %s", c.Name, have, want)
		}
	}
	for _, o := range []Outcome{Pass, Fail, Inconclusive, TooFew, Unmeasured, NotDelivered} {
		if !seen[o] {
			t.Errorf("corpus has no %s case", o)
		}
	}
	if *update {
		var buf bytes.Buffer
		enc := json.NewEncoder(&buf)
		enc.SetEscapeHTML(false)
		enc.SetIndent("", "  ")
		if err := enc.Encode(corpus); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(corpusFile, buf.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestCountAtMostRoundsDownInsideBucket(t *testing.T) {
	// Scale 0: корзина 19 — (524 288, 1 048 576] µs; 800 ms — на log2(800000) − 19 ≈ 0,61 её ширины.
	h := &summary.Hist{Scale: 0, Offset: 19, Counts: []uint64{100}, Zero: 5}
	if got := CountAtMost(h, 800); got != 5+60 {
		t.Fatalf("count %d", got)
	}
	if got := CountAtMost(h, 0); got != 5 {
		t.Fatalf("zero bound %d", got)
	}
}

// Минимум ответов ступени (MinAnswers) — общий корпус testdata/golden/min-answers.json: то же даёт stageMinAnswers
// из shared/analysis/verdict.ts (cli/test/stage-verdict-corpus.test.ts). Входы и ожидаемое пишет человек.
func TestMinAnswersCorpus(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/golden/min-answers.json")
	if err != nil {
		t.Fatal(err)
	}
	var corpus struct {
		Cases []struct {
			Name       string          `json:"name"`
			Conditions json.RawMessage `json:"conditions"`
			MinAnswers uint64          `json:"minAnswers"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &corpus); err != nil {
		t.Fatal(err)
	}
	if len(corpus.Cases) == 0 {
		t.Fatal("empty corpus")
	}
	for _, c := range corpus.Cases {
		var conditions []summary.StopCondition
		strict(t, c.Name, c.Conditions, &conditions)
		if got := MinAnswers(conditions); got != c.MinAnswers {
			t.Errorf("%s: MinAnswers = %d, want %d", c.Name, got, c.MinAnswers)
		}
	}
}
