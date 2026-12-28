package runner

import (
	"encoding/json"
	"os"
	"testing"
)

type earlyUnstableCorpus struct {
	Cases []struct {
		Name    string  `json:"name"`
		Kind    string  `json:"kind"`
		FloorMs float64 `json:"floorMs"`
		Windows []struct {
			P95Ms       float64 `json:"p95Ms"`
			RPS         float64 `json:"rps"`
			InFlightAvg float64 `json:"inFlightAvg"`
		} `json:"windows"`
		Seconds []struct {
			Sent        float64 `json:"sent"`
			Answered    float64 `json:"answered"`
			InFlightAvg float64 `json:"inFlightAvg"`
			Invalid     int64   `json:"invalid"`
		} `json:"seconds"`
		Options struct {
			HoldMinS       float64 `json:"holdMinS"`
			HoldTransition float64 `json:"holdTransitionS"`
			MaxPauseS      float64 `json:"maxLoadWorkflowPauseS"`
			SloLatencyS    float64 `json:"sloLatencyMaxS"`
			HasStream      bool    `json:"hasStream"`
			HasWebsocket   bool    `json:"hasWebsocket"`
			ElapsedS       float64 `json:"elapsedS"`
			HasAnswer      bool    `json:"hasAnswer"`
		} `json:"options"`
		Expect bool `json:"expect"`
	} `json:"cases"`
}

func TestEarlyUnstableCorpus(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/golden/early-unstable.json")
	if err != nil {
		t.Fatal(err)
	}
	var corpus earlyUnstableCorpus
	if err := json.Unmarshal(raw, &corpus); err != nil {
		t.Fatal(err)
	}
	if len(corpus.Cases) == 0 {
		t.Fatal("empty early unstable corpus")
	}
	for _, c := range corpus.Cases {
		t.Run(c.Name, func(t *testing.T) {
			var got bool
			switch c.Kind {
			case "queue_runaway":
				windows := make([]holdWin, len(c.Windows))
				for i, w := range c.Windows {
					windows[i] = holdWin{p95: w.P95Ms * 1000, rps: w.RPS, inFlightAvg: w.InFlightAvg}
				}
				got = detectSustainedQueueRunaway(windows, c.FloorMs)
			case "live_thrashing":
				seconds := make([]holdLiveSecond, len(c.Seconds))
				for i, s := range c.Seconds {
					seconds[i] = holdLiveSecond{sent: s.Sent, answered: s.Answered, inFlightAvg: s.InFlightAvg, invalid: s.Invalid}
				}
				got = detectLiveThrashing(seconds, liveThrashOptions{HoldMinS: c.Options.HoldMinS, HoldTransition: c.Options.HoldTransition,
					MaxPauseS: c.Options.MaxPauseS, SloLatencyS: c.Options.SloLatencyS, HasStream: c.Options.HasStream,
					HasWebsocket: c.Options.HasWebsocket, ElapsedS: c.Options.ElapsedS, HasAnswer: c.Options.HasAnswer})
			default:
				t.Fatalf("unknown kind %q", c.Kind)
			}
			if got != c.Expect {
				t.Fatalf("got %v, want %v", got, c.Expect)
			}
		})
	}
}

func TestQueueBuildupCorpus(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/golden/queue-buildup.json")
	if err != nil {
		t.Fatal(err)
	}
	var corpus earlyUnstableCorpus
	if err := json.Unmarshal(raw, &corpus); err != nil {
		t.Fatal(err)
	}
	if len(corpus.Cases) == 0 {
		t.Fatal("empty queue buildup corpus")
	}
	for _, c := range corpus.Cases {
		t.Run(c.Name, func(t *testing.T) {
			windows := make([]holdWin, len(c.Windows))
			for i, w := range c.Windows {
				windows[i] = holdWin{p95: w.P95Ms * 1000, rps: w.RPS, inFlightAvg: w.InFlightAvg}
			}
			if got := queueBuildup("s1", windows, c.FloorMs*1000) != nil; got != c.Expect {
				t.Fatalf("got %v, want %v", got, c.Expect)
			}
		})
	}
}
