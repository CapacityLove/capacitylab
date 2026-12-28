//go:build go1.25

package runner

import (
	"encoding/json"
	"fmt"
	"math"
	"math/rand/v2"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/simtarget"
	"capacitylab.dev/engine/internal/summary"
)

// Поиск ёмкости (design.md, «Возможности движка: поиск ёмкости») в пузыре testing/synctest на simtarget.

// searchJob — поиск from…to it/s с точностью precision, hold.min 20 s и hold.max 60 s, SLO p95 < 250 ms.
func searchJob(t *testing.T, from, to, precision float64) []byte {
	return searchJobHold(t, from, to, precision, 20)
}

func searchJobHold(t *testing.T, from, to, precision float64, holdMin int64) []byte {
	return buildJob(t, planSpec{holdMin: holdMin, stop: sloP95(250), inFlight: 4000,
		search: &plan.Search{FromMilli: int64(from * 1000), ToMilli: int64(to * 1000), Precision: precision},
		phases: []phase{{id: "h", duration: 60, from: from, to: from}}})
}

// noisy — время обслуживания ms ± 30%.
func noisy(ms float64) func(time.Duration, int, *rand.Rand) time.Duration {
	return func(_ time.Duration, _ int, rng *rand.Rand) time.Duration {
		return time.Duration(ms * (1 + 0.3*(2*rng.Float64()-1)) * float64(time.Millisecond))
	}
}

func searchOf(t *testing.T, out outcome) *summary.Search {
	t.Helper()
	s := out.summary.Search
	if s == nil {
		t.Fatalf("no search in the summary: code %d, reason %q, logs %v", out.code, out.reason(), out.logs)
	}
	return s
}

func trail(s *summary.Search) string {
	var b strings.Builder
	for _, d := range s.Decisions {
		fmt.Fprintf(&b, "%s@%g(%gs):%s ", d.Stage, d.RPS, d.StartS, d.Outcome)
	}
	return b.String()
}

// Цель известной ёмкости с шумом: 10 обработчиков по 50 ms ± 30% держат 200 it/s. Поиск 10…1000 с точностью 10%
// находит lastPass в пределах 10% ниже истинной границы, firstFail — не ниже неё. Частота меняется на лету: ступени
// сводки идут с частотами решений, после провала — пауза 10 s. «Не определено» у границы записано как ожидаемое:
// у этой модели очередь у 200 it/s растёт или нет почти детерминированно, и за три засева «не определено» не было
// ни разу (ожидаем 0, допуск — одна ступень). Ступень на самой границе (200 = ёмкость) может пройти: lastPass ≤ 200.
func TestSearchFindsKnownBoundary(t *testing.T) {
	const capacity = 200.0
	inconclusive, stages := 0, 0
	for seed := uint64(1); seed <= 3; seed++ {
		synctest.Test(t, func(t *testing.T) {
			target := simtarget.New(seed)
			target.Workers = 10
			target.Latency = noisy(50)
			out := runJob(t, searchJob(t, 10, 1000, 0.1), target, 3600, Options{sample: calm, RequestTimeout: 30 * time.Second})
			s := searchOf(t, out)
			t.Logf("seed %d: %s end %s, %v…%v", seed, trail(s), s.End, *s.LastPass, *s.FirstFail)
			if out.code != job.ExitOK || out.exitCode() != "0" || s.End != "precision" && s.End != "inconclusive_zone" {
				t.Fatalf("code %d, reason %q, end %s", out.code, out.reason(), s.End)
			}
			if s.LastPass == nil || s.FirstFail == nil || *s.LastPass < capacity*0.9 || *s.LastPass > capacity || *s.FirstFail < capacity*0.95 {
				t.Fatalf("boundary %v…%v, true %v: %s", s.LastPass, s.FirstFail, capacity, trail(s))
			}
			if len(out.summary.Stages) != len(s.Decisions) {
				t.Fatalf("%d stages, %d decisions", len(out.summary.Stages), len(s.Decisions))
			}
			for i, d := range s.Decisions {
				st := out.summary.Stages[i]
				if st.ID != d.Stage || st.TargetRPS != d.RPS || st.AdaptiveHold == nil {
					t.Fatalf("stage %+v, decision %+v", st, d)
				}
				// Ступень несёт свою частоту: ответов около частоты × длительность.
				if r := float64(st.Requests) / (d.RPS * st.DurationS); r < 0.85 || r > 1.1 {
					t.Fatalf("stage %s: %d requests at %v/s over %v s", st.ID, st.Requests, d.RPS, st.DurationS)
				}
				if i > 0 {
					prev := s.Decisions[i-1]
					gap := d.StartS - prev.StartS - out.summary.Stages[i-1].DurationS
					pauseOK := prev.Outcome == "pass" && prev.PauseS == 0 || prev.Outcome != "pass" && (prev.PauseS == 0 || prev.PauseS >= 3 && prev.PauseS <= 30)
					if *prev.NextRPS != d.RPS || gap < prev.PauseS || gap > prev.PauseS+1.01 || !pauseOK {
						t.Fatalf("decision %+v → stage %+v, gap %v", prev, d, gap)
					}
				}
				if d.Outcome == "inconclusive" {
					inconclusive++
				}
			}
			stages += len(s.Decisions)
		})
	}
	t.Logf("inconclusive %d of %d stages", inconclusive, stages)
	if inconclusive > 1 {
		t.Fatalf("inconclusive %d of %d stages, expected 0", inconclusive, stages)
	}
}

