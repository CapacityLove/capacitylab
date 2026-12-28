package job

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"
)

const (
	// syncRounds — раунды sync: смещение часов берётся из раунда с наименьшим RTT.
	syncRounds = 2
	// syncAckWait — сколько повторять sync; остальные части ждут на барьере до 120 с.
	syncAckWait = 60 * time.Second
	// submitWait — сколько после drained ждать молчащий координатор; дальше сводка уходит без команды. Пока он отвечает,
	// часть ждёт остальных до своего срока MAX_SECONDS: лидеру ещё выполнять teardown.
	submitWait = 30 * time.Second
)

type loadResult struct {
	summary []byte
	outcome Outcome
	reason  string
}

// coordRun — прогон части под RunCoordinator: sync, start, нагрузка с кадрами раз в секунду, drain, сводка.
type coordRun struct {
	c      *Client
	t      *coordTransport
	ctx    context.Context
	rawJob []byte
	load   Load
	logf   func(string)

	offsetMs int64 // часы координатора минус свои
	synced   bool
	stages   chan CoordCommand

	setupOutputs    map[string]map[string]any // из команды start
	setup, teardown json.RawMessage           // блоки сводки лидера
	setupDone       map[string]any            // setup выполнен: на повтор команды — тот же ответ
	teardownDone    map[string]any

	mu     sync.Mutex
	ready  chan struct{} // есть неотправленный снимок
	unsent []Snapshot    // снимки секунд, которых ещё нет в кадрах: замеры секунды есть только в её снимке
	prev   Snapshot      // снимок последнего кадра

	leads  bool            // ведущая часть: судит ступени
	judged int             // последняя полученная секунда замеров
	orders chan StageOrder // решения ведущей

	cancel  context.CancelFunc // обрывает нагрузку
	stop    chan struct{}      // Control.Stop
	results chan loadResult

	draining bool
	drainBy  time.Time
	deadline time.Time // срок MAX_SECONDS
}

func (c *Client) runCoordinated(ctx context.Context, rawJob []byte, part int, load Load, logf func(string)) int {
	r := &coordRun{c: c, t: newCoordTransport(c, part), ctx: ctx, rawJob: rawJob, load: load, logf: logf,
		stages: make(chan CoordCommand, 64), orders: make(chan StageOrder, 64), ready: make(chan struct{}, 1), judged: -1, stop: make(chan struct{}), results: make(chan loadResult, 1)}
	if err := r.syncClock(); err != nil {
		logf(err.Error())
		return ExitFailed
	}
	start, err := r.awaitStart()
	if err != nil {
		logf(err.Error())
		return ExitFailed
	}
	if start == nil {
		return ExitOK // нагрузки не будет
	}
	r.leads = start.Leads
	if start.T0Ms > 0 && r.synced {
		if wait := start.T0Ms - r.offsetMs - c.Now().UnixMilli(); wait > 0 {
			if c.Sleep(ctx, time.Duration(wait)*time.Millisecond) != nil {
				return ExitOK
			}
		}
	}
	runCtx, cancel := context.WithTimeout(ctx, time.Duration(c.Config.MaxSeconds)*time.Second)
	defer cancel()
	r.cancel = cancel
	r.deadline, _ = runCtx.Deadline()
	go func() {
		summary, outcome, reason := load(runCtx, rawJob, Control{Stop: r.stop, Publish: r.publish, Leads: r.leads, Order: func(o StageOrder) { r.orders <- o },
			SkipSetup: true, SkipTeardown: true, SetupOutputs: r.setupOutputs, Coordinated: true, CoordCommands: r.stages})
		r.results <- loadResult{summary: summary, outcome: outcome, reason: reason}
	}()
	return r.follow(runCtx)
}

