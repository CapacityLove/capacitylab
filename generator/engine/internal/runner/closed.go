package runner

import (
	"context"
	"fmt"
	"hash/fnv"
	"math/rand/v2"
	"sync"
	"sync/atomic"
	"time"

	"capacitylab.dev/engine/internal/dispatch"
	"capacitylab.dev/engine/internal/histogram"
	"capacitylab.dev/engine/internal/plan"
)

// closedModel — закрытая модель (design.md, «Исполнители»): постоянное население пользователей, каждый
// крутит итерации подряд с паузой: пользователь k (с 1) входит на rampUp·k/users, все выходят в
// rampUp + hold, итерации в полёте дорабатывают drainSeconds.
type closedModel struct {
	users    int
	interval time.Duration // 1 / потолок частоты
	thinkMin time.Duration
	thinkMax time.Duration
	rampUp   time.Duration
	end      time.Duration // rampUp + hold от старта
	drain    time.Duration
}

func newClosed(w *plan.Workflow, users int) *closedModel {
	a := w.Arrivals
	return &closedModel{
		users:    max(users, 1),
		interval: time.Duration(float64(time.Second) * 1000 / float64(max(a.MaxRateMilli, 1))),
		thinkMin: time.Duration(a.ThinkMinMs) * time.Millisecond,
		thinkMax: time.Duration(max(a.ThinkMaxMs, a.ThinkMinMs)) * time.Millisecond,
		rampUp:   time.Duration(a.RampUpSeconds) * time.Second,
		end:      time.Duration(a.RampUpSeconds+a.HoldSeconds) * time.Second,
		drain:    time.Duration(w.DrainSeconds) * time.Second,
	}
}

// sleepUntil ждёт момента t; false — прогон остановлен.
func sleepUntil(ctx context.Context, t time.Time) bool {
	d := time.Until(t)
	if d <= 0 {
		return ctx.Err() == nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-ctx.Done():
		return false
	}
}

// runClosed крутит пользователей сценария до конца удержания или остановки (loadCtx). Итерация n (сквозной
// номер по всем пользователям) стартует не раньше start + n/потолок, а пользователь — не чаще users/потолок:
// отставший прогон не тратит долг быстрее потолка, и итераций не больше потолка × секунды. Учёт по фазам: plan =
// sent (итераций никто не обещал, кроме потолка), задержка отправки — только опоздание таймера.
func (r *runner) runClosed(loadCtx, iterCtx context.Context, sc *scenario) []dispatch.StageStats {
	m := sc.closed
	ictx, cancel := context.WithDeadline(iterCtx, r.start.Add(m.end+m.drain))
	defer cancel()
	stop := r.start.Add(m.end)
	var n atomic.Int64
	sent := make([]atomic.Int64, len(sc.phases))
	var mu sync.Mutex
	delays := make([]dispatch.StageStats, len(sc.phases))
	var wg sync.WaitGroup
	for u := 0; u < m.users; u++ {
		wg.Add(1)
		go func(u int) {
			defer wg.Done()
			if !sleepUntil(loadCtx, r.start.Add(m.rampUp*time.Duration(u+1)/time.Duration(m.users))) {
				return
			}
			seed := r.plan.LoadPlanDigest + ":" + sc.id
			rng := rand.New(rand.NewPCG(uint64(len(seed))<<32|uint64(u), hash64(seed)))
			var last time.Time
			iter := 0
			for loadCtx.Err() == nil && time.Now().Before(stop) {
				k := n.Add(1) - 1
				due := r.start.Add(m.interval * time.Duration(k))
				if !last.IsZero() {
					due = maxTime(due, last.Add(m.interval*time.Duration(m.users)))
				}
				target := maxTime(due, time.Now())
				if !sleepUntil(loadCtx, target) || !time.Now().Before(stop) {
					return
				}
				now := time.Now()
				last = now
				ph := phaseAt(sc, now.Sub(r.start))
				delay := now.Sub(target)
				sent[ph].Add(1)
				mu.Lock()
				delays[ph].DispatchDelay.Record(histogram.Micros(delay))
				mu.Unlock()
				key := fmt.Sprintf("user:%d/iter:%d", u, iter)
				iter++
				r.iterate(ictx, sc, dispatch.Tick{Stage: sc.phases[ph].ID, Index: k, Key: key, Intended: due, DispatchDelay: delay})
				think := m.thinkMin
				if m.thinkMax > m.thinkMin {
					think += time.Duration(rng.Int64N(int64(m.thinkMax - m.thinkMin)))
				}
				if think > 0 && !sleepUntil(loadCtx, time.Now().Add(think)) {
					return
				}
			}
		}(u)
	}
	wg.Wait()
	for i := range delays {
		delays[i].ID = sc.phases[i].ID
		delays[i].Planned = sent[i].Load()
		delays[i].Sent = delays[i].Planned
	}
	return delays
}

// phaseAt — номер фазы сценария, в окне которой начинается итерация; после последней — последняя.
func phaseAt(sc *scenario, elapsed time.Duration) int {
	at := 0
	for i, ph := range sc.phases {
		if time.Duration(ph.StartsAfterSeconds)*time.Second <= elapsed {
			at = i
		}
	}
	return at
}

func maxTime(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

// hash64 — FNV-1a строки: засев пауз пользователей от плана, повторяемый. Не schedule.Seed: тот отделяет части
// нулевым байтом, и паузы того же плана стали бы другими.
func hash64(s string) uint64 {
	h := fnv.New64a()
	_, _ = h.Write([]byte(s))
	return h.Sum64()
}
