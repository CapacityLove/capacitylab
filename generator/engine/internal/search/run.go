package search

import (
	"context"
	"math"
	"sync"
	"time"

	"capacitylab.dev/engine/internal/schedule"
	"capacitylab.dev/engine/internal/summary"
)

// Run — поиск в прогоне: частота и начало назначенных ступеней и решения для сводки. Методы, кроме Phases, зовёт
// раннер под своим замком (замок полок); диспетчер читает частоту и начало ступени i после закрытия ready[i].
type pauseState struct {
	i             int
	next          int64
	decision      summary.SearchDecision
	decisionIndex int
	startedAt     time.Time
	elapsed       int
	zeroStreak    int
	pauseMax      time.Duration
}

type Run struct {
	c         *Config
	alg       *Search
	ready     []chan struct{} // ступень i назначена
	rate      []int64         // тысячные it/s
	base      []time.Time
	done      chan struct{} // поиск кончился: ступеней больше не будет
	pause     *pauseState
	cur       int
	start     time.Time
	decisions []summary.SearchDecision
	// assign — побочные действия назначения ступени i с частотой rps и началом at (полка, ступень сводки, детектор).
	assign func(i int, rps float64, at time.Time)
	// begin начинает следующую ступень: своя машина — сразу (Stage), ведущая часть — командой координатора всем частям.
	begin    func(i int, rate int64, at time.Time)
	doneOnce sync.Once
}

// NewRun — поиск по c; assign раннер получает при каждом назначении ступени. order — кому отдать решение о следующей
// ступени: её начнёт вызов Stage с общим для всех частей моментом; nil — поиск начинает её сам.
func NewRun(c *Config, assign func(i int, rps float64, at time.Time), order func(i int, rate int64)) *Run {
	r := &Run{c: c, alg: New(c), ready: make([]chan struct{}, c.Stages), rate: make([]int64, c.Stages),
		base: make([]time.Time, c.Stages), done: make(chan struct{}), assign: assign}
	r.begin = r.Stage
	if order != nil {
		r.begin = func(i int, rate int64, _ time.Time) { order(i, rate) }
	}
	for i := range r.ready {
		r.ready[i] = make(chan struct{})
	}
	return r
}

// Stage назначает ступень i с частотой rate (тысячные it/s) и началом at; повтор ничего не меняет.
func (r *Run) Stage(i int, rate int64, at time.Time) {
	if i < 0 || i >= len(r.ready) || !r.base[i].IsZero() {
		return
	}
	r.cur, r.rate[i], r.base[i] = i, rate, at
	r.assign(i, r.c.RPS(rate), at)
	close(r.ready[i])
}

// StageAt — id ступени, назначенной не позже at (в паузе — предыдущая закрытая, не следующая).
func (r *Run) StageAt(at time.Time) string {
	id := StageID(r.cur)
	for i, base := range r.base {
		if !base.IsZero() && !at.Before(base) {
			id = StageID(i)
		}
	}
	return id
}

// Begin — первая ступень (from) в момент старта нагрузки: у всех частей он один.
func (r *Run) Begin(start time.Time) {
	r.start = start
	r.Stage(0, r.c.From, start)
}

// Finish — ступеней больше не будет: ждущие Phases выходят.
func (r *Run) Finish() {
	r.doneOnce.Do(func() { close(r.done) })
}

// Pausing — идёт ли пауза восстановления перед следующей ступенью.
func (r *Run) Pausing() bool { return r.pause != nil }

// Cur — текущая (последняя назначенная) ступень.
func (r *Run) Cur() int { return r.cur }

// Stages — наибольшее число ступеней поиска (Config.Stages).
func (r *Run) Stages() int { return r.c.Stages }

// End — почему поиск кончился; "" — идёт.
func (r *Run) End() string {
	return r.alg.End
}

// Phases — фазы сценария wf на лету для dispatch.Config.Next: ждёт назначения ступени, конца поиска или ctx.
func (r *Run) Phases(ctx context.Context, wf string) func(int) (schedule.Phase, time.Time, bool) {
	return func(i int) (schedule.Phase, time.Time, bool) {
		if i < len(r.ready) {
			select {
			case <-r.ready[i]:
				return r.c.Phase(i, wf, r.rate[i]), r.base[i], true
			case <-r.done:
			case <-ctx.Done():
			}
		}
		return schedule.Phase{}, time.Time{}, false
	}
}

func (r *Run) decision(i int, o Outcome) summary.SearchDecision {
	return summary.SearchDecision{Stage: StageID(i), StartS: math.Round(r.base[i].Sub(r.start).Seconds()*1000) / 1000,
		RPS: r.c.RPS(r.rate[i]), Outcome: string(o)}
}