// syncClock оценивает смещение часов. Последний sync остаётся вопросом до старта: потерянный старт координатор отдаст
// на его повтор.
func (r *coordRun) syncClock() error {
	var bestRtt int64
	for round := 0; round < syncRounds; round++ {
		r.ask(map[string]any{"type": "sync", "client_send_ms": r.c.Now().UnixMilli()})
		ack, err := r.t.Recv(r.ctx, syncAckWait)
		if err != nil {
			return fmt.Errorf("coordinator sync_ack failed: %w", err)
		}
		if ack.Type != "sync_ack" {
			r.t.Unread(ack) // повторный sync уже привёл к старту
			return nil
		}
		// От последней отправки: повтор после потерянного ответа не растягивает RTT.
		sent, received := r.t.AskedAt().UnixMilli(), r.c.Now().UnixMilli()
		if rtt := received - sent; ack.ServerMs > 0 && (!r.synced || rtt < bestRtt) {
			r.offsetMs, bestRtt, r.synced = ack.ServerMs-(sent+received)/2, rtt, true
		}
	}
	return nil
}

// awaitStart ждёт start (nil без ошибки — нагрузки не будет: часть отклонена или прогон остановлен раньше); лидер по run_setup выполняет setup. Ступени, пришедшие
// раньше start, достаются нагрузке.
func (r *coordRun) awaitStart() (*wireCommand, error) {
	deadline := r.c.Now().Add(GoWait)
	for {
		cmd, err := r.t.Recv(r.ctx, deadline.Sub(r.c.Now()))
		if err != nil {
			return nil, fmt.Errorf("coordinator start failed: %w", err)
		}
		switch cmd.Type {
		case "start":
			r.t.Answered()
			r.setupOutputs = cmd.SetupOutputs
			return &cmd, nil
		case "refused":
			return nil, nil
		case "run_setup":
			if !r.runSetup() {
				return nil, errors.New("setup failed")
			}
		case "run_teardown":
			r.runTeardown(cmd)
		case "submit_result":
			return nil, r.c.SendSummary(r.ctx, withRoles([]byte("{}"), r.setup, r.teardown), Stopped, "stopped")
		default:
			r.forward(cmd)
		}
	}
}

// forward передаёт нагрузке команду ступени, переводя время в часы этой машины; прочие команды не для неё.
func (r *coordRun) forward(cmd wireCommand) {
	switch cmd.Type {
	case "stage", "cut_stage":
	case "evidence":
		if cmd.K <= r.judged {
			return // повтор после обрыва
		}
		r.judged = cmd.K
	default:
		return
	}
	select {
	case r.stages <- CoordCommand{
		Type: cmd.Type, StageID: cmd.StageID, Index: cmd.Index, TotalRateMilli: cmd.TotalRateMilli,
		EffectiveAt:   time.UnixMilli(cmd.EffectiveAtMs - r.offsetMs),
		CancelStreams: cmd.CancelStreams, Last: cmd.Last, End: cmd.End, K: cmd.K, Evidence: cmd.Parts,
	}:
	case <-r.ctx.Done():
	}
}

// ask шлёт сообщение, на которое координатор ответит командой; не дошло — транспорт повторит.
func (r *coordRun) ask(message map[string]any) {
	r.logged(fmt.Sprint(message["type"]), r.t.Ask(r.ctx, message))
}

// runSetup — setup лидера; false — не прошёл: координатор закроет прогон, ждать нечего.
func (r *coordRun) runSetup() bool {
	if r.setupDone == nil {
		var outputs map[string]map[string]any
		summary, ok := []byte("{}"), false
		_, outcome, reason := r.load(r.ctx, r.rawJob, Control{Coordinated: true, SetupOnly: true,
			OnSetup: func(o map[string]map[string]any, s []byte, good bool) {
				outputs, ok = o, good
				if s != nil {
					summary = s
				}
			}})
		if outcome != Completed {
			ok = false
			if reason != "" {
				r.logf("setup: " + reason)
			}
		}
		r.setup = roleOf(summary, "setup")
		r.setupDone = map[string]any{"type": "setup_done", "ok": ok, "outputs": outputs, "summary": json.RawMessage(summary)}
	}
	if r.setupDone["ok"] != true {
		r.logged("setup_done", r.t.Deliver(r.ctx, r.setupDone)) // часть сейчас уйдёт
		return false
	}
	r.ask(r.setupDone)
	return true
}

