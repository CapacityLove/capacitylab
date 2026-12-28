package search

import (
	"slices"
	"strings"
	"testing"

	"capacitylab.dev/engine/internal/plan"
)

func cfg(from, to int64, precision float64) *Config {
	p := &plan.Plan{Search: &plan.Search{FromMilli: from, ToMilli: to, Precision: precision},
		AdaptiveHold: &plan.AdaptiveHold{MinSeconds: 20},
		Workflows:    []plan.Workflow{{ID: "w", Phases: []plan.Phase{{ID: "h", DurationSeconds: 60, StartRateMilli: from, RateMilli: from}}}}}
	c, err := Expand(p)
	if err != nil {
		panic(err)
	}
	return c
}

type step struct {
	rate int64
	o    Outcome
}

// walk ведёт поиск по исходам outcome(rate, номер ступени) и возвращает пройденные частоты, паузы и итог.
func walk(t *testing.T, c *Config, outcome func(rate int64, n int) Outcome) ([]step, []bool, *Search) {
	t.Helper()
	s := New(c)
	var steps []step
	var pauses []bool
	for rate := c.From; rate != 0; {
		if len(steps) >= c.Stages {
			t.Fatalf("more than %d stages: %v", c.Stages, steps)
		}
		o := outcome(rate, len(steps))
		steps = append(steps, step{rate, o})
		next, pause := s.Next(rate, o)
		pauses = append(pauses, pause)
		rate = next
	}
	return steps, pauses, s
}

func rates(steps []step) []int64 {
	var out []int64
	for _, s := range steps {
		out = append(out, s.rate)
	}
	return out
}

// Граница 200 it/s без шума: удвоение 10…320, деление 240, 200 (провал на границе), 180, 190 — зона 190…200 уже 10%.
func TestDoublingThenBisection(t *testing.T) {
	c := cfg(10_000, 2_000_000, 0.1)
	steps, pauses, s := walk(t, c, func(rate int64, _ int) Outcome {
		if rate < 200_000 {
			return Pass
		}
		return Fail
	})
	want := []int64{10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 240_000, 200_000, 180_000, 190_000}
	if !slices.Equal(rates(steps), want) || s.End != EndPrecision || s.LastPass != 190_000 || s.FirstFail != 200_000 {
		t.Fatalf("rates %v, end %s, %d…%d", rates(steps), s.End, s.LastPass, s.FirstFail)
	}
	// Пауза — только перед ступенью после провала.
	if !slices.Equal(pauses, []bool{false, false, false, false, false, true, true, true, false, false}) {
		t.Fatalf("pauses %v", pauses)
	}
	if c.Stages != 14 { // ceil(log2 200) + ceil(log2 10) + 2
		t.Fatalf("stages %d", c.Stages)
	}
}

// Expand разворачивает полку в ступени, но capabilities_used видит поиск, а не phases.
func TestCapabilitiesAfterExpand(t *testing.T) {
	p := &plan.Plan{Search: &plan.Search{FromMilli: 10_000, ToMilli: 100_000, Precision: 0.1},
		AdaptiveHold: &plan.AdaptiveHold{MinSeconds: 20},
		Workflows:    []plan.Workflow{{ID: "w", Phases: []plan.Phase{{ID: "h", DurationSeconds: 60, StartRateMilli: 10_000, RateMilli: 10_000}}}}}
	if _, err := Expand(p); err != nil {
		t.Fatal(err)
	}
	if got := p.Capabilities(); !slices.Equal(got, []string{"adaptiveHold", "search"}) {
		t.Fatalf("capabilities %v", got)
	}
}

func TestHoldsToAndBelowFrom(t *testing.T) {
	c := cfg(10_000, 75_000, 0.1)
	steps, _, s := walk(t, c, func(int64, int) Outcome { return Pass })
	if !slices.Equal(rates(steps), []int64{10_000, 20_000, 40_000, 75_000}) || s.End != EndHoldsTo || s.FirstFail != 0 {
		t.Fatalf("rates %v, end %s", rates(steps), s.End)
	}
	steps, _, s = walk(t, c, func(int64, int) Outcome { return Fail })
	if len(steps) != 1 || s.End != EndBelowFrom || s.LastPass != 0 {
		t.Fatalf("rates %v, end %s", rates(steps), s.End)
	}
}

