// Package search — поиск ёмкости в движке (design.md, «Возможности движка: поиск ёмкости», «Алгоритм»): удвоение от from
// до to, затем деление пополам между последней прошедшей и первой проваленной ступенью, пока зона не станет уже
// precision. Здесь — чистые решения по исходу ступени и разворот плана в ступени; частоту на лету, паузы и
// target_stop ведёт internal/runner.
package search

import (
	"fmt"
	"math"
	"time"

	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/schedule"
)

// Точность поиска (доля): та же проверка у схемы плана (SEARCH_PRECISION в shared/load-plan.ts).
const (
	MinPrecision = 0.01
	MaxPrecision = 0.5
)

// MinHoldMax — самая короткая полка поиска: переход 5 s и три окна по 5 s (короче полка стабильной не станет, и
// раннер ведёт её по расписанию, а не по вердикту).
const MinHoldMax = 20 * time.Second

// Pause — пауза без нагрузки перед ступенью после провала: очереди цели рассасываются, в вердикт она не входит.
// Для поиска комнат остаётся фиксированной; у rate-поиска — адаптивная PauseMin…PauseMax.
const Pause = 10 * time.Second

const (
	PauseMin    = 3 * time.Second
	PauseSettle = 2 * time.Second
	PauseMaxCap = 30 * time.Second
)

// PauseMax — верхняя граница адаптивной паузы восстановления: [10 s, 30 s], не больше половины hold.max.
func PauseMax(holdMax time.Duration) time.Duration {
	p := holdMax / 2
	if p < 10*time.Second {
		p = 10 * time.Second
	}
	if p > PauseMaxCap {
		p = PauseMaxCap
	}
	return p
}

// StepMetrics — метрики прошедшей ступени для knee-aware разгона.
type StepMetrics struct {
	SLOPercentile    int     `json:"sloPercentile"`
	SLOLatencyMs     float64 `json:"sloLatencyMs"`
	StageSloQMs      float64 `json:"stageSloQMs"`
	FirstStageSloQMs float64 `json:"firstStageSloQMs"`
	StageErrRate     float64 `json:"stageErrRate"`
	RemainingStages  int     `json:"remainingStages"`
}

// Outcome — исход ступени для поиска (`search.decisions[].outcome` сводки).
type Outcome string

const (
	Pass Outcome = "pass"
	Fail Outcome = "fail"
	// Inconclusive — к hold.max не определено (или pass без стабильности): для деления — провал.
	Inconclusive Outcome = "inconclusive"
	// TooFew — мало данных к hold.max: цель почти не отвечала, поиск кончается.
	TooFew Outcome = "too_few"
	// NotDelivered — генератор не довёз: выше он ничего честно не скажет, поиск кончается.
	NotDelivered Outcome = "not_delivered"
	// TargetStop — цель не отвечала (target_stop): сначала провал ступени, повтор ниже; второй подряд — конец прогона.
	TargetStop Outcome = "target_stop"
	// Stopped — прогон остановлен посреди ступени.
	Stopped Outcome = "stopped"
)

// Почему поиск кончился (`search.end` сводки).
const (
	EndPrecision        = "precision"         // зона lastPass … firstFail не шире precision
	EndInconclusiveZone = "inconclusive_zone" // две «не определено» подряд в одной зоне precision
	EndHoldsTo          = "holds_to"          // держит не меньше to
	EndBelowFrom        = "below_from"        // не держит даже from
	EndNotDelivered     = "not_delivered"
	EndTooFew           = "too_few"
	EndTargetStop       = "target_stop" // цель не отвечала на двух ступенях подряд (или уже на первой)
	EndStopped          = "stopped"     // прогон остановлен раньше
)