// runTeardown — teardown лидера по команде. Срок — budget_ms: зависший teardown не должен задержать submit_result и
// сводку. Без него — срок самой нагрузки.
func (r *coordRun) runTeardown(cmd wireCommand) {
	if r.teardownDone == nil {
		outputs := cmd.SetupOutputs
		if outputs == nil {
			outputs = r.setupOutputs
		}
		ctx, cancel := r.ctx, context.CancelFunc(func() {})
		if cmd.BudgetMs > 0 {
			ctx, cancel = context.WithTimeout(r.ctx, time.Duration(cmd.BudgetMs)*time.Millisecond)
		}
		summary, _, _ := r.load(ctx, r.rawJob, Control{Coordinated: true, TeardownOnly: true, SetupOutputs: outputs})
		cancel()
		r.teardown = roleOf(summary, "teardown")
		r.teardownDone = map[string]any{"type": "teardown_done", "summary": json.RawMessage(summary)}
	}
	r.ask(r.teardownDone)
}

// follow ведёт прогон от старта нагрузки до сводки и возвращает код выхода.
func (r *coordRun) follow(runCtx context.Context) int {
	for {
		for cmd, ok := r.t.Next(); ok; cmd, ok = r.t.Next() {
			if done, code := r.obey(cmd); done {
				return code
			}
		}
		if r.draining && time.Now().After(r.drainBy) {
			r.cancel()
			return r.finish(r.awaitResult(time.Second, Stopped, "stopped"), false)
		}
		pause := ProgressEvery
		if r.t.failed != nil || r.awaitsEvidence() {
			pause = pollEvery // с ответом могла пропасть команда ступени: до следующего кадра её не ждут
		}
		select {
		case <-r.ready:
			r.sendFrame()
		case order := <-r.orders:
			// Решение не ждёт конца секунды: чем раньше оно у координатора, тем раньше граница ступени.
			r.sendOrder(order)
		case <-time.After(pause):
			if r.t.failed != nil {
				_ = r.t.Flush(r.ctx) // о сбое уже написано
			} else {
				r.logged("poll", r.t.Poll(r.ctx)) // нового снимка нет, а команды приходят только в ответах
			}
		case res := <-r.results:
			return r.finish(res, false)
		case <-runCtx.Done():
			// Срок MAX_SECONDS: остановить нагрузку и дождаться результата.
			r.stopLoad()
			return r.finish(r.awaitResult(3*time.Second, Aborted, "max_seconds reached"), false)
		case <-r.ctx.Done():
			return ExitFailed
		}
	}
}

// obey исполняет команду посреди нагрузки; done — прогон закончен с кодом code.
func (r *coordRun) obey(cmd wireCommand) (done bool, code int) {
	switch cmd.Type {
	case "drain":
		if !r.draining {
			r.drainBy = time.Now().Add(time.Duration(cmd.DeadlineMs) * time.Millisecond)
			r.stopLoad()
		}
	case "submit_result":
		r.stopLoad()
		r.cancel()
		return true, r.finish(r.awaitResult(2*time.Second, Stopped, "stopped"), true)
	case "run_teardown":
		r.runTeardown(cmd)
	case "refused":
		r.cancel()
		return true, ExitOK
	default:
		r.forward(cmd)
	}
	return false, 0
}

// stopLoad закрывает Control.Stop один раз.
func (r *coordRun) stopLoad() {
	if !r.draining {
		r.draining = true
		close(r.stop)
	}
}

// awaitResult — итог остановленной нагрузки; не вернулась за timeout — пустая сводка с этим исходом.
func (r *coordRun) awaitResult(timeout time.Duration, o Outcome, reason string) loadResult {
	select {
	case res := <-r.results:
		return res
	case <-time.After(timeout):
		return loadResult{summary: []byte("{}"), outcome: o, reason: reason}
	}
}

// sendFrame отправляет кадры секунд, кончившихся с прошлого раза.
func (r *coordRun) sendFrame() {
	r.mu.Lock()
	snaps := r.unsent
	r.unsent = nil
	r.mu.Unlock()
	for i := range snaps {
		frame := frameOf(&r.prev, &snaps[i])
		if r.leads {
			frame.Stages, frame.Judged = snaps[i].Stages, &r.judged
		}
		r.t.Frame(frame)
		r.prev = snaps[i]
	}
	if len(snaps) > 0 {
		r.logged("bucket", r.t.Flush(r.ctx))
	}
}

