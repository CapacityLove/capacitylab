package runner

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/search"
	"capacitylab.dev/engine/internal/stop"
	"capacitylab.dev/engine/internal/summary"
	"capacitylab.dev/engine/internal/verdict"
)

// Поиск ёмкости в прогоне (design.md, «Возможности движка: поиск ёмкости»): каждая ступень — полка нужной длины (hold), её
// закрытие решает следующую частоту (search.Run под hold.mu), диспетчеры берут её на лету (dispatch.Config.Next).
// target_stop без ответа — сначала провал открытой ступени: детектор считает только запросы текущей ступени.

// searchAssign — ступень i назначена (под hold.mu): частота полки и ступени сводки, начало, сброс детектора.
func (r *runner) searchAssign(i int, rps float64, at time.Time) {
	r.hold.stages[i].rate = rps
	start := at.Sub(r.start)
	if start < 0 {
		start = 0
	}
	r.col.SetStage(i, start, rps)
	r.det.Reset(at)
	if r.iterCtx != nil {
		r.stageMu.Lock()
		r.stageCtx[i], r.stageCancel[i] = context.WithCancel(r.iterCtx)
		r.stageMu.Unlock()
	}
}

// stageContext — контекст итераций ступени поиска; вне поиска — fallback.
func (r *runner) stageContext(stage int, fallback context.Context) context.Context {
	r.stageMu.Lock()
	defer r.stageMu.Unlock()
	if stage < 0 || stage >= len(r.stageCtx) || r.stageCtx[stage] == nil {
		return fallback
	}
	return r.stageCtx[stage]
}

// cancelStage обрывает ступень i: её итерации не начинают новых шагов, потоки и сессии закрываются. Обычный
// HTTP-запрос в полёте идёт на контексте прогона (Send) и доходит до конца.
func (r *runner) cancelStage(i int) {
	r.stageMu.Lock()
	defer r.stageMu.Unlock()
	if i >= 0 && i < len(r.stageCancel) && r.stageCancel[i] != nil {
		r.stageCancel[i]()
	}
}

// searchEnded — полка i закрылась (hold.ended, под hold.mu) с исходом end и вердиктом v.
func (r *runner) searchEnded(i int, end string, v verdict.Outcome, at time.Time) {
	o := search.Fail
	switch {
	case end == holdPass || end == holdMax && v == verdict.Pass:
		o = search.Pass // pass и стабильна (hold.min = hold.max: решается только на hold.max)
	case end == holdNotDelivered || v == verdict.NotDelivered:
		o = search.NotDelivered
	case end == holdUnstable || v == verdict.Inconclusive:
		o = search.Inconclusive // к hold.max не определено: для деления — провал
	case end == holdMax && (v == verdict.TooFew || v == verdict.Unmeasured):
		o = search.TooFew
	}
	r.searchDecideMetrics(i, o, at, r.searchMetrics(i))
}

// searchMetrics — метрики закрытой ступени для knee-aware разгона.
func (r *runner) searchMetrics(i int) search.StepMetrics {
	h := r.hold
	m := search.StepMetrics{SLOPercentile: h.sloPercentile, SLOLatencyMs: h.sloLatencyMs, RemainingStages: r.search.Stages() - i - 1}
	if s := h.stages[i]; s != nil {
		if s.total.Requests > 0 {
			m.StageErrRate = float64(s.total.Failed) / float64(s.total.Requests)
		}
		if h.sloPercentile > 0 && h.sloLatencyMs > 0 && s.total.Samples[summary.MetricLatency].Hist.Count > 0 {
			m.StageSloQMs = s.total.Samples[summary.MetricLatency].Hist.Quantile(float64(h.sloPercentile)/100) / 1000
		}
	}
	if i == 0 {
		r.searchFirstSloQMs = m.StageSloQMs
		m.FirstStageSloQMs = m.StageSloQMs
	} else {
		m.FirstStageSloQMs = r.searchFirstSloQMs
	}
	return m
}