// Config — поиск плана: частоты в тысячных it/s, доля частоты нагрузочных workflow, hold.max и наибольшее число ступеней.
type Config struct {
	From, To  int64
	Precision float64
	HoldMax   time.Duration
	Shares    map[string]float64
	Stages    int
	// Rooms — поиск комнат (room-search): уровень — комнат в игре, From/To — комнаты × 1000, Workflow — единственный
	// нагрузочный workflow с комнатой.
	Rooms    bool
	Workflow string
}

// Level — комнат на уровне в тысячных (From, To, LastPass…).
func Level(milli int64) int64 { return milli / 1000 }

// StageID — id ступени i поиска (с нуля).
func StageID(i int) string { return fmt.Sprintf("s%d", i+1) }

// Expand проверяет блок search плана и разворачивает единственную полку каждого нагрузочного workflow в Stages ступеней
// s1…sN длиной hold.max. Частоты в них — заглушка: частоту ступени поиск назначает на лету (Phase).
func Expand(p *plan.Plan) (*Config, error) {
	s := p.Search
	switch {
	case p.AdaptiveHold == nil:
		return nil, fmt.Errorf("plan: search needs adaptiveHold (hold.min)")
	case s.FromMilli <= 0 || s.ToMilli < s.FromMilli:
		return nil, fmt.Errorf("plan: search needs 0 < from <= to, got %d..%d milli", s.FromMilli, s.ToMilli)
	case !(s.Precision >= MinPrecision && s.Precision <= MaxPrecision):
		return nil, fmt.Errorf("plan: search precision must be in [%g, %g], got %g", MinPrecision, MaxPrecision, s.Precision)
	}
	if s.Unit == "rooms" {
		return expandRooms(p)
	} else if s.Unit != "" {
		return nil, fmt.Errorf("plan: search unit %q is not supported", s.Unit)
	}
	c := &Config{From: s.FromMilli, To: s.ToMilli, Precision: s.Precision, Shares: map[string]float64{},
		Stages: int(math.Ceil(math.Log2(float64(s.ToMilli)/float64(s.FromMilli))-1e-9)) + int(math.Ceil(math.Log2(1/s.Precision))) + 2}
	var sum float64
	for i := range p.Workflows {
		w := &p.Workflows[i]
		if w.Role == "background" {
			continue
		}
		if len(w.Phases) != 1 || w.Phases[0].StartRateMilli != w.Phases[0].RateMilli || w.Phases[0].RateMilli <= 0 {
			return nil, fmt.Errorf("plan: search: workflow %s needs exactly one constant phase", w.ID)
		}
		d := time.Duration(w.Phases[0].DurationSeconds) * time.Second
		if c.HoldMax != 0 && d != c.HoldMax {
			return nil, fmt.Errorf("plan: search: workflow %s holds %v, others %v", w.ID, d, c.HoldMax)
		}
		if d < MinHoldMax || d < time.Duration(p.AdaptiveHold.MinSeconds)*time.Second {
			return nil, fmt.Errorf("plan: search: hold.max %v must be at least %v and hold.min", d, MinHoldMax)
		}
		c.HoldMax = d
		c.Shares[w.ID] = float64(w.Phases[0].RateMilli)
		sum += float64(w.Phases[0].RateMilli)
	}
	if sum == 0 {
		return nil, fmt.Errorf("plan: search needs a load workflow")
	}
	for id := range c.Shares {
		c.Shares[id] /= sum
	}
	for i := range p.Workflows {
		w := &p.Workflows[i]
		if _, ok := c.Shares[w.ID]; !ok {
			continue
		}
		// Самая низкая ступень — from: у каждого workflow на ней хотя бы одна итерация за hold.max.
		if c.milli(w.ID, c.From)*int64(c.HoldMax/time.Second) < 1000 {
			return nil, fmt.Errorf("plan: search: workflow %s plans less than one iteration per stage at from", w.ID)
		}
		w.Phases = stagePhases(w.Phases[0], c.Stages)
	}
	return c, nil
}

