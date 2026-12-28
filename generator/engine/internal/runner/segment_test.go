package runner

import (
	"encoding/json"
	"math/rand/v2"
	"strings"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/dispatch"
	"capacitylab.dev/engine/internal/simtarget"
)

// withJob правит задание (и план внутри него).
func withJob(t *testing.T, raw []byte, edit func(j, p m)) []byte {
	t.Helper()
	var j m
	if err := json.Unmarshal(raw, &j); err != nil {
		t.Fatal(err)
	}
	edit(j, j["plan"].(m))
	out, err := json.Marshal(j)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

const sequence = "0,1/3,2/3,1"

var parts = []string{"0:1/3", "1/3:2/3", "2/3:1"}

// Сегменты не пересекаются и вместе берут все тики.
func TestSegmentsPartitionTicks(t *testing.T) {
	var segs []segment
	for _, s := range parts {
		g, err := parseSegment(s, sequence)
		if err != nil {
			t.Fatal(err)
		}
		segs = append(segs, g)
	}
	for k := int64(0); k < 1000; k++ {
		n := 0
		for _, g := range segs {
			if g.owns(k) {
				n++
			}
		}
		if n != 1 {
			t.Fatalf("tick %d owned by %d parts", k, n)
		}
	}
	if _, err := parseSegment("1/2:1/3", ""); err == nil {
		t.Fatal("empty segment accepted")
	}
}

// Три части одного плана вместе отправляют ровно запланированные тики, а частоту ступени каждая шлёт полную; once — только первая часть.
func TestThreePartsSendThePlanExactly(t *testing.T) {
	var total int64
	for i, s := range parts {
		seg := func(_, p m) { p["executionSegment"], p["executionSegmentSequence"] = s, sequence }
		raw := withJob(t, buildJob(t, planSpec{phases: []phase{{id: "s", duration: 1, from: 30, to: 30}}}), seg)
		out := runJob(t, raw, simtarget.New(uint64(10+i)), 30, Options{})
		st := out.summary.Stages[0]
		if out.exitCode() != "0" || out.summary.Requests != 10 || *st.Planned != 10 || st.TargetRPS != 30 {
			t.Fatalf("%s: exit %q, requests %d, planned %d, target rps %v", s, out.exitCode(), out.summary.Requests, *st.Planned, st.TargetRPS)
		}
		total += out.summary.Requests
		once := withJob(t, buildJob(t, planSpec{arrivals: "once", phases: []phase{{id: "smoke", duration: 60, from: 1, to: 1}}}), seg)
		want := int64(0)
		if i == 0 {
			want = 1
		}
		if got := runJob(t, once, simtarget.New(1), 30, Options{}).summary.Requests; got != want {
			t.Fatalf("%s once: %d requests, want %d", s, got, want)
		}
	}
	if total != 30 {
		t.Fatalf("total %d", total)
	}
}

// planned = sent + unsent_dispatch + unsent_slot по каждой ступени, в том числе при обрыве с итерациями в полёте.
func TestAccountingHoldsWithStops(t *testing.T) {
	cases := []struct {
		name       string
		spec       planSpec
		maxSeconds int
		latency    time.Duration
	}{
		{"complete", planSpec{phases: []phase{{id: "a", duration: 1, from: 20, to: 20}, {id: "b", after: 1, duration: 1, from: 40, to: 40}}}, 30, 5 * time.Millisecond},
		{"max_seconds", planSpec{phases: []phase{{id: "a", duration: 5, from: 20, to: 20}}}, 1, 400 * time.Millisecond},
		{"slots", planSpec{inFlight: 2, phases: []phase{{id: "a", duration: 1, from: 20, to: 20}}}, 30, 300 * time.Millisecond},
	}
	for _, c := range cases {
		target := simtarget.New(7)
		lat := c.latency
		target.Latency = func(time.Duration, int, *rand.Rand) time.Duration { return lat }
		var stats []dispatch.StageStats
		runJob(t, buildJob(t, c.spec), target, c.maxSeconds, Options{onStats: func(s []dispatch.StageStats) { stats = s }})
		if len(stats) == 0 {
			t.Fatalf("%s: no stats", c.name)
		}
		for _, st := range stats {
			if st.Planned == 0 || st.Planned != st.Sent+st.UnsentDispatch+st.UnsentSlot {
				t.Fatalf("%s: stage %s planned %d sent %d unsent %d/%d", c.name, st.ID, st.Planned, st.Sent, st.UnsentDispatch, st.UnsentSlot)
			}
		}
	}
}

// Ошибка загрузки плана не цитирует значение секрета ни в причине для Worker, ни в логе.
func TestLoadErrorDoesNotLeakSecrets(t *testing.T) {
	const secret = "s3cr3t-value-42"
	raw := withJob(t, buildJob(t, planSpec{phases: []phase{{id: "s", duration: 1, from: 1, to: 1}}}), func(j, p m) {
		j["secrets"] = m{"CAPACITYLAB_SECRET_0": secret}
		w := p["workflows"].([]any)[0].(m)
		w["program"].(m)["steps"].([]any)[0].(m)["operationId"] = secret
	})
	out := runJob(t, raw, simtarget.New(1), 30, Options{})
	if out.exitCode() != "1" || out.reason() == "" {
		t.Fatalf("exit %q, reason %q", out.exitCode(), out.reason())
	}
	if strings.Contains(out.reason(), secret) || strings.Contains(strings.Join(out.logs, "\n"), secret) {
		t.Fatalf("secret leaked: %q %v", out.reason(), out.logs)
	}
}

// row sequential: номера двух частей не пересекаются (и комнаты по 10 мест), без частей номер — локальный.
func TestSegmentGlobalRowsDisjoint(t *testing.T) {
	a, err := parseSegment("0:1/2", "0,1/2,1")
	if err != nil {
		t.Fatal(err)
	}
	b, err := parseSegment("1/2:1", "0,1/2,1")
	if err != nil {
		t.Fatal(err)
	}
	for _, room := range []int64{1, 10} {
		seen := map[int64]bool{}
		for _, s := range []segment{a, b} {
			for c := range int64(50) {
				for seat := range room {
					row := s.global(c)*room + seat
					if seen[row] {
						t.Fatalf("room %d: row %d twice", room, row)
					}
					seen[row] = true
				}
			}
		}
	}
	w := whole()
	for c := range int64(100) {
		if w.global(c) != c {
			t.Fatalf("whole: %d -> %d", c, w.global(c))
		}
	}
	thirds, _ := parseSegment("1/3:2/3", "")
	if !thirds.owns(thirds.global(0)) || !thirds.owns(thirds.global(7)) {
		t.Fatal("global number outside own ticks")
	}
}
