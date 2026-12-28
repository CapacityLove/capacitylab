package plan

import (
	"reflect"
	"testing"
)

func TestCapabilitiesPerIterationConnectionsOnlyForLoad(t *testing.T) {
	load, err := Decode([]byte(`{"schema":"capacitylab.load-plan/1","workflows":[{"id":"w","role":"load","connections":"per-iteration"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	if got := load.Capabilities(); !reflect.DeepEqual(got, []string{"connections.per-iteration"}) {
		t.Fatalf("load: %v", got)
	}
	bg, err := Decode([]byte(`{"schema":"capacitylab.load-plan/1","workflows":[{"id":"bg","role":"background","connections":"per-iteration"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	if got := bg.Capabilities(); len(got) != 1 || got[0] != "workflows.background" {
		t.Fatalf("background: %v", got)
	}
}

func TestCapabilities(t *testing.T) {
	p, err := Decode([]byte(`{"schema":"capacitylab.load-plan/1",
		"operations":[{"id":"a","body":{"kind":"json","value":{}},"responseChecks":[{"kind":"status"}]}],
		"setup":{"id":"s","program":{"steps":[{"stepId":"x","timeoutMilliseconds":500}]}},
		"workflows":[{"id":"w","role":"background","arrivals":{"kind":"closed"},"phases":[{},{}],
			"program":{"steps":[],"program":{"workflows":{"m":{"steps":[{"kind":"wait"},
				{"kind":"request","request":{"stepId":"r","stream":"sse","websocket":null}}]}}}}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"arrivals.closed", "operations.body.json", "operations.responseChecks", "program.structured",
		"program.wait", "setup", "steps.stream", "steps.timeoutMilliseconds", "workflows.background", "workflows.phases"}
	if got := p.Capabilities(); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	odd, _ := Decode([]byte(`{"schema":"capacitylab.load-plan/1","operations":[{"id":"a","body":{"kind":"x<script>"}}]}`))
	if got := odd.Capabilities(); !reflect.DeepEqual(got, []string{"operations.body.other"}) {
		t.Fatalf("неизвестный вид тела: %v", got)
	}
	empty, _ := Decode([]byte(`{"schema":"capacitylab.load-plan/1"}`))
	if got := empty.Capabilities(); len(got) != 0 {
		t.Fatalf("пустой план: %v", got)
	}
}
