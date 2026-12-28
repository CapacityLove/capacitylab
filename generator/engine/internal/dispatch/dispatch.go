// Package dispatch — цикл открытой модели (openspec/changes/archive/2026-12-13-own-generator, «Расписание»): ждёт время
// каждого тика из schedule.Cursor и запускает итерацию в горутине под ограничением in-flight. Каждый
// тик учтён: planned = sent + unsent_dispatch + unsent_slot. Опоздание отправленного тика делится на
// задержку отправки (слот был свободен, опоздал сам цикл) и ожидание слота (все слоты заняты).
package dispatch

import (
	"context"
	"sync"
	"time"

	"capacitylab.dev/engine/internal/histogram"
	"capacitylab.dev/engine/internal/schedule"
)

// DefaultInFlight — предел итераций в полёте на машину по умолчанию.
const DefaultInFlight = 10_000

// Tick — запуск итерации. Intended — плановое время тика: от него считаются intended-задержки первого
// шага и итерации, так что ожидание слота входит в них.
type Tick struct {
	Stage string
	Index int64
	// Key — явный ключ итерации для детерминированной выборки (closed: пользователь/итерация; комнаты).
	Key      string
	Intended time.Time
	// DispatchDelay — опоздание самого цикла (слот был свободен), SlotWait — ожидание слота: входы таймлайна
	// и самоконтроля (summary.Collector.RecordTick).
	DispatchDelay time.Duration
	SlotWait      time.Duration
}

// Config — один сценарий: его фазы, общий старт прогона, предел in-flight и итерация (интерпретатор).
type Config struct {
	Phases   []schedule.Phase
	Start    time.Time
	InFlight int // 0 — DefaultInFlight
	Iterate  func(ctx context.Context, t Tick)
	// Owns — берёт ли эта часть прогона тик k фазы (сегмент исполнения); nil — все тики. Чужие тики не
	// планируются и не учитываются.
	Owns func(k int64) bool
	// Cuts — досрочное закрытие фаз (ступень нужной длины); nil — фазы идут по расписанию.
	Cuts *Cuts
	// Unsent — тики без отправки (at — их плановое время); nil — не нужен.
	Unsent func(phase string, at time.Time, slot bool, n int64)
	// Next — частота на лету (поиск ёмкости): фаза i и её начало, когда их назначат (StartsAfterSeconds — от него);
	// false — фаз больше нет. Phases тогда задают только число фаз. nil — фазы по расписанию.
	Next func(i int) (schedule.Phase, time.Time, bool)
	// Poisson — пуассоновские интервалы (schedule.Cursor) с засевом Seed; так и у фаз из Next. Опоздание и учёт —
	// от планового времени тика, как у равномерных: промежутки между тиками опозданием не считаются.
	Poisson bool
	Seed    uint64
}

// Cuts закрывает фазы раньше срока (design.md, «Возможности движка: ступень нужной длины»): фаза, закрытая в момент at,
// больше не планирует тиков с этого момента, а следующие фазы всех сценариев сдвигаются раньше на остаток фазы.
type Cuts struct {
	mu sync.Mutex
	m  map[string]*cut
}

type cut struct {
	done chan struct{} // закрыт с момента at: до него фаза идёт как шла
	at   time.Time     // нулевой — фазу не закрывали
}

// NewCuts — пустой набор закрытий.
func NewCuts() *Cuts { return &Cuts{m: map[string]*cut{}} }

func (c *Cuts) get(id string) *cut {
	c.mu.Lock()
	defer c.mu.Unlock()
	x := c.m[id]
	if x == nil {
		x = &cut{done: make(chan struct{})}
		c.m[id] = x
	}
	return x
}

// Close закрывает фазу id в момент at, возможно будущий; повторное закрытие ничего не меняет.
func (c *Cuts) Close(id string, at time.Time) {
	x := c.get(id)
	c.mu.Lock()
	defer c.mu.Unlock()
	if !x.at.IsZero() {
		return
	}
	x.at = at
	if wait := time.Until(at); wait > 0 {
		time.AfterFunc(wait, func() { close(x.done) })
	} else {
		close(x.done)
	}
}