// Decide записывает решение по ступени i (классические множители, без метрик SLO).
func (r *Run) Decide(i int, o Outcome, at time.Time) summary.SearchDecision {
	return r.DecideWithMetrics(i, o, at, StepMetrics{})
}

// DecideWithMetrics записывает решение по ступени i, закрытой в момент at с исходом o, и назначает следующую.
// У rate-поиска после провала сначала идёт асинхронная пауза восстановления (TickPause). Конец поиска — End() не пуст.
func (r *Run) DecideWithMetrics(i int, o Outcome, at time.Time, m StepMetrics) summary.SearchDecision {
	d := r.decision(i, o)
	next, pause := r.alg.NextWithMetrics(r.rate[i], o, m)
	if next == 0 || i+1 >= len(r.ready) {
		if r.alg.End == "" {
			r.alg.End = EndPrecision // ступеней с запасом (Config.Stages): сюда поиск не доходит
		}
		r.decisions = append(r.decisions, d)
		r.Finish()
		return d
	}
	rps := r.c.RPS(next)
	d.NextRPS = &rps
	if pause && !r.c.Rooms {
		idx := len(r.decisions)
		r.decisions = append(r.decisions, d)
		r.pause = &pauseState{i: i, next: next, decision: d, decisionIndex: idx, startedAt: at,
			pauseMax: PauseMax(r.c.HoldMax)}
		return d
	}
	if pause {
		at, d.PauseS = at.Add(Pause), Pause.Seconds()
	}
	r.decisions = append(r.decisions, d)
	r.begin(i+1, next, at)
	return d
}

// TickPause проверяет паузу восстановления раз в секунду (под замком полок): завершает её по двум секундам
// тишины после PauseMin или принудительно на PauseMax. Возвращает финальное решение, когда пауза закончилась.
func (r *Run) TickPause(now time.Time, reqInFlight int64) *summary.SearchDecision {
	p := r.pause
	if p == nil {
		return nil
	}
	since := now.Sub(p.startedAt)
	if since < time.Second {
		return nil
	}
	elapsed := int(since / time.Second)
	if elapsed <= p.elapsed {
		return nil
	}
	p.elapsed = elapsed
	if reqInFlight == 0 {
		p.zeroStreak++
	} else {
		p.zeroStreak = 0
	}
	minS := int(PauseMin / time.Second)
	settle := int(PauseSettle / time.Second)
	maxS := int(p.pauseMax / time.Second)
	if elapsed >= minS && p.zeroStreak >= settle {
		d := p.decision
		d.PauseS = float64(elapsed)
		r.decisions[p.decisionIndex] = d
		r.pause = nil
		r.begin(p.i+1, p.next, now)
		return &d
	}
	if elapsed >= maxS {
		d := p.decision
		d.PauseS = float64(maxS)
		if p.zeroStreak < settle {
			d.RecoveryTimeout = true
		}
		r.decisions[p.decisionIndex] = d
		r.pause = nil
		r.begin(p.i+1, p.next, now)
		return &d
	}
	return nil
}

// StopPause немедленно завершает поиск при отмене во время паузы: фиксирует фактический pause_s, ставит EndStopped
// и закрывает r.done (r.ready[i+1] не закрывается — следующей ступени не будет).
func (r *Run) StopPause(now time.Time) *summary.SearchDecision {
	p := r.pause
	if p == nil {
		return nil
	}
	r.pause = nil
	d := p.decision
	d.PauseS = math.Round(now.Sub(p.startedAt).Seconds()*1000) / 1000
	r.decisions[p.decisionIndex] = d
	r.alg.End = EndStopped
	r.Finish()
	return &d
}

// Apply пишет поиск в сводку: ступени после used-й (не начатые) отбрасываются, открытая ступень и поиск без конца —
// «stopped».
func (r *Run) Apply(out *summary.Summary, used int) {
	if r.pause != nil {
		r.StopPause(time.Now())
	}
	out.Stages = out.Stages[:min(used, len(out.Stages))]
	if r.alg.End == "" {
		if r.cur < used {
			r.decisions = append(r.decisions, r.decision(r.cur, Stopped))
		}
		r.alg.End = EndStopped
	}
	res := &summary.Search{From: float64(r.c.From) / 1000, To: float64(r.c.To) / 1000, Precision: r.c.Precision,
		End: r.alg.End, Decisions: r.decisions}
	if r.alg.LastPass > 0 {
		v := r.c.RPS(r.alg.LastPass)
		res.LastPass = &v
	}
	if r.alg.FirstFail > 0 {
		v := r.c.RPS(r.alg.FirstFail)
		res.FirstFail = &v
	}
	out.Search = res
}