// «Не определено» — провал для деления; две подряд в одной зоне precision останавливают поиск.
func TestInconclusiveCountsAsFailAndTwoInOneZoneStop(t *testing.T) {
	c := cfg(10_000, 1_000_000, 0.1)
	steps, _, s := walk(t, c, func(rate int64, _ int) Outcome {
		switch {
		case rate < 150_000:
			return Pass
		case rate <= 260_000:
			return Inconclusive
		}
		return Fail
	})
	// Одиночные «не определено» (160, 150) между pass — провалы для деления, поиск идёт до точности.
	if s.End != EndPrecision || s.LastPass < 140_000 || s.FirstFail > 160_000 {
		t.Fatalf("rates %v, end %s, %d…%d", steps, s.End, s.LastPass, s.FirstFail)
	}
	steps, _, s = walk(t, cfg(100_000, 1_000_000, 0.1), func(rate int64, _ int) Outcome {
		switch {
		case rate <= 200_000:
			return Pass
		case rate < 400_000:
			return Inconclusive
		}
		return Fail
	})
	// 300 и 250, 250 и 225 — дальше 10% друг от друга; 225 и 212,5 — в одной зоне: стоп.
	if s.End != EndInconclusiveZone || !slices.Equal(rates(steps), []int64{100_000, 200_000, 400_000, 300_000, 250_000, 225_000, 212_500}) {
		t.Fatalf("rates %v, end %s", steps, s.End)
	}
	steps, _, s = walk(t, cfg(100_000, 1_000_000, 0.3), func(rate int64, _ int) Outcome {
		switch {
		case rate <= 200_000:
			return Pass
		case rate < 400_000:
			return Inconclusive
		}
		return Fail
	})
	// precision 30%: 300 и 250 «не определено» подряд в одной зоне — стоп.
	if s.End != EndInconclusiveZone || !slices.Equal(rates(steps), []int64{100_000, 200_000, 400_000, 300_000, 250_000}) {
		t.Fatalf("rates %v, end %s", rates(steps), s.End)
	}
}

func TestNotDeliveredAndTooFewStop(t *testing.T) {
	for _, tc := range []struct {
		o   Outcome
		end string
	}{{NotDelivered, EndNotDelivered}, {TooFew, EndTooFew}, {Stopped, EndStopped}} {
		steps, _, s := walk(t, cfg(10_000, 1_000_000, 0.1), func(rate int64, _ int) Outcome {
			if rate < 40_000 {
				return Pass
			}
			return tc.o
		})
		if len(steps) != 3 || s.End != tc.end || s.LastPass != 20_000 || s.FirstFail != 0 {
			t.Fatalf("%s: rates %v, end %s", tc.o, rates(steps), s.End)
		}
	}
}

// target_stop: сначала провал ступени, пауза и ступень ниже; если цель не отвечает и там — конец поиска (и прогона).
// На первой ступени ниже некуда — сразу конец.
func TestTargetStopRetriesLowerOnce(t *testing.T) {
	steps, pauses, s := walk(t, cfg(10_000, 1_000_000, 0.1), func(rate int64, _ int) Outcome {
		switch {
		case rate >= 160_000:
			return TargetStop // перегруженная цель перестаёт отвечать
		case rate > 100_000:
			return Fail
		}
		return Pass
	})
	r := rates(steps)
	if s.End != EndPrecision || r[4] != 160_000 || r[5] != 120_000 || !pauses[4] || s.LastPass < 90_000 || s.FirstFail > 110_000 {
		t.Fatalf("rates %v, pauses %v, end %s, %d…%d", r, pauses, s.End, s.LastPass, s.FirstFail)
	}
	steps, _, s = walk(t, cfg(10_000, 1_000_000, 0.1), func(rate int64, n int) Outcome {
		if n >= 3 {
			return TargetStop // цель легла
		}
		return Pass
	})
	if s.End != EndTargetStop || !slices.Equal(rates(steps), []int64{10_000, 20_000, 40_000, 80_000, 60_000}) {
		t.Fatalf("rates %v, end %s", rates(steps), s.End)
	}
	steps, _, s = walk(t, cfg(10_000, 1_000_000, 0.1), func(int64, int) Outcome { return TargetStop })
	if s.End != EndTargetStop || len(steps) != 1 {
		t.Fatalf("rates %v, end %s", rates(steps), s.End)
	}
}

