package verdict

import (
	"encoding/json"
	"os"
	"testing"

	"capacitylab.dev/engine/internal/summary"
)

// Корпус вердикта ступени поиска комнат (room-search): входы пишет человек, expect — движок с -update;
// cli/test/stage-verdict-corpus.test.ts сверяет с ним roomStageVerdict из shared/analysis/verdict.ts.
const roomCorpusFile = "../../testdata/golden/room-stage-verdicts.json"

func TestRoomStageVerdictCorpus(t *testing.T) {
	raw, err := os.ReadFile(roomCorpusFile)
	if err != nil {
		t.Fatal(err)
	}
	var corpus struct {
		Cases []corpusCase `json:"cases"`
	}
	if err := json.Unmarshal(raw, &corpus); err != nil {
		t.Fatal(err)
	}
	seen := map[Outcome]bool{}
	for i := range corpus.Cases {
		c := &corpus.Cases[i]
		var st summary.RoomStage
		var conditions []summary.StopCondition
		strict(t, c.Name, c.Stage, &st)
		strict(t, c.Name, c.Conditions, &conditions)
		got := RoomStage(st, conditions)
		seen[got.Outcome] = true
		if *update {
			c.Expect = &got
			continue
		}
		want, _ := json.Marshal(c.Expect)
		have, _ := json.Marshal(got)
		if string(want) != string(have) {
			t.Errorf("%s: got %s, want %s", c.Name, have, want)
		}
	}
	for _, o := range []Outcome{Pass, Fail, Inconclusive, TooFew} {
		if !seen[o] {
			t.Errorf("the corpus has no %s case", o)
		}
	}
	if *update {
		b, _ := json.MarshalIndent(corpus, "", "  ")
		if err := os.WriteFile(roomCorpusFile, append(b, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestRoomsFailLimit(t *testing.T) {
	for played, want := range map[int64]int64{0: 2, 8: 2, 20: 2, 21: 3, 30: 3, 31: 4} {
		if got := RoomsFailLimit(played); got != want {
			t.Errorf("limit for %d rooms: %d, want %d", played, got, want)
		}
	}
}