// stagePhases — полка hold, повторённая n ступенями s1…sN подряд.
func stagePhases(hold plan.Phase, n int) []plan.Phase {
	phases := make([]plan.Phase, n)
	for i := range phases {
		phases[i] = plan.Phase{ID: StageID(i), StartsAfterSeconds: int64(i) * hold.DurationSeconds,
			DurationSeconds: hold.DurationSeconds, StartRateMilli: hold.RateMilli, RateMilli: hold.RateMilli}
	}
	return phases
}

// expandRooms — поиск комнат: один нагрузочный workflow с комнатой, целые 1 ≤ from ≤ to, ступеней не больше
// 1 + ⌈log2(to/from)⌉ + ⌈log2(to)⌉, у каждой полка длиной hold.max (частота в ней не значит ничего).
func expandRooms(p *plan.Plan) (*Config, error) {
	s := p.Search
	if s.FromMilli < 1000 || s.FromMilli%1000 != 0 || s.ToMilli%1000 != 0 || s.ToMilli < s.FromMilli {
		return nil, fmt.Errorf("plan: search of rooms needs integers 1 <= from <= to, got %d..%d milli", s.FromMilli, s.ToMilli)
	}
	from, to := float64(s.FromMilli/1000), float64(s.ToMilli/1000)
	c := &Config{From: s.FromMilli, To: s.ToMilli, Precision: s.Precision, Rooms: true, Shares: map[string]float64{},
		Stages: 1 + int(math.Ceil(math.Log2(to/from)-1e-9)) + int(math.Ceil(math.Log2(to)-1e-9))}
	for i := range p.Workflows {
		w := &p.Workflows[i]
		if w.Role == "background" {
			continue
		}
		if c.Workflow != "" || w.Room == nil || len(w.Phases) != 1 {
			return nil, fmt.Errorf("plan: search of rooms needs exactly one load workflow, with a room and one phase")
		}
		c.Workflow, c.Shares[w.ID] = w.ID, 1
		c.HoldMax = time.Duration(w.Phases[0].DurationSeconds) * time.Second
		if c.HoldMax < time.Duration(p.AdaptiveHold.MinSeconds)*time.Second {
			return nil, fmt.Errorf("plan: search: hold.max %v must be at least hold.min", c.HoldMax)
		}
		w.Phases = stagePhases(w.Phases[0], c.Stages)
	}
	if c.Workflow == "" {
		return nil, fmt.Errorf("plan: search needs a load workflow")
	}
	return c, nil
}

func (c *Config) milli(workflow string, rate int64) int64 {
	return int64(math.Round(float64(rate) * c.Shares[workflow]))
}

// Phase — полка ступени i для workflow при частоте поиска rate (тысячные it/s); начало задаёт runner.
func (c *Config) Phase(i int, workflow string, rate int64) schedule.Phase {
	m := c.milli(workflow, rate)
	return schedule.Phase{ID: StageID(i), DurationSeconds: int64(c.HoldMax / time.Second), StartRateMilli: m, RateMilli: m}
}

// RPS — частота ступени в it/s: сумма частот workflow после округления.
func (c *Config) RPS(rate int64) float64 {
	var m int64
	for id := range c.Shares {
		m += c.milli(id, rate)
	}
	return float64(m) / 1000
}

// Search — решения поиска. Частоты — в тысячных it/s; LastPass и FirstFail — ноль, пока таких ступеней нет.
type Search struct {
	c                   *Config
	n                   int
	prev                Outcome
	prevRate            int64
	LastPass, FirstFail int64
	End                 string // "" — поиск идёт
}

// New — поиск с первой ступенью c.From.
func New(c *Config) *Search { return &Search{c: c} }

func (s *Search) end(why string) (int64, bool) {
	s.End = why
	return 0, false
}

// Next — решение после ступени с частотой rate и исходом o без метрик SLO (классическое удвоение).
func (s *Search) Next(rate int64, o Outcome) (next int64, pause bool) {
	return s.NextWithMetrics(rate, o, StepMetrics{})
}

