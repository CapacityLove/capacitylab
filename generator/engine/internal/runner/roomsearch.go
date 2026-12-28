package runner

import (
	"context"
	"fmt"
	"math"
	"sync"
	"time"

	"capacitylab.dev/engine/internal/dispatch"
	"capacitylab.dev/engine/internal/histogram"
	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/search"
	"capacitylab.dev/engine/internal/summary"
	"capacitylab.dev/engine/internal/verdict"
)

// Поиск комнат (openspec/changes/room-search): уровень — комнат в игре одновременно. Слот держит одну комнату:
// успешно закончившаяся сменяется сразу, павшая — после паузы слота 1, 2, 4… до 30 s. Ступень рассажена, когда L её
// комнат прошли прогрев (первый барьер или первая открытая сессия + 5 s); от рассадки идут hold.min, hold.max и окна
// устойчивости. Ход судит ступень, на которой его отправили, и только пока она открыта: выборка закрытой заморожена.

const (
	roomWarm       = 5 * time.Second
	roomSeatLimit  = 3 * time.Minute
	roomStagger    = time.Second
	roomBackoff    = time.Second
	roomBackoffMax = 30 * time.Second
	roomSeatFails  = 3
	roomWindow     = 30 * time.Second
	roomWindowN    = 50
	roomBand       = 0.10
)

type roomSearch struct {
	r       *runner
	c       *search.Config
	alg     *search.Search
	conds   []summary.StopCondition
	reply   *summary.Bound // цель reply_pXX для устойчивости; nil — устойчивость не проверяется
	holdMin time.Duration
	barrier bool // у workflow есть барьеры: прогрев — от первого барьера

	mu        sync.Mutex
	ctx       context.Context // нагрузка: слоты от него
	sc        *scenario
	st        *roomStage
	slots     []*roomSlot
	wg        sync.WaitGroup
	decisions []summary.SearchDecision
	start     time.Time
	ended     bool
	done      chan struct{}
	seatFails int                // подряд по всем слотам ступени: комнат, павших до конца прогрева
	names     *summary.UnitNames // как сценарий называет комнату; nil — room/rooms
	live      []job.LiveStage    // закрытые ступени для снимка Worker (status --wait)
	every     time.Duration      // темп старта комнат (план roomStartEveryMs); меньше секунды — раз в секунду
}

type roomStage struct {
	i                 int
	level             int64
	start, seated     time.Time // start позже решения на паузу; seated ноль — не рассажена
	lastStart         time.Time // старт последней комнаты, добавленной ступенью: от него лимит рассадки
	reply, win        histogram.Histogram
	unanswered        int64
	requests, failed  int64
	played, roomsFail int64
	winFrom           time.Time
	windows           []float64
}

type roomSlot struct {
	cancel context.CancelCauseFunc
	fails  int
	room   *liveRoom
}

// liveRoom — комната слота: прогрев и живой учёт её мест.
type liveRoom struct {
	rs     *roomSearch
	slot   *roomSlot
	warmAt time.Time // ноль — прогрев не кончился
	timer  *time.Timer
	ended  bool
}

func newRoomSearch(r *runner, c *search.Config, conds []summary.StopCondition, holdMin time.Duration) (*roomSearch, error) {
	rs := &roomSearch{r: r, c: c, alg: search.New(c), holdMin: holdMin, done: make(chan struct{}),
		every: time.Duration(r.plan.Search.RoomStartEveryMs) * time.Millisecond}
	if u := r.plan.Search.Units; u != nil && u.One != "" && u.Many != "" {
		rs.names = &summary.UnitNames{One: u.One, Many: u.Many}
	}
	for i := range conds {
		cd := conds[i]
		if b, ok := cd.Bound(summary.MetricLatency); ok && cd.Workflows == nil {
			return nil, fmt.Errorf("engine_feature: a search of rooms judges reply_pXX and errors, not p%d (seating latency is not judged)", b.Percentile)
		}
		if verdict.RoomJudged(cd) {
			rs.conds = append(rs.conds, cd)
			if b, ok := cd.Bound(summary.MetricReply); ok && rs.reply == nil {
				rs.reply = &b
			}
		}
	}
	if len(rs.conds) == 0 {
		return nil, fmt.Errorf("engine_feature: a search of rooms needs a reply_pXX or errors objective")
	}
	return rs, nil
}