// kneeTarget — задержка растёт с частотой прошлой секунды плавно: медиана 50 ms · (r/100)², логнормальный шум σ = 0,5.
// p95 = медиана · e^(1,645σ), так что SLO p95 < 250 ms держится до r* = 100·√(250 / e^(1,645·0,5) / 50) ≈ 148,2 it/s.
// Доля медленных ответов у r* около 5% — там «не определено» норма, а не 3–5%, как на лестнице.
func kneeTarget(seed uint64) (*simtarget.Target, float64) {
	target := simtarget.New(seed)
	var sec, count, last int64
	target.Latency = func(elapsed time.Duration, _ int, rng *rand.Rand) time.Duration {
		if s := int64(elapsed / time.Second); s != sec {
			last = 0
			if s == sec+1 {
				last = count
			}
			sec, count = s, 0
		}
		count++
		r := float64(last) / 100
		return time.Duration(50 * r * r * math.Exp(0.5*rng.NormFloat64()) * float64(time.Millisecond))
	}
	return target, 100 * math.Sqrt(250/math.Exp(1.6448536*0.5)/50)
}

// Плавное колено с шумом: lastPass в пределах точности ниже r*, firstFail не ниже r* − 2% (у самой границы ступень
// бывает fail или «не определено» и чуть ниже r*). Ожидаемое (три засева): 10…160 удвоением, 120 и 140 — pass,
// 150 — провал или «не определено», конец по точности на 140…150; «не определено» — не больше одной ступени на поиск.
func TestSearchKneeWithNoise(t *testing.T) {
	inconclusive, stages := 0, 0
	for seed := uint64(11); seed <= 13; seed++ {
		synctest.Test(t, func(t *testing.T) {
			target, boundary := kneeTarget(seed)
			out := runJob(t, searchJob(t, 10, 1000, 0.1), target, 3600, Options{sample: calm})
			s := searchOf(t, out)
			t.Logf("seed %d: %s end %s, %v…%v, r* %.1f", seed, trail(s), s.End, *s.LastPass, *s.FirstFail, boundary)
			if s.End != "precision" && s.End != "inconclusive_zone" {
				t.Fatalf("end %s", s.End)
			}
			if *s.LastPass < boundary*0.9 || *s.LastPass > boundary || *s.FirstFail < boundary*0.98 {
				t.Fatalf("boundary %v…%v, true %.1f", *s.LastPass, *s.FirstFail, boundary)
			}
			for _, d := range s.Decisions {
				if d.Outcome == "inconclusive" {
					inconclusive++
				}
			}
			stages += len(s.Decisions)
		})
	}
	t.Logf("inconclusive %d of %d stages", inconclusive, stages)
	if inconclusive > 3 {
		t.Fatalf("inconclusive %d of %d stages, expected at most one per search", inconclusive, stages)
	}
}

// Провал первой ступени: цель держит 5 it/s, а поиск начинается с 10 — «не держит даже from», одна ступень.
func TestSearchFirstStageFails(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(41)
		target.Workers = 1
		target.Latency = noisy(200)
		out := runJob(t, searchJob(t, 10, 100, 0.1), target, 900, Options{sample: calm, RequestTimeout: 30 * time.Second})
		s := searchOf(t, out)
		if out.code != job.ExitOK || s.End != "below_from" || len(s.Decisions) != 1 || s.LastPass != nil || *s.FirstFail != 10 {
			t.Fatalf("code %d, %s end %s", out.code, trail(s), s.End)
		}
		if len(out.summary.Stages) != 1 || out.summary.SloStop != nil {
			t.Fatalf("stages %d, slo stop %+v", len(out.summary.Stages), out.summary.SloStop)
		}
	})
}