func (r *runner) searchDecideMetrics(i int, o search.Outcome, at time.Time, m search.StepMetrics) {
	d := r.search.DecideWithMetrics(i, o, at, m)
	if r.role == holdLeads {
		// Ступень кончится у всех частей разом: до этого момента её потоки ещё в счёте.
		r.hold.order.CancelStreams = o != search.Pass
		r.hold.order.Last = r.search.End() != ""
	} else {
		if o != search.Pass {
			r.cancelStage(i)
		}
		if r.search.End() != "" {
			// Открытый поток выдержавшей ступени держал бы машину до своего срока.
			r.endSearch()
		}
	}
	if r.search.Pausing() {
		return
	}
	r.hold.decided(d)
	if end := r.search.End(); end != "" {
		r.o.Logf(fmt.Sprintf("engine: search stage %s at %g/s: %s, search ends: %s", d.Stage, d.RPS, o, end))
		if end == search.EndTargetStop {
			r.halt(targetStop + string(stop.NoResponse))
		}
		return
	}
	r.o.Logf(fmt.Sprintf("engine: search stage %s at %g/s: %s, next %g/s", d.Stage, d.RPS, o, *d.NextRPS))
}

// judge — решения секунды, кончившейся в now, по замерам всего прогона all; order — что из них исполнить всем частям
// (у ведущей).
func (r *runner) judge(now time.Time, all *evidence) (order job.StageOrder) {
	r.hold.mu.Lock()
	defer r.hold.mu.Unlock()
	r.hold.judge(now, all)
	if r.search != nil {
		if all.Silent != "" && all.Silent == search.StageID(r.search.Cur()) {
			r.targetSilent(now)
		}
		r.searchTick(now, all.Busy, r.haltedReason() != "")
	}
	order, r.hold.order = r.hold.order, job.StageOrder{}
	return order
}

// orderStage — решение ведущей части о следующей ступени (под hold.mu).
func (r *runner) orderStage(i int, rate int64) {
	r.hold.order.Next = &job.StageStart{Index: i, RateMilli: rate}
}

// searchTick — раз в секунду проверяет паузу восстановления rate-поиска; busy — запросов в полёте. Под hold.mu.
func (r *runner) searchTick(now time.Time, busy int64, stopped bool) {
	if !r.search.Pausing() {
		return
	}
	var d *summary.SearchDecision
	if stopped {
		d = r.search.StopPause(now)
	} else {
		d = r.search.TickPause(now, busy)
	}
	if d == nil {
		return
	}
	r.hold.decided(*d)
	if r.search.End() != "" {
		r.o.Logf(fmt.Sprintf("engine: search stage %s: pause %.0f s, search ends: %s", d.Stage, d.PauseS, r.search.End()))
		return
	}
	if d.NextRPS != nil {
		r.o.Logf(fmt.Sprintf("engine: search stage %s: pause %.0f s%s, next %g/s", d.Stage, d.PauseS, map[bool]string{true: " (recovery timeout)", false: ""}[d.RecoveryTimeout], *d.NextRPS))
	}
}

// searchStopPause — немедленно завершает поиск, если прогон остановлен во время паузы.
func (r *runner) searchStopPause(now time.Time) {
	if r.search == nil {
		return
	}
	r.hold.mu.Lock()
	defer r.hold.mu.Unlock()
	if !r.search.Pausing() {
		return
	}
	if d := r.search.StopPause(now); d != nil {
		r.hold.decided(*d)
		r.o.Logf(fmt.Sprintf("engine: search stage %s: pause %.0f s, search ends: %s", d.Stage, d.PauseS, r.search.End()))
	}
}

// searchTargetStop — детектор сработал без ответа цели: провал открытой ступени, а не конец прогона. Часть только
// сообщает об этом в замерах секунды: судит ведущая.
func (r *runner) searchTargetStop() {
	if r.role != holdAlone {
		return
	}
	r.hold.mu.Lock()
	defer r.hold.mu.Unlock()
	now := time.Now()
	if st := r.hold.stages[r.search.Cur()]; st.end == "" && !st.start.IsZero() {
		r.hold.absorb(st, r.hold.drain(st, now), 0)
	}
	r.targetSilent(now)
}