// run ведёт поиск в нагрузке ctx: первая ступень from, решение раз в секунду; возвращается, когда поиск кончился и
// все комнаты отменены (или прогон остановлен).
func (rs *roomSearch) run(ctx context.Context, sc *scenario) []dispatch.StageStats {
	rs.mu.Lock()
	rs.ctx, rs.sc, rs.start = ctx, sc, rs.r.start
	rs.barrier = len(sc.barriers) > 0
	rs.st = &roomStage{level: search.Level(rs.c.From), start: rs.start}
	rs.r.col.SetStage(0, 0, float64(rs.st.level))
	rs.grow(int(rs.st.level))
	rs.mu.Unlock()
	tk := time.NewTicker(time.Second)
	defer tk.Stop()
loop:
	for {
		select {
		case <-ctx.Done():
			break loop
		case <-rs.done:
			break loop
		case now := <-tk.C:
			rs.second(now)
		}
	}
	rs.mu.Lock()
	rs.cancelSlots(0)
	rs.mu.Unlock()
	rs.wg.Wait()
	return nil
}

// grow добавляет n слотов с темпом сценария (под mu); лимит рассадки ступени идёт от старта последнего.
func (rs *roomSearch) grow(n int) {
	every := max(rs.every, roomStagger)
	if n > 0 {
		from := time.Now()
		if rs.st.start.After(from) {
			from = rs.st.start
		}
		rs.st.lastStart = from.Add(time.Duration(n-1) * every)
	}
	for k := range n {
		ctx, cancel := context.WithCancelCause(rs.ctx)
		slot := &roomSlot{cancel: cancel}
		rs.slots = append(rs.slots, slot)
		rs.wg.Add(1)
		go rs.slotLoop(ctx, slot, time.Duration(k)*every)
	}
}

// cancelSlots отменяет самые новые слоты сверх keep (под mu): их комнаты кончаются cancelled.
func (rs *roomSearch) cancelSlots(keep int) {
	for _, s := range rs.slots[min(keep, len(rs.slots)):] {
		s.cancel(errRoomCancelled)
	}
	rs.slots = rs.slots[:min(keep, len(rs.slots))]
}

func (rs *roomSearch) slotLoop(ctx context.Context, slot *roomSlot, delay time.Duration) {
	defer rs.wg.Done()
	if !sleepUntil(ctx, time.Now().Add(delay)) {
		return
	}
	for ctx.Err() == nil {
		lr, stage := rs.begin(slot)
		r := rs.r
		n := r.inFlight.Add(1)
		num := r.iterations.Add(1) - 1
		r.col.RecordTick(time.Since(r.start), 0, 0, n)
		failed := r.playRoom(ctx, rs.sc, dispatch.Tick{Stage: search.StageID(stage), Key: fmt.Sprintf("room:%d", num), Intended: time.Now()}, stage, num, lr)
		r.inFlight.Add(-1)
		if !rs.end(lr, failed && ctx.Err() == nil) {
			return
		}
		if failed {
			rs.mu.Lock()
			d := slotBackoff(slot.fails)
			slot.fails++
			rs.mu.Unlock()
			if !sleepUntil(ctx, time.Now().Add(d)) {
				return
			}
		}
	}
}

// slotBackoff — пауза слота перед следующей комнатой после fails подряд павших (с нуля): 1, 2, 4… s, не больше 30 s.
func slotBackoff(fails int) time.Duration {
	return min(roomBackoff<<min(fails, 5), roomBackoffMax)
}

// begin — новая комната слота: сыграна текущей ступенью.
func (rs *roomSearch) begin(slot *roomSlot) (*liveRoom, int) {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	lr := &liveRoom{rs: rs, slot: slot}
	slot.room = lr
	rs.st.played++
	return lr, rs.st.i
}

// end — комната кончилась; failed — её провалил участник. false — поиск кончился.
func (rs *roomSearch) end(lr *liveRoom, failed bool) bool {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	lr.ended = true
	if lr.timer != nil {
		lr.timer.Stop()
	}
	if rs.ended {
		return false
	}
	if failed {
		st, now := rs.st, time.Now()
		// После рассадки правило комнат считает любую павшую комнату, и до её прогрева тоже.
		if !st.seated.IsZero() {
			st.roomsFail++
		}
		// Три подряд до прогрева — только с начала ступени: провалы в паузе после прошлой не в счёт.
		if lr.warmAt.IsZero() && !now.Before(st.start) {
			rs.seatFails++
			if rs.seatFails >= roomSeatFails {
				rs.decide(search.Fail, now)
			}
		}
	}
	return !rs.ended
}

// warm — комната прошла прогрев: слот и счёт провалов рассадки сбрасываются.
func (lr *liveRoom) warm() {
	rs := lr.rs
	rs.mu.Lock()
	defer rs.mu.Unlock()
	if lr.ended || !lr.warmAt.IsZero() {
		return
	}
	lr.warmAt = time.Now()
	lr.slot.fails, rs.seatFails = 0, 0
}

