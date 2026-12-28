package workflow

import (
	"encoding/json"
	"fmt"
	"os"
	"testing"

	"capacitylab.dev/engine/internal/jsonv"
)

// Корпус testdata/golden/input-schema.json общий с cli/test/input-schema.test.ts: каждое ключевое слово, которое
// принимает check, движок исполняет (#750).
func TestInputSchemaCorpus(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/golden/input-schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var corpus struct {
		Checked []struct {
			Keyword string      `json:"keyword"`
			Defs    jsonv.Raw   `json:"defs"`
			Schema  jsonv.Raw   `json:"schema"`
			Accepts []jsonv.Raw `json:"accepts"`
			Refuses []jsonv.Raw `json:"refuses"`
		} `json:"checked"`
		Annotations jsonv.Raw `json:"annotations"`
	}
	if err := json.Unmarshal(raw, &corpus); err != nil {
		t.Fatal(err)
	}
	object := func(key string, value any) *jsonv.Object {
		o := jsonv.NewObject()
		o.Set(key, value)
		return o
	}
	for _, c := range corpus.Checked {
		root := object("properties", object("v", c.Schema.V))
		root.Set("$defs", c.Defs.V)
		if err := checkSchemaPatterns("w", root); err != nil {
			t.Errorf("%s: %v", c.Keyword, err)
		}
		for want, values := range map[bool][]jsonv.Raw{true: c.Accepts, false: c.Refuses} {
			if len(values) == 0 {
				t.Errorf("%s: нет значений для %v", c.Keyword, want)
			}
			for _, value := range values {
				if got := inputValuesValid(root, object("v", value.V)); got != want {
					t.Errorf("%s: %v принято=%v, ждали %v", c.Keyword, value.V, got, want)
				}
			}
		}
	}
	deepReferences(t)
	annotated := object("properties", object("v", corpus.Annotations.V))
	if err := checkSchemaPatterns("w", annotated); err != nil {
		t.Errorf("аннотации не сужают значение: %v", err)
	}
	if !inputValuesValid(annotated, object("v", 1.0)) {
		t.Error("аннотации не сужают значение")
	}
}

// Длина цепочки $ref и глубина значения не ограничены: check принимает и то и другое. Цикл, который не спускается
// в значение, check отвергает, а движок на нём не зависает.
func deepReferences(t *testing.T) {
	object := func(pairs ...any) *jsonv.Object {
		o := jsonv.NewObject()
		for i := 0; i < len(pairs); i += 2 {
			o.Set(pairs[i].(string), pairs[i+1])
		}
		return o
	}
	ref := func(name string) *jsonv.Object { return object("$ref", "#/$defs/"+name) }
	defs := object("Tree", object("type", "object", "properties", object("next", ref("Tree"))), "loop", ref("loop"))
	for i := range 40 {
		defs.Set(fmt.Sprintf("d%d", i), ref(fmt.Sprintf("d%d", i+1)))
	}
	defs.Set("d40", object("type", "string"))
	holds := func(name string, value any) bool {
		return inputValuesValid(object("$defs", defs, "properties", object("v", ref(name))), object("v", value))
	}
	tree, broken := any(object()), any(1.0)
	for range 40 {
		tree, broken = object("next", tree), object("next", broken)
	}
	for _, c := range []struct {
		name  string
		value any
		want  bool
	}{{"d0", "x", true}, {"d0", 1.0, false}, {"Tree", tree, true}, {"Tree", broken, false}, {"loop", "x", false}} {
		if got := holds(c.name, c.value); got != c.want {
			t.Errorf("%s: принято=%v, ждали %v", c.name, got, c.want)
		}
	}
}