// awaitsEvidence — ведущая отправила секунду, а замеры всех частей за неё ещё не пришли: от них зависит ступень.
func (r *coordRun) awaitsEvidence() bool {
	return r.leads && !r.draining && r.prev.Second != nil && r.prev.Second.Evidence != nil && r.judged < r.prev.ElapsedS-1
}

// sendOrder отправляет решение ведущей части кадром без секунд.
func (r *coordRun) sendOrder(order StageOrder) {
	frame := bucketFrame{Watermark: r.prev.ElapsedS - 1, Buckets: []bucketOut{}, Order: &order}
	if r.prev.Second != nil {
		frame.Health = *cmp.Or(r.prev.Second.Health, &Health{})
	}
	r.t.Frame(frame)
	r.logged("order", r.t.Flush(r.ctx))
}

func (r *coordRun) publish(s Snapshot) {
	r.mu.Lock()
	r.unsent = append(r.unsent, s)
	r.mu.Unlock()
	select {
	case r.ready <- struct{}{}:
	default:
	}
}

func (r *coordRun) logged(what string, err error) {
	if err != nil {
		r.logf(fmt.Sprintf("coordinator %s failed: %v", what, err))
	}
}

// finish — хвостовой кадр, drained, ожидание submit_result и сводка. submit — submit_result уже исполняется: drained
// не нужен.
func (r *coordRun) finish(res loadResult, submit bool) int {
	r.sendFrame()
	if !submit {
		if !r.t.Has("submit_result") {
			drained := map[string]any{"type": "drained", "part": r.t.part}
			if res.outcome == SelfStop {
				drained["self_stop"] = true // SLO или цель остановили эту часть: координатор остановит остальные
			}
			r.ask(drained)
		}
		r.awaitSubmit()
	}
	if err := r.c.SendSummary(r.ctx, withRoles(res.summary, r.setup, r.teardown), res.outcome, res.reason); err != nil {
		r.logf(err.Error())
		return ExitFailed
	}
	return ExitOK
}

// awaitSubmit ждёт submit_result и выполняет teardown. Остальные части могут дорабатывать итерации ещё долго.
func (r *coordRun) awaitSubmit() {
	heard := time.Now()
	// Нагрузка могла занять весь срок: на teardown и сдачу остаётся тот же запас, что у машины.
	until := heard.Add(r.t.quiet)
	if r.deadline.After(until) {
		until = r.deadline
	}
	for time.Now().Before(until) && time.Since(heard) < r.t.quiet {
		cmd, _ := r.t.Recv(r.ctx, min(r.t.quiet-time.Since(heard), time.Until(until)))
		if r.t.heard.After(heard) {
			heard = r.t.heard
		}
		switch {
		case r.ctx.Err() != nil:
			return
		case cmd.Type == "submit_result":
			return
		case cmd.Type == "run_teardown":
			r.runTeardown(cmd)
			heard = time.Now()
		}
	}
}

// roleOf — блок setup или teardown сводки; nil — его нет.
func roleOf(summary []byte, role string) json.RawMessage {
	var parsed map[string]json.RawMessage
	if json.Unmarshal(summary, &parsed) != nil || string(parsed[role]) == "null" {
		return nil
	}
	return parsed[role]
}

// withRoles вписывает в сводку нагрузки блоки setup и teardown, выполненных отдельными вызовами.
func withRoles(summary []byte, setup, teardown json.RawMessage) []byte {
	if setup == nil && teardown == nil {
		return summary
	}
	var parsed map[string]json.RawMessage
	if json.Unmarshal(summary, &parsed) != nil {
		return summary
	}
	if setup != nil {
		parsed["setup"] = setup
	}
	if teardown != nil {
		parsed["teardown"] = teardown
	}
	merged, err := json.Marshal(parsed)
	if err != nil {
		return summary
	}
	return merged
}