func (lr *liveRoom) startWarm() {
	rs := lr.rs
	rs.mu.Lock()
	defer rs.mu.Unlock()
	if lr.timer == nil && !lr.ended {
		lr.timer = time.AfterFunc(roomWarm, lr.warm)
	}
}

func (lr *liveRoom) opened() {
	if !lr.rs.barrier {
		lr.startWarm()
	}
}

// judged — ход, отправленный в момент sent, судит открытая ступень: рассажена до него и комната прогрелась (под mu).
func (lr *liveRoom) judged(sent time.Time) *roomStage {
	st := lr.rs.st
	if lr.rs.ended || st.seated.IsZero() || sent.Before(st.seated) || lr.warmAt.IsZero() || sent.Before(lr.warmAt) {
		return nil
	}
	return st
}

func (lr *liveRoom) reply(sent time.Time, d time.Duration) {
	lr.rs.mu.Lock()
	defer lr.rs.mu.Unlock()
	if st := lr.judged(sent); st != nil {
		st.reply.Record(histogram.Micros(d))
		st.win.Record(histogram.Micros(d))
	}
}

func (lr *liveRoom) unanswered(sent time.Time) {
	lr.rs.mu.Lock()
	defer lr.rs.mu.Unlock()
	if st := lr.judged(sent); st != nil {
		st.unanswered++
	}
}

// record — ответ HTTP или сессия места: выборка errors открытой ступени с её начала.
func (lr *liveRoom) record(failed bool) {
	rs := lr.rs
	rs.mu.Lock()
	defer rs.mu.Unlock()
	if rs.ended || time.Now().Before(rs.st.start) {
		return
	}
	rs.st.requests++
	if failed {
		rs.st.failed++
	}
}

// seconds3 — секунды с тремя знаками.
func seconds3(d time.Duration) float64 { return math.Round(d.Seconds()*1000) / 1000 }

func (st *roomStage) judged(start time.Time) *summary.RoomStage {
	out := &summary.RoomStage{ReplyHist: summary.Encode(&st.reply, verdict.RoomHistScale), Unanswered: st.unanswered,
		Requests: st.requests, Failed: st.failed, RoomsPlayed: st.played, RoomsFailed: st.roomsFail}
	if !st.seated.IsZero() {
		v := seconds3(st.seated.Sub(st.start))
		out.SeatedS = &v
	}
	return out
}

// second — раз в секунду: рассадка, окна устойчивости и вердикт открытой ступени.
func (rs *roomSearch) second(now time.Time) {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	st := rs.st
	if rs.ended || now.Before(st.start) {
		return // пауза после провала: без вердикта
	}
	if st.seated.IsZero() {
		warm := 0
		for _, s := range rs.slots {
			if s.room != nil && !s.room.warmAt.IsZero() && !s.room.ended {
				warm++
			}
		}
		switch {
		case int64(warm) >= st.level:
			st.seated, st.winFrom = now, now
		case now.Sub(st.start) >= roomSeatLimit && now.Sub(st.lastStart) >= roomSeatLimit:
			rs.decide(search.Fail, now)
		}
		return
	}
	if now.Sub(st.winFrom) >= roomWindow && st.win.Count >= roomWindowN {
		st.windows = append(st.windows, st.win.Quantile(float64(rs.replyPercentile())/100)/1000)
		st.win, st.winFrom = histogram.Histogram{}, now
	}
	v := verdict.RoomStage(*st.judged(rs.start), rs.conds)
	held := now.Sub(st.seated)
	switch {
	case v.Outcome == verdict.Fail:
		rs.decide(search.Fail, now)
	case held >= rs.holdMin && v.Outcome == verdict.Pass && rs.stable(st):
		rs.decide(search.Pass, now)
	case held >= rs.c.HoldMax:
		o := search.Inconclusive // pass без устойчивости или не определено
		if v.Outcome == verdict.TooFew {
			o = search.TooFew
		}
		rs.decide(o, now)
	}
}

func (rs *roomSearch) replyPercentile() int {
	if rs.reply == nil {
		return 95
	}
	return rs.reply.Percentile
}

// stable — три последних окна (≥ 30 s и ≥ 50 ответов) согласны ±10 % от среднего или все ниже половины цели;
// без цели reply_pXX — устойчива.
func (rs *roomSearch) stable(st *roomStage) bool {
	if rs.reply == nil {
		return true
	}
	return RoomWindowsStable(st.windows, rs.reply.MaxMs)
}