// of — закрытие фазы id: канал закрыт с момента закрытия, и сам момент (нулевой — не назначен); без Cuts — канал,
// который не закроется.
func (c *Cuts) of(id string) (<-chan struct{}, func() time.Time) {
	if c == nil {
		return nil, func() time.Time { return time.Time{} }
	}
	x := c.get(id)
	return x.done, func() time.Time {
		c.mu.Lock()
		defer c.mu.Unlock()
		return x.at
	}
}

// StageStats — учёт ступени (фазы). Гистограммы — в микросекундах, только по отправленным тикам.
// Тик в UnsentSlot verdict засчитывает одним нарушением SLO первого шага, итерации и «всех запросов».
type StageStats struct {
	ID             string
	Planned        int64
	Sent           int64
	UnsentDispatch int64
	UnsentSlot     int64
	DispatchDelay  histogram.Histogram
	SlotWait       histogram.Histogram
	// LimitedByInFlight — хоть один тик ждал слота или не получил его: ступень упёрлась в предел
	// in-flight (медленная цель), а не «генератор не довёз».
	LimitedByInFlight bool
}

// Run проходит фазы по порядку и возвращает учёт по ступеням, дождавшись всех итераций. При отмене ctx
// цикл останавливается: planned ступени включает только тики, учтённые до отмены.
func Run(ctx context.Context, cfg Config) []StageStats {
	limit := cfg.InFlight
	if limit <= 0 {
		limit = DefaultInFlight
	}
	slots := make(chan struct{}, limit)
	var wg sync.WaitGroup
	defer wg.Wait()

	stats := make([]StageStats, len(cfg.Phases))
	// slotFreeAt — когда цикл в последний раз дождался слота: опоздание тика до этого момента — ожидание
	// слота, а не задержка отправки.
	var slotFreeAt time.Time
	unsent := func(id string, at time.Time, slot bool, n int64) {
		if cfg.Unsent != nil && n > 0 {
			cfg.Unsent(id, at, slot, n)
		}
	}
	// shift — насколько раньше расписания идут фазы после досрочно закрытых.
	var shift time.Duration
	for i, p := range cfg.Phases {
		st := &stats[i]
		base := cfg.Start.Add(shift)
		if cfg.Next != nil {
			var ok bool
			if p, base, ok = cfg.Next(i); !ok {
				break
			}
		}
		st.ID = p.ID
		ticks := schedule.NewCursor(p, cfg.Seed, cfg.Poisson)
		phaseEnd := base.Add(time.Duration(p.StartsAfterSeconds+p.DurationSeconds) * time.Second)
		cutC, cutAt := cfg.Cuts.of(p.ID)
		// closed — фаза закрыта досрочно и тик в момент at уже не её: следующие фазы сдвигаются.
		closed := func(at time.Time) bool {
			end := cutAt()
			if end.IsZero() || at.Before(end) {
				return false
			}
			shift += min(0, end.Sub(phaseEnd))
			return true
		}
		// due — тики фазы с номера k, плановое время которых раньше until: при обрыве и досрочном закрытии они
		// запланированы, но слота не получили, так что planned ступени — частота плана на её фактическую длину.
		due := func(k int64, until time.Time) int64 {
			var n int64
			for ; ; k++ {
				off, ok := ticks.At(k)
				if !ok || !base.Add(off).Before(until) {
					return n
				}
				if cfg.Owns == nil || cfg.Owns(k) {
					n++
				}
			}
		}
		noSlot := func(at time.Time, n int64) {
			st.Planned += n
			st.UnsentSlot += n
			st.LimitedByInFlight = true
			unsent(p.ID, at, true, n)
		}
		outOfTicks := false
		for k := int64(0); ; k++ {
			off, ok := ticks.At(k)
			if !ok {
				outOfTicks = true
				break
			}
			if cfg.Owns != nil && !cfg.Owns(k) {
				continue
			}
			at := base.Add(off)
			if !sleepUntil(ctx, at, cutC) {
				// Обрыв, пока цикл отставал из-за занятых слотов: просроченные тики — без слота.
				if now := time.Now(); at.Before(now) && !tryAcquire(slots) {
					noSlot(at, due(k, minTime(now, phaseEnd)))
				} else if at.Before(now) {
					<-slots
				}
				return stats
			}
			if closed(at) {
				break
			}
			now := time.Now()
			if !now.Before(phaseEnd) {
				// Фаза кончилась раньше, чем цикл дошёл до тика.
				st.Planned++
				if tryAcquire(slots) {
					<-slots
					st.UnsentDispatch++
					unsent(p.ID, at, false, 1)
				} else {
					st.UnsentSlot++
					st.LimitedByInFlight = true
					unsent(p.ID, at, true, 1)
				}
				continue
			}
			blockedFrom := at
			if slotFreeAt.After(at) {
				blockedFrom = slotFreeAt
			}
			dispatch := max(now.Sub(blockedFrom), 0)
			wait := blockedFrom.Sub(at)
			if !tryAcquire(slots) {
				st.LimitedByInFlight = true
				got, ok := acquireUntil(ctx, slots, phaseEnd, cutC)
				if !ok {
					if ctx.Err() != nil {
						noSlot(at, max(1, due(k, minTime(time.Now(), phaseEnd))))
						return stats
					}
					// Слот не освободился до конца фазы: этот и все оставшиеся тики фазы — без слота, даже если слот
					// освободится ровно в конце фазы. У фазы, закрытой досрочно, — тики до момента закрытия.
					rest := owned(cfg.Owns, k, ticks.Planned())
					select {
					case <-cutC:
						end := cutAt()
						rest = max(1, due(k, end))
						shift += min(0, end.Sub(phaseEnd))
					default:
					}
					noSlot(at, rest)
					break
				}
				wait += got.Sub(now)
				slotFreeAt = got
			} else if wait > 0 {
				st.LimitedByInFlight = true
			}
			st.Planned++
			st.Sent++
			st.DispatchDelay.Record(histogram.Micros(dispatch))
			st.SlotWait.Record(histogram.Micros(wait))
			wg.Add(1)
			go func(t Tick) {
				defer wg.Done()
				defer func() { <-slots }()
				cfg.Iterate(ctx, t)
			}(Tick{Stage: p.ID, Index: k, Intended: at, DispatchDelay: dispatch, SlotWait: wait})
		}
		// Последний тик редкой фазы мог пройти до её конца: если фазу закроют досрочно, цикл ещё должен
		// дождаться закрытия и сдвинуть следующую фазу, а не стартовать её по старому расписанию.
		if outOfTicks && cutC != nil && (cfg.Next != nil || i+1 < len(cfg.Phases)) {
			if !sleepUntil(ctx, phaseEnd, cutC) {
				return stats
			}
			select {
			case <-cutC:
				shift += min(0, cutAt().Sub(phaseEnd))
			default:
			}
		}
	}
	return stats
}