// Без провала до to: удвоение 10, 20, 40, 75 (не выше to) — «держит не меньше to», без пауз.
func TestSearchHoldsTo(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(42)
		target.Latency = jitter(20)
		out := runJob(t, searchJob(t, 10, 75, 0.1), target, 900, Options{sample: calm})
		s := searchOf(t, out)
		if s.End != "holds_to" || len(s.Decisions) != 4 || s.FirstFail != nil || *s.LastPass != 75 || s.Decisions[3].RPS != 75 {
			t.Fatalf("%s end %s", trail(s), s.End)
		}
		for _, d := range s.Decisions {
			if d.PauseS != 0 || d.Outcome != "pass" {
				t.Fatalf("decision %+v", d)
			}
		}
	})
}

// hold.min = hold.max: стабильный pass решается только на hold.max (исход полки hold_max) и для поиска — pass.
func TestSearchStablePassAtHoldMax(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(47)
		target.Latency = jitter(20)
		out := runJob(t, searchJobHold(t, 10, 40, 0.1, 60), target, 900, Options{sample: calm})
		s := searchOf(t, out)
		if s.End != "holds_to" || len(s.Decisions) != 3 || *s.LastPass != 40 {
			t.Fatalf("%s end %s", trail(s), s.End)
		}
		for i, d := range s.Decisions {
			if st := out.summary.Stages[i]; d.Outcome != "pass" || st.AdaptiveHold.End != "hold_max" || st.DurationS != 60 {
				t.Fatalf("decision %+v, stage %+v, %v s", d, st.AdaptiveHold, st.DurationS)
			}
		}
	})
}

// Генератор не довёз (p99 планировщика 12 ms): первая ступень закрывается «не довёз» на hold.min, поиск кончается.
func TestSearchStopsWhenNotDelivered(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(43)
		target.Latency = jitter(10)
		late := func() summary.SelfSample { return summary.SelfSample{SchedP99Ms: 12} }
		out := runJob(t, searchJob(t, 10, 100, 0.1), target, 900, Options{sample: late})
		s := searchOf(t, out)
		if s.End != "not_delivered" || len(s.Decisions) != 1 || s.Decisions[0].Outcome != "not_delivered" || out.summary.DurationS > 25 {
			t.Fatalf("%s end %s, %v s", trail(s), s.End, out.summary.DurationS)
		}
	})
}

// overloadCutoff — цель, что под нагрузкой выше limit it/s перестаёт принимать соединения (по частоте прошлой
// секунды), а без неё снова отвечает.
func overloadCutoff(limit int) func(time.Duration) bool {
	var sec, count, last int64
	var mu = make(chan struct{}, 1)
	return func(elapsed time.Duration) bool {
		mu <- struct{}{}
		defer func() { <-mu }()
		if s := int64(elapsed / time.Second); s != sec {
			if s == sec+1 {
				last = count
			} else {
				last = 0
			}
			sec, count = s, 0
		}
		count++
		return last > int64(limit)
	}
}

// target_stop в поиске: цель не отвечает выше 85 it/s — это провал ступени, а не конец прогона; после
// адаптивной паузы ступень ниже уже отвечает, поиск идёт дальше до точности.
func TestSearchTargetStopFailsTheStageFirst(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(44)
		target.Latency = jitter(10)
		target.Down = overloadCutoff(85)
		out := runJob(t, searchJob(t, 20, 160, 0.1), target, 1800, Options{sample: calm, StopGrace: time.Second})
		s := searchOf(t, out)
		if out.code != job.ExitOK || out.reason() != "" || out.summary.TargetStop != nil || s.End != "precision" {
			t.Fatalf("code %d, reason %q, %s end %s", out.code, out.reason(), trail(s), s.End)
		}
		d := s.Decisions
		if len(d) < 4 || d[2].RPS != 100 || d[2].Outcome != "target_stop" || d[2].PauseS < 3 || d[2].PauseS > 30 || *d[2].NextRPS != 75 || d[3].Outcome != "pass" {
			t.Fatalf("%s", trail(s))
		}
		if *s.LastPass < 75 || *s.FirstFail > 90 {
			t.Fatalf("boundary %v…%v: %s", *s.LastPass, *s.FirstFail, trail(s))
		}
		if st := out.summary.Stages[2]; st.AdaptiveHold.End != "fail" || st.DurationS > 20 {
			t.Fatalf("stage at 100: %+v, %v s", st.AdaptiveHold, st.DurationS)
		}
	})
}