// RoomWindowsStable — правило устойчивости поиска комнат по перцентилям окон (ms) и цели (ms).
func RoomWindowsStable(windows []float64, objectiveMs float64) bool {
	if len(windows) < 3 {
		return false
	}
	last := windows[len(windows)-3:]
	var sum float64
	under := true
	for _, w := range last {
		sum += w
		under = under && w < objectiveMs/2
	}
	if under {
		return true
	}
	mean := sum / 3
	for _, w := range last {
		if math.Abs(w-mean) > roomBand*mean {
			return false
		}
	}
	return true
}

// decide закрывает открытую ступень с исходом o в момент at и назначает следующую (под mu).
func (rs *roomSearch) decide(o search.Outcome, at time.Time) {
	st := rs.st
	r := rs.r
	d := summary.SearchDecision{Stage: search.StageID(st.i), StartS: seconds3(st.start.Sub(rs.start)),
		Level: st.level, Outcome: string(o), Judged: st.judged(rs.start)}
	r.col.CutStage(st.i, at.Sub(r.start))
	rs.closeLive(st, d, at)
	next, pause := rs.alg.Next(st.level*1000, o)
	if next == 0 || st.i+1 >= rs.c.Stages {
		if rs.alg.End == "" {
			rs.alg.End = search.EndPrecision
		}
		rs.decisions = append(rs.decisions, d)
		rs.ended = true
		r.o.Logf(fmt.Sprintf("engine: room search stage %s at %d rooms: %s, search ends: %s", d.Stage, d.Level, o, rs.alg.End))
		rs.cancelSlots(0)
		close(rs.done)
		return
	}
	level := search.Level(next)
	d.NextLevel = &level
	start := at
	if pause {
		start, d.PauseS = at.Add(search.Pause), search.Pause.Seconds()
	}
	rs.decisions = append(rs.decisions, d)
	r.o.Logf(fmt.Sprintf("engine: room search stage %s at %d rooms: %s, next %d", d.Stage, d.Level, o, level))
	rs.st = &roomStage{i: st.i + 1, level: level, start: start}
	rs.seatFails = 0
	r.col.SetStage(rs.st.i, start.Sub(r.start), float64(level))
	have := len(rs.slots)
	if int(level) < have {
		rs.cancelSlots(int(level))
	}
	rs.st.played = int64(min(have, int(level)))
	if int(level) > have {
		rs.grow(int(level) - have)
	}
}

// apply пишет поиск комнат в сводку: ступени после последней начатой отбрасываются, открытая — «stopped».
func (rs *roomSearch) apply(out *summary.Summary) {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	used := len(rs.decisions)
	if !rs.ended {
		if rs.st != nil && !time.Now().Before(rs.st.start) {
			rs.decisions = append(rs.decisions, summary.SearchDecision{Stage: search.StageID(rs.st.i),
				StartS: seconds3(rs.st.start.Sub(rs.start)), Level: rs.st.level,
				Outcome: string(search.Stopped), Judged: rs.st.judged(rs.start)})
			used++
		}
		rs.alg.End = search.EndStopped
		rs.ended = true
	}
	out.Stages = out.Stages[:min(used, len(out.Stages))]
	res := &summary.Search{From: float64(search.Level(rs.c.From)), To: float64(search.Level(rs.c.To)),
		Precision: rs.c.Precision, End: rs.alg.End, Decisions: rs.decisions, Unit: "rooms", UnitNames: rs.names}
	if rs.alg.LastPass > 0 {
		v := float64(search.Level(rs.alg.LastPass))
		res.LastPass = &v
	}
	if rs.alg.FirstFail > 0 {
		v := float64(search.Level(rs.alg.FirstFail))
		res.FirstFail = &v
	}
	out.Search = res
}

// closeLive — ступень st закрылась решением d в момент at: в живой ход идут уровень (rps снимка — комнаты), ответы на ходы
// и их перцентиль цели, павшие запросы и сессии и решение без выборки (её размер не для снимка). Под mu.
func (rs *roomSearch) closeLive(st *roomStage, d summary.SearchDecision, at time.Time) {
	p := 0.0
	if st.reply.Count > 0 {
		p = math.Round(math.Max(0, st.reply.Quantile(float64(rs.replyPercentile())/100))) / 1000
	}
	d.Judged = nil
	rs.live = append(rs.live, job.LiveStage{ID: d.Stage, StartS: seconds3(st.start.Sub(rs.start)), DurationS: seconds3(at.Sub(st.start)),
		RPS: float64(st.level), Requests: int64(st.reply.Count) + st.unanswered, Failed: st.failed, P95Ms: p, End: d.Outcome,
		Decision: &d, Units: rs.names})
}

// liveStages — последние закрытые ступени поиска комнат для снимка.
func (rs *roomSearch) liveStages() []job.LiveStage {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	return append([]job.LiveStage(nil), rs.live[max(0, len(rs.live)-liveLimit):]...)
}