// owned — сколько тиков из [from, to) берёт эта часть.
func owned(owns func(int64) bool, from, to int64) int64 {
	if owns == nil {
		return to - from
	}
	var n int64
	for k := from; k < to; k++ {
		if owns(k) {
			n++
		}
	}
	return n
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

func tryAcquire(slots chan struct{}) bool {
	select {
	case slots <- struct{}{}:
		return true
	default:
		return false
	}
}

// acquireUntil ждёт слот до deadline (сам deadline — уже поздно) или закрытия фазы и возвращает момент, когда слот получен.
func acquireUntil(ctx context.Context, slots chan struct{}, deadline time.Time, cut <-chan struct{}) (time.Time, bool) {
	timer := time.NewTimer(time.Until(deadline))
	defer timer.Stop()
	select {
	case slots <- struct{}{}:
		// Слот, освобождённый в момент deadline, может прийти раньше сигнала таймера: решает время, а не порядок (#527).
		now := time.Now()
		if !now.Before(deadline) {
			<-slots
			return time.Time{}, false
		}
		return now, true
	case <-timer.C:
		return time.Time{}, false
	case <-cut:
		return time.Time{}, false
	case <-ctx.Done():
		return time.Time{}, false
	}
}

// sleepUntil ждёт момента at; закрытие фазы будит раньше (true: решает вызывающий), отмена ctx — false.
func sleepUntil(ctx context.Context, at time.Time, cut <-chan struct{}) bool {
	if ctx.Err() != nil {
		return false
	}
	d := time.Until(at)
	if d <= 0 {
		return true
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-cut:
		return true
	case <-ctx.Done():
		return false
	}
}
