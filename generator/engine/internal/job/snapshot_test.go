package job

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"capacitylab.dev/engine/internal/summary"
)

// Снимок, который не помещается к Worker, теряет причины провалов — но не у координатора: он считает разницу по
// данным, и сумма разниц равна накопленному, даже когда причина выходит в частые из «other» (#753).
func TestFramesCountEveryReasonOnce(t *testing.T) {
	at := func(second int, reasons map[string]int64) Snapshot {
		s := Snapshot{ElapsedS: second, MediaFailed: map[string]int64{"token": int64(second)}}
		for i := range summary.SeriesStepsMax {
			var failed int64
			for _, n := range reasons {
				failed += n
			}
			s.Operations = append(s.Operations, summary.LiveOperation{Operation: fmt.Sprintf("op%02d", i) + strings.Repeat("ж", 120),
				Failed: failed, Reasons: reasons})
		}
		// Чётные секунды снимок переполнен ступенями.
		if second%2 == 0 {
			for range 16 {
				s.Stages = append(s.Stages, LiveStage{ID: strings.Repeat("😀", 128)})
			}
			s.Transactions = []summary.LiveTransaction{{Workflow: strings.Repeat("w", SnapshotMax-6000)}}
		}
		return s
	}
	seconds := []Snapshot{
		at(1, map[string]int64{"500": 20}),
		at(2, map[string]int64{"500": 40, "timeout": 30, "502": 20, "503": 10, "504": 5}),
		at(3, map[string]int64{"500": 60, "timeout": 50, "502": 40, "503": 30, "504": 60, "429": 1}),
	}
	line, err := seconds[1].Line()
	if err != nil || len(line) > SnapshotMax || strings.Contains(string(line), "reasons") {
		t.Fatalf("тесту нужен снимок без причин: %d байт, %v", len(line), err)
	}
	var total, failed, media int64
	prev := Snapshot{}
	for _, snap := range seconds {
		bucket := frameOf(&prev, &snap).Buckets[0]
		if n := len(bucket.Ops[0].Reasons); n > summary.LiveReasons {
			t.Fatalf("%d причин в кадре", n)
		}
		for _, n := range bucket.Ops[0].Reasons {
			total += n
		}
		failed, media, prev = failed+bucket.Ops[0].Failed, media+bucket.MediaFailed["token"], snap
	}
	if total != 241 || failed != 241 || media != 3 {
		t.Fatalf("причин %d, провалов %d, медиа %d", total, failed, media)
	}
}

// Поля секунды едут только координатору: ни Worker, ни строка офлайн-раннера их не несут.
func TestSecondGoesToTheCoordinator(t *testing.T) {
	snap := Snapshot{Schema: ProgressSchema, ElapsedS: 8}
	bare, err := snap.Line()
	if err != nil {
		t.Fatal(err)
	}
	snap.Second = &Second{StageID: "s2", Health: &Health{CPUPct: 90}, DispatchDelayP99Ms: 7.5, Evidence: json.RawMessage(`{"k":7}`)}
	if line, err := snap.Line(); err != nil || string(line) != string(bare) {
		t.Fatalf("%s %v", line, err)
	}
	frame := frameOf(&Snapshot{}, &snap)
	if b := frame.Buckets[0]; b.StageID != "s2" || b.DispatchDelayP99Ms != 7.5 || frame.Health.CPUPct != 90 || string(b.Evidence) != `{"k":7}` {
		t.Fatalf("%+v", frame)
	}
}
