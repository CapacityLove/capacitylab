package workflow

import (
	"encoding/json"
	"os"
	"testing"
)

// Общий с компилятором корпус id шагов (test/engine-limits.test.ts): в корпусе программ все id короче 20 символов,
// и обрезку он не проверяет.
func TestLeafIDCorpus(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/golden/leaf-ids.json")
	if err != nil {
		t.Fatal(err)
	}
	var corpus struct {
		Cases []struct{ Workflow, Step, Leaf string }
	}
	if err := json.Unmarshal(raw, &corpus); err != nil {
		t.Fatal(err)
	}
	if len(corpus.Cases) == 0 {
		t.Fatal("empty leaf id corpus")
	}
	for _, c := range corpus.Cases {
		if got := leafID(c.Workflow, c.Step); got != c.Leaf {
			t.Errorf("%s/%s: %s, want %s", c.Workflow, c.Step, got, c.Leaf)
		}
	}
}