func TestExpandSplitsTheMix(t *testing.T) {
	p := &plan.Plan{Search: &plan.Search{FromMilli: 10_000, ToMilli: 80_000, Precision: 0.1},
		AdaptiveHold: &plan.AdaptiveHold{MinSeconds: 20},
		Workflows: []plan.Workflow{
			{ID: "a", Phases: []plan.Phase{{ID: "h", DurationSeconds: 90, StartRateMilli: 7_500, RateMilli: 7_500}}},
			{ID: "b", Phases: []plan.Phase{{ID: "h", DurationSeconds: 90, StartRateMilli: 2_500, RateMilli: 2_500}}},
			{ID: "bg", Role: "background", Phases: []plan.Phase{{ID: "bg", DurationSeconds: 999, RateMilli: 1000}}},
		}}
	c, err := Expand(p)
	if err != nil {
		t.Fatal(err)
	}
	if c.Stages != 3+4+2 || len(p.Workflows[0].Phases) != c.Stages || p.Workflows[1].Phases[2].ID != "s3" || len(p.Workflows[2].Phases) != 1 {
		t.Fatalf("stages %d, phases %+v", c.Stages, p.Workflows[1].Phases)
	}
	if ph := c.Phase(3, "a", 40_000); ph.RateMilli != 30_000 || ph.StartRateMilli != 30_000 || ph.DurationSeconds != 90 || ph.ID != "s4" {
		t.Fatalf("phase %+v", ph)
	}
	if c.RPS(40_000) != 40 {
		t.Fatalf("rps %v", c.RPS(40_000))
	}
	for _, bad := range []func(*plan.Plan){
		func(p *plan.Plan) { p.AdaptiveHold = nil },
		func(p *plan.Plan) { p.Search.Precision = 1 },
		func(p *plan.Plan) { p.Search.ToMilli = 1 },
		func(p *plan.Plan) { p.Workflows[0].Phases = append(p.Workflows[0].Phases, p.Workflows[0].Phases[0]) },
		func(p *plan.Plan) { p.Search.Precision = 0.6 },
		func(p *plan.Plan) { p.Workflows[0].Phases[0].DurationSeconds = 10 },
		// b — 1% смеси: на from 1 it/s за 90 s ему досталось бы 0,9 итерации.
		func(p *plan.Plan) {
			p.Search.FromMilli = 1000
			p.Workflows[1].Phases[0].StartRateMilli, p.Workflows[1].Phases[0].RateMilli = 50, 50
		},
	} {
		p := &plan.Plan{Search: &plan.Search{FromMilli: 10_000, ToMilli: 80_000, Precision: 0.1},
			AdaptiveHold: &plan.AdaptiveHold{MinSeconds: 20},
			Workflows: []plan.Workflow{{ID: "a", Phases: []plan.Phase{{ID: "h", DurationSeconds: 90, StartRateMilli: 5000, RateMilli: 5000}}},
				{ID: "b", Phases: []plan.Phase{{ID: "h", DurationSeconds: 90, StartRateMilli: 5000, RateMilli: 5000}}}}}
		if _, err := Expand(clonePlan(p)); err != nil {
			t.Fatalf("base plan: %v", err)
		}
		bad(p)
		if _, err := Expand(p); err == nil || !strings.HasPrefix(err.Error(), "plan: search") {
			t.Fatalf("err %v", err)
		}
	}
}

func clonePlan(p *plan.Plan) *plan.Plan {
	q := *p
	s := *p.Search
	q.Search = &s
	q.Workflows = nil
	for _, w := range p.Workflows {
		w.Phases = append([]plan.Phase(nil), w.Phases...)
		q.Workflows = append(q.Workflows, w)
	}
	return &q
}

// Scenario: A search of rooms ignores precision — 2..16 комнат с precision 10 %: 2 и 4 проходят, 8 проваливается,
// 6 проходит, 7 проваливается — граница 6–7, хотя 1/6 больше 10 %; середина — вниз до целой комнаты.
func TestRoomSearchIgnoresPrecision(t *testing.T) {
	s := New(&Config{From: 2000, To: 16000, Precision: 0.1, Rooms: true, Stages: 8})
	steps := []struct {
		level int64
		o     Outcome
		next  int64
		pause bool
	}{{2, Pass, 4, false}, {4, Pass, 8, false}, {8, Fail, 6, true}, {6, Pass, 7, false}, {7, Fail, 0, false}}
	for _, st := range steps {
		next, pause := s.Next(st.level*1000, st.o)
		if next != st.next*1000 || pause != st.pause {
			t.Fatalf("after %d %s: next %d pause %v, want %d %v", st.level, st.o, next, pause, st.next, st.pause)
		}
	}
	if s.End != EndPrecision || s.LastPass != 6000 || s.FirstFail != 7000 {
		t.Fatalf("end %s %d…%d", s.End, s.LastPass, s.FirstFail)
	}
	r := New(&Config{From: 1000, To: 16000, Precision: 0.5, Rooms: true, Stages: 9})
	r.Next(1000, Pass)
	r.Next(2000, Pass)
	if next, _ := r.Next(4000, Fail); next != 3000 {
		t.Fatalf("floor midpoint of 2 and 4 rooms: %d", next)
	}
}
