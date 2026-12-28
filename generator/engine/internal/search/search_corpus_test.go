package search

import (
	"encoding/json"
	"os"
	"testing"
	"time"
)

type searchCorpusFile struct {
	Cases []struct {
		Name   string `json:"name"`
		Config struct {
			FromMilli int64   `json:"fromMilli"`
			ToMilli   int64   `json:"toMilli"`
			Precision float64 `json:"precision"`
			Stages    int     `json:"stages"`
		} `json:"config"`
		Steps []struct {
			Rate    int64       `json:"rate"`
			Outcome string      `json:"outcome"`
			Metrics StepMetrics `json:"metrics"`
		} `json:"steps"`
		Expect struct {
			Next      []int64 `json:"next"`
			Pauses    []bool  `json:"pauses"`
			End       string  `json:"end"`
			LastPass  int64   `json:"lastPass"`
			FirstFail int64   `json:"firstFail"`
			Stages    int     `json:"stages"`
		} `json:"expect"`
	} `json:"cases"`
}

func TestSearchDecisionsCorpus(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/golden/search-decisions.json")
	if err != nil {
		t.Fatal(err)
	}
	var corpus searchCorpusFile
	if err := json.Unmarshal(raw, &corpus); err != nil {
		t.Fatal(err)
	}
	if len(corpus.Cases) == 0 {
		t.Fatal("empty search corpus")
	}
	for _, c := range corpus.Cases {
		t.Run(c.Name, func(t *testing.T) {
			cfg := &Config{From: c.Config.FromMilli, To: c.Config.ToMilli, Precision: c.Config.Precision,
				Stages: c.Config.Stages, HoldMax: 120 * time.Second, Shares: map[string]float64{"w": 1}}
			s := New(cfg)
			if c.Expect.Stages != 0 && cfg.Stages != c.Expect.Stages {
				t.Fatalf("stages %d, want %d", cfg.Stages, c.Expect.Stages)
			}
			for i, st := range c.Steps {
				next, pause := s.NextWithMetrics(st.Rate, Outcome(st.Outcome), st.Metrics)
				if next != c.Expect.Next[i] || pause != c.Expect.Pauses[i] {
					t.Fatalf("step %d: got next=%d pause=%v, want next=%d pause=%v", i, next, pause, c.Expect.Next[i], c.Expect.Pauses[i])
				}
			}
			if s.End != c.Expect.End || s.LastPass != c.Expect.LastPass || s.FirstFail != c.Expect.FirstFail {
				t.Fatalf("end %q lastPass %d firstFail %d, want %q %d %d", s.End, s.LastPass, s.FirstFail, c.Expect.End, c.Expect.LastPass, c.Expect.FirstFail)
			}
		})
	}
}