func rampMultiplier(rate, to int64, precision float64, m StepMetrics) float64 {
	if m.SLOLatencyMs <= 0 || m.StageSloQMs <= 0 {
		return 2.0
	}
	next14 := min(max(rate+1, int64(math.Round(float64(rate)*1.4))), to)
	rampAfter14 := 0
	if next14 < to {
		rampAfter14 = int(math.Ceil(math.Log2(float64(to)/float64(next14)) - 1e-9))
	}
	reserve := int(math.Ceil(math.Log2(1.5/precision)) + 1)
	knee := m.StageSloQMs >= 0.65*m.SLOLatencyMs || (m.StageSloQMs >= 0.30*m.SLOLatencyMs &&
		m.FirstStageSloQMs > 0 && m.StageSloQMs >= 2.0*m.FirstStageSloQMs && m.StageSloQMs-m.FirstStageSloQMs >= 30)
	if knee && m.RemainingStages-1 >= rampAfter14+reserve {
		return 1.4
	}
	if m.StageSloQMs < 0.15*m.SLOLatencyMs && m.StageErrRate == 0 && to >= rate*8 && m.RemainingStages-1 >= reserve {
		return 2.5
	}
	return 2.0
}

// NextWithMetrics — решение после ступени с частотой rate и исходом o: следующая частота, пауза и метрики разгона.
func (s *Search) NextWithMetrics(rate int64, o Outcome, m StepMetrics) (next int64, pause bool) {
	s.n++
	prev, prevRate := s.prev, s.prevRate
	s.prev, s.prevRate = o, rate
	switch o {
	case NotDelivered:
		return s.end(EndNotDelivered)
	case TooFew:
		return s.end(EndTooFew)
	case Stopped:
		return s.end(EndStopped)
	case Pass:
		s.LastPass = max(s.LastPass, rate)
	default: // Fail, Inconclusive, TargetStop: для деления — провал
		// Цель не отвечала и на ступени ниже (или ниже первой ступени некуда): она лежит, а не перегружена.
		if o == TargetStop && (prev == TargetStop || s.LastPass == 0) {
			return s.end(EndTargetStop)
		}
		if s.FirstFail == 0 || rate < s.FirstFail {
			s.FirstFail = rate
		}
		// Две «не определено» подряд в одной зоне precision: дальше дробить бессмысленно, каждая стоит hold.max.
		if o == Inconclusive && prev == Inconclusive && s.zone(max(rate, prevRate)-min(rate, prevRate), min(rate, prevRate)) {
			return s.end(EndInconclusiveZone)
		}
	}
	switch {
	case s.FirstFail == 0 && rate >= s.c.To:
		return s.end(EndHoldsTo)
	case s.FirstFail == 0:
		if !s.c.Rooms && m.SLOLatencyMs > 0 && m.StageSloQMs > 0 {
			mult := rampMultiplier(rate, s.c.To, s.c.Precision, m)
			if mult == 1.4 {
				return min(max(rate+1, int64(math.Round(float64(rate)*1.4))), s.c.To), false
			}
			if mult == 2.5 {
				return min(max(rate+1, int64(math.Round(float64(rate)*2.5))), s.c.To), false
			}
		}
		return min(2*rate, s.c.To), false
	case s.LastPass == 0:
		return s.end(EndBelowFrom)
	}
	mid := (s.LastPass + s.FirstFail) / 2
	if s.c.Rooms {
		mid = mid / 1000 * 1000 // целые комнаты, деление вниз
	}
	if s.zone(s.FirstFail-s.LastPass, s.LastPass) || mid <= s.LastPass || s.n >= s.c.Stages {
		return s.end(EndPrecision)
	}
	return mid, o != Pass
}

// zone — разница d уровней около base не шире точности: у комнат — одна комната (precision не применяется).
func (s *Search) zone(d, base int64) bool {
	if s.c.Rooms {
		return d <= 1000
	}
	return float64(d) <= s.c.Precision*float64(base)
}