// Цель легла: target_stop на ступени и на следующей, более низкой — прогон обрывается с target_stop.
func TestSearchTargetStopTwiceStopsTheRun(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(45)
		target.Latency = jitter(10)
		target.Down = func(elapsed time.Duration) bool { return elapsed > 50*time.Second }
		out := runJob(t, searchJob(t, 20, 160, 0.1), target, 1800, Options{sample: calm, StopGrace: time.Second})
		s := searchOf(t, out)
		if out.reason() != "target_stop: no_response" || out.summary.TargetStop == nil || s.End != "target_stop" {
			t.Fatalf("code %d, reason %q, %s end %s", out.code, out.reason(), trail(s), s.End)
		}
		d := s.Decisions
		if n := len(d); n < 2 || d[n-1].Outcome != "target_stop" || d[n-2].Outcome != "target_stop" || d[n-1].RPS >= d[n-2].RPS || d[n-1].NextRPS != nil {
			t.Fatalf("%s", trail(s))
		}
	})
}

// Остановка посреди поиска: открытая ступень — «stopped», поиск — «stopped».
func TestSearchStoppedMidStage(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(46)
		target.Latency = jitter(10)
		out := runWith(t, &simtarget.Worker{Job: searchJob(t, 10, 1000, 0.1), Token: "run-token", StopAfter: 30}, target, 900, Options{sample: calm})
		s := searchOf(t, out)
		if n := len(s.Decisions); s.End != "stopped" || n < 2 || s.Decisions[n-1].Outcome != "stopped" || len(out.summary.Stages) != n {
			t.Fatalf("%s end %s, stages %d", trail(s), s.End, len(out.summary.Stages))
		}
	})
}

// Живой ход: снимок несёт закрытые ступени поиска с вердиктом и решением — те же частоты и исходы, что сводка.
// Последний снимок ушёл не позже, чем закрылась предпоследняя ступень, поэтому в нём — хотя бы первые три; иногда
// в нём и последняя, которой поиск кончился: у неё, как и в сводке, нет следующей частоты.
func TestSearchLiveStages(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := simtarget.New(42)
		target.Latency = jitter(20)
		w := &simtarget.Worker{Job: searchJob(t, 10, 75, 0.1), Token: "run-token"}
		out := runWith(t, w, target, 900, Options{sample: calm})
		s := searchOf(t, out)
		_, last, _ := w.Progress()
		var snap struct {
			Stages []job.LiveStage `json:"stages"`
		}
		if err := json.Unmarshal(last, &snap); err != nil || len(snap.Stages) < 3 || len(snap.Stages) > len(s.Decisions) {
			t.Fatalf("snapshot %s: %v", last, err)
		}
		for i, st := range snap.Stages {
			d, sum := s.Decisions[i], out.summary.Stages[i]
			if st.ID != d.Stage || st.RPS != d.RPS || st.Verdict != "pass" || st.End != sum.AdaptiveHold.End || st.Decision == nil ||
				st.Decision.Outcome != d.Outcome || (st.Decision.NextRPS == nil) != (d.NextRPS == nil) ||
				(d.NextRPS != nil && *st.Decision.NextRPS != *d.NextRPS) ||
				st.Requests == 0 || st.P95Ms < 15 || st.P95Ms > 25 || math.Abs(st.StartS-d.StartS) > 0.01 || math.Abs(st.DurationS-sum.DurationS) > 1.01 {
				t.Fatalf("live stage %+v, decision %+v, summary stage %s %v s %+v", st, d, sum.ID, sum.DurationS, sum.AdaptiveHold)
			}
		}
	})
}

// Часть прогона из нескольких машин видит только свою долю: поиск и полки у каждой пошли бы своей дорогой, поэтому
// такой план движок не исполняет, и флаг coordinator задания этого не меняет (общих решений координатор не шлёт).
func TestSearchRefusesAShareOfThePlan(t *testing.T) {
	var j map[string]any
	if err := json.Unmarshal(searchJob(t, 10, 1000, 0.1), &j); err != nil {
		t.Fatal(err)
	}
	p := j["plan"].(map[string]any)
	p["executionSegment"], p["executionSegmentSequence"] = "3/5:1", "0,3/5,1"
	j["coordinator"] = true
	raw, err := json.Marshal(j)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := prepare(Options{Logf: func(string) {}}, raw); err == nil || !strings.Contains(err.Error(), "adaptiveHold runs from one region only") {
		t.Fatalf("prepare: %v", err)
	}
}