// targetSilent — провал открытой ступени: цель перестала отвечать. Под hold.mu.
func (r *runner) targetSilent(now time.Time) {
	h := r.hold
	i := r.search.Cur()
	st := h.stages[i]
	if st.end != "" || st.start.IsZero() || r.search.End() != "" {
		return // ступень уже закрыта: серия из её хвоста, детектор сбросит следующая ступень
	}
	st.end = holdFail
	h.closeLive(st, now, "")
	if r.role == holdLeads {
		h.order.Cut, h.order.End = st.id, st.end
	} else {
		r.col.CutStage(i, now.Sub(r.start))
		h.cuts.Close(st.id, now)
	}
	r.searchDecideMetrics(i, search.TargetStop, now, r.searchMetrics(i))
}

// searchApply пишет поиск в сводку.
func (r *runner) searchApply(s *summary.Summary) {
	if r.search == nil {
		return
	}
	r.hold.mu.Lock()
	defer r.hold.mu.Unlock()
	used := 0
	for i, st := range r.hold.stages {
		if st != nil && !st.start.IsZero() {
			used = i + 1
		}
	}
	if r.role == holdFollow {
		// Решения поиска несёт сводка ведущей части; остальные только отбрасывают неначатые ступени.
		s.Stages = s.Stages[:min(used, len(s.Stages))]
		return
	}
	r.search.Apply(s, used)
}

// runCoordCommands исполняет команды координатора, пока не кончатся итерации.
func (r *runner) runCoordCommands(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case cmd, ok := <-r.coordCh:
			if !ok {
				return
			}
			switch cmd.Type {
			case "stage":
				if r.search != nil {
					r.hold.mu.Lock()
					r.search.Stage(cmd.Index, cmd.TotalRateMilli, cmd.EffectiveAt)
					r.hold.mu.Unlock()
					r.o.Logf(fmt.Sprintf("engine: coordinator stage %s at %.3f/s from %s", search.StageID(cmd.Index), float64(cmd.TotalRateMilli)/1000, cmd.EffectiveAt.Format(time.RFC3339)))
				}
			case "evidence":
				if r.hold != nil && r.role == holdLeads {
					r.judgeParts(cmd)
				}
			case "cut_stage":
				r.cutBy(cmd)
			}
		}
	}
}

// cutBy закрывает ступень в момент команды: до него она идёт как шла. Последняя кончает нагрузку, как у одиночного
// прогона: открытые потоки поиска закрываются, а начатые итерации доделывают остальное.
func (r *runner) cutBy(cmd job.CoordCommand) {
	i, ok := r.stageIndex[cmd.StageID]
	if r.hold == nil || !ok {
		return
	}
	if end, ok := r.hold.phaseEnd(cmd.StageID); ok && cmd.Last && r.search == nil && !end.After(cmd.EffectiveAt) {
		// Полка кончится по расписанию не позже границы: нагрузка кончается вместе с ней, до первого тика следующей.
		cmd.EffectiveAt = end.Add(-time.Millisecond)
	}
	at := func(do func()) { time.AfterFunc(time.Until(cmd.EffectiveAt), do) }
	if cmd.CancelStreams {
		at(func() { r.cancelStage(i) })
	}
	switch {
	case !cmd.Last:
	case r.search != nil:
		r.search.Finish()
		at(r.endSearch)
	default:
		at(func() {
			r.hold.mu.Lock()
			r.hold.stopFailed()
			r.hold.mu.Unlock()
			r.stopLoad()
		})
	}
	r.hold.cutBy(cmd.StageID, cmd.EffectiveAt, cmd.End, cmd.Last && r.search == nil)
}

// judgeParts судит секунду cmd.K по замерам всех частей и отдаёт решение координатору.
func (r *runner) judgeParts(cmd job.CoordCommand) {
	all := &evidence{}
	for _, raw := range cmd.Evidence {
		var part evidence
		if err := json.Unmarshal(raw, &part); err != nil {
			r.o.Logf(fmt.Sprintf("engine: evidence of second %d: %v", cmd.K, err))
			continue
		}
		all.add(&part)
	}
	if order := r.judge(r.start.Add(time.Duration(cmd.K+1)*time.Second), all); order != (job.StageOrder{}) {
		r.ctl.Order(order)
	}
}
