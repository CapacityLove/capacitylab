// Package runner собирает облачный прогон движка в одном месте (design.md, «Граница движка»): задание
// load-plan/1 → интерпретатор workflow и пул httpc на сценарий → цикл dispatch по фазам → учёт в
// summary.Collector и детекторе target_stop → сводка summary/2 и исход для internal/job.
//
// Прогон останавливается сам по target_stop, по стоп-условию SLO клиента, по команде stop от Worker
// (job.Control) или по сроку MAX_SECONDS (контекст от job.Client.Run). После остановки новые тики не идут,
// итерации в полёте дорабатывают до StopGrace. Раз в секунду runner публикует снимок для Worker.
package runner

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"capacitylab.dev/engine/internal/dispatch"
	"capacitylab.dev/engine/internal/httpc"
	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/jsonv"
	"capacitylab.dev/engine/internal/media"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/schedule"
	"capacitylab.dev/engine/internal/search"
	"capacitylab.dev/engine/internal/session"
	"capacitylab.dev/engine/internal/stop"
	"capacitylab.dev/engine/internal/summary"
	"capacitylab.dev/engine/internal/telemetry"
	"capacitylab.dev/engine/internal/workflow"
)

// Options — то, что подменяют тесты; в продакшене нулевые значения.
type Options struct {
	// NewRoundTripper — нижний транспорт пулов (httpc.Options.NewRoundTripper); nil — штатный.
	NewRoundTripper func() http.RoundTripper
	// DialSession — TCP сессий WebSocket (httpc.Options.DialSession); nil — Dialer пула.
	DialSession func(ctx context.Context, network, addr string) (net.Conn, error)
	// Policy — запрет адресов; nil — httpc.DefaultPolicy. Офлайн-вход Enterprise разрешает все адреса:
	// цель клиента живёт в его частной сети.
	Policy httpc.AddressPolicy
	// TLSConfig — база TLS (корпоративный корень, клиентский сертификат mTLS офлайн-входа); nil — системные корни.
	TLSConfig *tls.Config
	// OTLPTransport — транспорт приёмника OTLP (тесты); nil — штатный с запретом адресов Policy.
	OTLPTransport http.RoundTripper
	// RequestTimeout — таймаут запроса; 0 — 60 s.
	RequestTimeout time.Duration
	// StopGrace — сколько ждать итерации в полёте после самоостановки; 0 — 5 s.
	StopGrace time.Duration
	// Logf — строки для лога машины (секретов в них нет); nil — молча.
	Logf func(string)
	// Media — клиент медиасервера шагов с `media` (livekit-media); nil — свой клиент LiveKit на Pion (media.LiveKit) с запретом адресов Policy.
	Media media.Client
	// Voice — клиент голосовых шагов (voice-agents); nil — media.VoiceClients на Pion с запретом адресов Policy.
	Voice media.VoiceClient
	// onStats — тесты получают учёт диспетчера по ступеням.
	onStats func([]dispatch.StageStats)
	sample  func() summary.SelfSample // тесты подменяют самоконтроль секунды (планировщик Go); nil — summary.Sampler
	// role и coordCh — часть прогона под координатором: кто судит ступени и команды всем частям.
	role    holdRole
	coordCh <-chan job.CoordCommand
}

// payload — задание Worker для движка: { run_id, plan, secrets }. У прогона из нескольких частей план
// каждой части уже несёт её долю частоты.
type payload struct {
	RunID   string            `json:"run_id"`
	Plan    json.RawMessage   `json:"plan"`
	Secrets map[string]string `json:"secrets"`
}

// defaultBodyLimit — столько байт тела читается, если операция не задала свой предел.
const defaultBodyLimit = 10 << 20

// Load — исполнение плана для job.Client.Run.
func Load(o Options) job.Load {
	if o.RequestTimeout == 0 {
		o.RequestTimeout = 60 * time.Second
	}
	if o.StopGrace == 0 {
		o.StopGrace = 5 * time.Second
	}
	if o.Logf == nil {
		o.Logf = func(string) {}
	}
	return func(ctx context.Context, raw []byte, ctl job.Control) ([]byte, job.Outcome, string) {
		opts := o
		if ctl.Coordinated {
			opts.role = holdFollow
			if ctl.Leads {
				opts.role = holdLeads
			}
			opts.coordCh = ctl.CoordCommands
		}
		r, err := prepare(opts, raw)
		if err != nil {
			o.Logf("engine: " + err.Error())
			return rolesSummary(nil, nil), job.Aborted, err.Error()
		}
		r.ctl = ctl
		if ctl.SetupOnly {
			err := r.runSetup(ctx)
			ok := r.setup == nil || r.setup.OK
			b := rolesSummary(r.setup, nil)
			if ctl.OnSetup != nil {
				ctl.OnSetup(r.setupOutputs, b, ok)
			}
			if err != nil {
				return b, job.Aborted, err.Error()
			}
			return b, job.Completed, ""
		}
		if ctl.TeardownOnly {
			r.setupOutputs = ctl.SetupOutputs
			r.runTeardown(ctx)
			b := rolesSummary(nil, r.teardown)
			return b, job.Completed, ""
		}
		r.skipSetup = ctl.SkipSetup
		r.skipTeardown = ctl.SkipTeardown
		if ctl.SetupOutputs != nil {
			r.setupOutputs = ctl.SetupOutputs
		}
		return r.execute(ctx)
	}
}

// scenario — workflow плана со своим пулом соединений.
type scenario struct {
	id       string
	prog     *workflow.Program
	pool     *httpc.Pool
	phases   []schedule.Phase
	inFlight int
	skip     bool         // once не в первой части: итераций нет
	count    atomic.Int64 // итераций на этом генераторе
	// background — вне смеси: своя частота, учёт отдельно (не ступень, не SLO); closed — закрытая модель.
	background  bool
	closed      *closedModel
	connections httpc.Connections
	// poisson — пуассоновские интервалы открытой модели, засев seed — от id прогона и workflow (schedule.Cursor).
	poisson bool
	seed    uint64
	// roomSize — участников в комнате (load-rooms); 0 — итерация без комнаты. barriers — мест у каждого барьера.
	roomSize int
	barriers map[string]int
	rooms    atomic.Int64
}

type runner struct {
	o           Options
	plan        *plan.Plan
	engine      *workflow.Engine
	httpOpts    httpc.Options
	scenarios   []*scenario
	stages      []summary.Stage
	stageIndex  map[string]int
	stepIndex   map[string]int
	seriesSteps []int // индексы шагов в рядах операций снимка и сводки (seriesStepsOf)
	bodyLimit   map[string]int64
	col         *summary.Collector
	hold        *hold       // ступень нужной длины; nil — фазы по расписанию
	search      *search.Run // поиск ёмкости (search.go); nil — нет
	rooms       *roomSearch // поиск комнат (roomsearch.go); nil — нет
	det         *stop.Detector
	seg         segment

	start        time.Time
	role         holdRole
	coordCh      <-chan job.CoordCommand
	skipSetup    bool
	skipTeardown bool
	setupOutputs map[string]map[string]any
	// setup и teardown — их итог для сводки; nil — роли нет в плане.
	setup, teardown   *summary.RoleResult
	iterations        atomic.Int64
	inFlight          atomic.Int64
	loadInFlight      atomic.Int64
	reqInFlight       atomic.Int64 // активные сетевые запросы нагрузочных workflow
	inflightMu        sync.Mutex
	inflightLast      time.Time
	inflightIntegral  float64
	inflightSampleAt  time.Time
	inflightSampleVal float64
	roomMembers       atomic.Int64 // участников комнат в полёте (live room_members)
	roomsLive         atomic.Int64 // комнат в полёте (ряды игры)

	haltOnce          sync.Once
	haltMu            sync.RWMutex
	halted            string // причина остановки: "target_stop: …", "slo_stop" или stopCommand
	stopLoad          context.CancelFunc
	iterCtx           context.Context
	stageMu           sync.Mutex
	stageCtx          []context.Context // контексты ступеней поиска (stageContext, cancelStage)
	stageCancel       []context.CancelFunc
	searchDone        context.Context // поиск кончился: открытые потоки закрываются, итерации доделывают остальное
	endSearch         context.CancelFunc
	searchFirstSloQMs float64
	ctl               job.Control

	// tel — экспорт OTLP (telemetry.go); nil — плана без telemetry.
	tel   *telemetry.Exporter
	runID string
	// traceSalt — случайная соль прогона (crypto/rand) в засеве trace id и span id запросов: без неё засев —
	// только digest плана и номер итерации, и прогоны одного плана (и повтор того же прогона) слали цели и в OTLP
	// одни и те же трассы.
	traceSalt string
}

// stopCommand — причина остановки по команде stop от Worker.
const stopCommand = "stopped"

// targetStop — начало причины остановки, после которого идёт причина детектора (summary.TargetStop.Reason).
const targetStop = "target_stop: "

// graceOnStop — сколько после команды stop ждать итерации в полёте: сводка уходит за ≤ 10 s.
const graceOnStop = 2 * time.Second

// teardownOnStop — сколько teardown может занять после команды stop: сводка уходит за ≤ 10 s.
const teardownOnStop = 3 * time.Second

// progressRecent — за сколько последних секунд снимок считает p99: Worker сливает точки, и p99 точки —
// верхняя оценка, а не точное значение.
const progressRecent = 5

func prepare(o Options, raw []byte) (*runner, error) {
	var pl payload
	if err := json.Unmarshal(raw, &pl); err != nil {
		return nil, fmt.Errorf("job: %w", err)
	}
	if len(pl.Plan) == 0 || string(pl.Plan) == "null" {
		return nil, errors.New("job: no plan (capacitylab.load-plan/1) in the job")
	}
	p, err := plan.Decode(pl.Plan)
	if err != nil {
		return nil, err
	}
	engine, err := workflow.Load(p, workflow.Options{LoadRunID: pl.RunID, Secrets: pl.Secrets})
	if err != nil {
		return nil, err
	}
	slo, err := summary.ParseStopConditions(p.StopConditions)
	if err != nil {
		return nil, fmt.Errorf("plan: %w", err)
	}
	var sp *search.Config
	if p.Search != nil {
		// Поиск разворачивает полку каждого workflow в ступени s1…sN до того, как по фазам построятся ступени.
		if sp, err = search.Expand(p); err != nil {
			return nil, err
		}
	}
	r := &runner{o: o, plan: p, engine: engine, stageIndex: map[string]int{}, stepIndex: map[string]int{},
		bodyLimit: map[string]int64{}, det: stop.New(), role: o.role, coordCh: o.coordCh}
	if o.Media == nil {
		policy := o.Policy
		if policy == nil {
			policy = httpc.DefaultPolicy
		}
		r.o.Media = &media.LiveKit{Policy: policy}
	}
	if o.Voice == nil {
		policy := o.Policy
		if policy == nil {
			policy = httpc.DefaultPolicy
		}
		r.o.Voice = &media.VoiceClients{Policy: policy, TLSConfig: o.TLSConfig}
	}
	r.httpOpts = httpc.Options{NewRoundTripper: o.NewRoundTripper, DialSession: o.DialSession, Policy: o.Policy,
		RequestTimeout: o.RequestTimeout, TLSConfig: o.TLSConfig}
	if p.InsecureSkipTLSVerify {
		base := &tls.Config{}
		if o.TLSConfig != nil {
			base = o.TLSConfig.Clone()
		}
		base.InsecureSkipVerify = true //nolint:gosec // клиент сам просил в плане
		r.httpOpts.TLSConfig = base
	}
	if vc, ok := r.o.Voice.(*media.VoiceClients); ok && r.httpOpts.TLSConfig != nil {
		vc.TLSConfig = r.httpOpts.TLSConfig
	}
	if r.seg, err = parseSegment(p.ExecutionSegment, p.ExecutionSegmentSequence); err != nil {
		return nil, err
	}
	var steps []summary.Step
	for _, op := range p.Operations {
		r.stepIndex[op.ID] = len(steps)
		steps = append(steps, summary.Step{Name: op.ID, Method: op.Method, Path: op.Path})
		limit := int64(defaultBodyLimit)
		if op.MaxResponseBytes > 0 {
			// На байт больше предела: интерпретатор сам видит, что тело длиннее, и проваливает шаг.
			limit = int64(op.MaxResponseBytes) + 1
		}
		r.bodyLimit[op.ID] = limit
	}
	for i := range p.Workflows {
		w := &p.Workflows[i]
		inFlight := w.MaxInFlight
		if r.seg.partial() && inFlight > 0 {
			// Предел плана — на весь прогон, а часть берёт целые комнаты (без комнат — итерации); одна про запас.
			unit := 1
			if w.Room != nil {
				unit = w.Room.Size
			}
			inFlight = int(r.seg.most(int64((inFlight+unit-1)/unit))+1) * unit
		}
		sc := &scenario{id: w.ID, prog: engine.Scenario(w.ID), inFlight: inFlight, background: w.Role == "background",
			connections: httpc.Connections(w.Connections)}
		if w.Room != nil {
			if (w.Arrivals.Kind != "open" && w.Arrivals.Kind != "once") || sc.background {
				return nil, fmt.Errorf("engine_feature: workflow %s: rooms need open arrivals in the mix", w.ID)
			}
			sc.roomSize, sc.barriers = w.Room.Size, sc.prog.Barriers(w.Room.Size)
		}
		for _, ph := range w.Phases {
			if !sc.background {
				r.addStage(ph)
			}
			sc.phases = append(sc.phases, schedule.Phase{ID: ph.ID, StartsAfterSeconds: ph.StartsAfterSeconds,
				DurationSeconds: ph.DurationSeconds, StartRateMilli: ph.StartRateMilli, RateMilli: ph.RateMilli})
		}
		switch w.Arrivals.Intervals {
		case "", "uniform":
		case "poisson":
			if w.Arrivals.Kind != "open" {
				return nil, fmt.Errorf("engine_feature: workflow %s: poisson intervals need open arrivals, not %q", w.ID, w.Arrivals.Kind)
			}
			// Все части прогона строят один поток (тот же засев) и берут из него свои тики: вместе — пуассоновский поток плана.
			sc.poisson, sc.seed = true, schedule.Seed(pl.RunID, w.ID)
		default:
			return nil, fmt.Errorf("engine_feature: arrival intervals %q are not supported by this engine", w.Arrivals.Intervals)
		}
		switch w.Arrivals.Kind {
		case "open":
		case "once":
			// Одна итерация в начале первой фазы: фаза в 1 s с частотой 1/s даёт ровно один тик.
			if len(sc.phases) == 0 {
				return nil, fmt.Errorf("plan: workflow %s has no phases", w.ID)
			}
			sc.phases = []schedule.Phase{{ID: sc.phases[0].ID, StartsAfterSeconds: sc.phases[0].StartsAfterSeconds,
				DurationSeconds: 1, StartRateMilli: 1000, RateMilli: 1000}}
			sc.skip = !r.seg.first()
		case "closed":
			if len(sc.phases) == 0 {
				return nil, fmt.Errorf("plan: workflow %s has no phases", w.ID)
			}
			sc.closed = newClosed(w, inFlight)
		default:
			return nil, fmt.Errorf("engine_feature: arrivals %q are not supported by this engine", w.Arrivals.Kind)
		}
		r.scenarios = append(r.scenarios, sc)
	}
	var load []string
	for _, sc := range r.scenarios {
		if !sc.background {
			load = append(load, sc.id)
		}
	}
	colStop := slo
	var sloConds []summary.StopCondition
	if slo != nil {
		sloConds = slo.Conditions
	}
	if sp != nil {
		colStop = nil // в поиске SLO судит ступень, а не окна стоп-условия: провал ступени прогон не останавливает
	}
	if r.role != holdAlone && p.AdaptiveHold != nil {
		// Полки судит ведущая часть по замерам всех: окна SLO одной доли плана прогон не останавливают.
		colStop = nil
	}
	r.seriesSteps = seriesStepsOf(p, r.stepIndex)
	r.col = summary.New(summary.Config{Stages: r.stages, Steps: steps, Stop: colStop, SLO: sloConds, RequestTimeout: o.RequestTimeout,
		Capabilities: p.Capabilities(), Workflows: load, SeriesSteps: r.seriesSteps, Arrivals: r.role != holdAlone})
	if sp != nil && sp.Rooms {
		var conds []summary.StopCondition
		if slo != nil {
			conds = slo.Conditions
		}
		if r.rooms, err = newRoomSearch(r, sp, conds, time.Duration(p.AdaptiveHold.MinSeconds)*time.Second); err != nil {
			return nil, err
		}
		sp = nil // ступени ведёт поиск комнат, а не полки нужной длины
	} else if r.hold, err = newHold(r, slo); err != nil {
		return nil, err
	}
	if r.hold != nil {
		// Разгон прямо перед полкой нужной длины окна не судят: провал на его частоте ловит полка, и slo_stop называет
		// её. Остальные ступени (хвостовой разгон, спуск, разгон перед короткой полкой) судят окна, как без полок.
		for i := 0; i+1 < len(r.stages); i++ {
			if r.hold.stages[i+1] != nil && r.stages[i].StartRPS != r.stages[i].TargetRPS {
				r.col.SetHoldRamp(i)
			}
		}
	}
	if sp != nil {
		if !slices.ContainsFunc(r.hold.conds, func(c summary.StopCondition) bool { return c.Workflows == nil }) {
			return nil, errors.New("engine_feature: search needs an SLO on all requests or operations")
		}
		r.stageCtx = make([]context.Context, len(r.stages))
		r.stageCancel = make([]context.CancelFunc, len(r.stages))
		r.searchDone, r.endSearch = context.WithCancel(context.Background())
		var order func(int, int64)
		if r.role == holdLeads {
			order = r.orderStage
		}
		r.search, r.hold.ended = search.NewRun(sp, r.searchAssign, order), r.searchEnded
	}
	r.runID = pl.RunID
	var salt [16]byte
	_, _ = rand.Read(salt[:])
	r.traceSalt = hex.EncodeToString(salt[:])
	if p.Telemetry != nil {
		r.tel = newTelemetry(o, p, pl.RunID, pl.Secrets)
	}
	return r, nil
}

// addStage добавляет ступень по id; одинаковые ступени разных сценариев складывают частоты.
// Частота — всего плана, и у части прогона тоже: её долю показывает planned.
func (r *runner) addStage(ph plan.Phase) {
	from, to := float64(ph.StartRateMilli)/1000, float64(ph.RateMilli)/1000
	if i, ok := r.stageIndex[ph.ID]; ok {
		r.stages[i].StartRPS += from
		r.stages[i].TargetRPS += to
		return
	}
	r.stageIndex[ph.ID] = len(r.stages)
	r.stages = append(r.stages, summary.Stage{ID: ph.ID,
		Start:    time.Duration(ph.StartsAfterSeconds) * time.Second,
		Duration: time.Duration(ph.DurationSeconds) * time.Second,
		StartRPS: from, TargetRPS: to})
}

// changeLoadInFlight — точный интеграл числа нагрузочных итераций в полёте по времени (без background).
func (r *runner) changeLoadInFlight(delta int64, now time.Time) {
	r.inflightMu.Lock()
	if !r.inflightLast.IsZero() {
		r.inflightIntegral += float64(r.loadInFlight.Load()) * float64(now.Sub(r.inflightLast))
	}
	r.inflightLast = now
	r.loadInFlight.Add(delta)
	r.inflightMu.Unlock()
}

// loadInFlightAverage — среднее по времени за интервал с прошлого секундного замера, округлённое до 0.01.
func (r *runner) loadInFlightAverage(now time.Time) float64 {
	r.inflightMu.Lock()
	defer r.inflightMu.Unlock()
	if !r.inflightLast.IsZero() {
		r.inflightIntegral += float64(r.loadInFlight.Load()) * float64(now.Sub(r.inflightLast))
	}
	r.inflightLast = now
	delta := r.inflightIntegral - r.inflightSampleVal
	elapsed := now.Sub(r.inflightSampleAt)
	var avg float64
	if elapsed > 0 {
		avg = delta / float64(elapsed)
	}
	r.inflightSampleAt, r.inflightSampleVal = now, r.inflightIntegral
	return math.Round(avg*100) / 100
}

// haltedReason — причина остановки под замком: её читают секундный тикер, телеметрия и финализация.
func (r *runner) haltedReason() string {
	r.haltMu.RLock()
	defer r.haltMu.RUnlock()
	return r.halted
}

func (r *runner) setHalted(reason string) {
	r.haltMu.Lock()
	r.halted = reason
	r.haltMu.Unlock()
}

// halt останавливает нагрузку один раз; первая причина остаётся. true — остановила эта причина.
func (r *runner) halt(reason string) (won bool) {
	r.haltOnce.Do(func() {
		r.setHalted(reason)
		won = true
		r.o.Logf("engine: stop, " + reason)
		r.stopLoad()
	})
	return won
}

func (r *runner) execute(ctx context.Context) ([]byte, job.Outcome, string) {
	// Экспорт OTLP закрывается на любом выходе (отказ setup, ошибка сборки сводки); в конце — finishTelemetry раньше.
	defer r.tel.Close(otlpCloseOnStop)
	for _, sc := range r.scenarios {
		opts := r.httpOpts
		opts.Connections = sc.connections
		sc.pool = httpc.NewPool(opts)
		defer sc.pool.Close()
	}
	if !r.skipSetup {
		if err := r.runSetup(ctx); err != nil {
			r.o.Logf("engine: " + err.Error())
			return rolesSummary(r.setup, nil), job.Aborted, err.Error()
		}
	}

	r.start = time.Now()
	if r.hold != nil {
		r.hold.runStart = r.start
	}
	loadCtx, stopLoad := context.WithCancel(ctx)
	defer stopLoad()
	r.stopLoad = stopLoad
	if r.hold != nil {
		r.hold.stopGraceful = stopLoad
		if r.role == holdLeads {
			r.hold.stopGraceful = func() { r.hold.order.Last = true }
		}
	}
	r.inflightLast, r.inflightSampleAt = r.start, r.start
	iterCtx, cancelIter := context.WithCancel(ctx)
	defer cancelIter()
	r.iterCtx = iterCtx
	if r.search != nil {
		r.hold.mu.Lock()
		r.search.Begin(r.start)
		r.hold.mu.Unlock()
	}
	if r.coordCh != nil {
		go r.runCoordCommands(iterCtx)
	}
	done := make(chan struct{})
	var bg sync.WaitGroup
	bg.Add(3)
	// Команда stop от Worker останавливает нагрузку так же, как самоостановка.
	go func() {
		defer bg.Done()
		select {
		case <-done:
		case <-r.ctl.Stop:
			r.halt(stopCommand)
		}
	}()
	// После самоостановки итерации в полёте дорабатывают не дольше StopGrace.
	go func() {
		defer bg.Done()
		select {
		case <-done:
		case <-loadCtx.Done():
			r.searchStopPause(time.Now())
			grace := r.o.StopGrace
			if r.haltedReason() == stopCommand {
				grace = min(grace, graceOnStop)
			}
			t := time.NewTimer(grace)
			select {
			case <-done:
			case <-t.C:
			}
			t.Stop()
		}
		cancelIter()
	}()
	go func() {
		defer bg.Done()
		r.everySecond(loadCtx, done)
	}()

	results := make([][]dispatch.StageStats, len(r.scenarios))
	// С ступенью нужной длины нагрузка может кончиться раньше плана: фон кончается вместе с ней.
	bgCtx, stopBackground := context.WithCancel(loadCtx)
	defer stopBackground()
	var wg, loadWG sync.WaitGroup
	for i, sc := range r.scenarios {
		if sc.skip {
			continue
		}
		wg.Add(1)
		if !sc.background {
			loadWG.Add(1)
		}
		go func(i int, sc *scenario) {
			defer wg.Done()
			if !sc.background {
				defer loadWG.Done()
			}
			results[i] = r.runScenario(loadCtx, bgCtx, iterCtx, sc)
		}(i, sc)
	}
	if r.hold != nil {
		go func() {
			loadWG.Wait()
			stopBackground()
		}()
	}
	wg.Wait()
	close(done)
	bg.Wait()
	r.hold.finish(r.haltedReason() == "" && ctx.Err() == nil)
	if r.hold != nil && ctx.Err() == nil {
		// План кончился раньше границы, на которой останавливал провал полки.
		r.hold.mu.Lock()
		r.hold.stopFailed()
		r.hold.mu.Unlock()
	}
	duration := time.Since(r.start)
	if !r.skipTeardown {
		if r.haltedReason() == stopCommand {
			// После команды stop teardown укорочен: Worker ждёт сводку не дольше 15 s.
			tctx, cancel := context.WithTimeout(ctx, teardownOnStop)
			r.runTeardown(tctx)
			cancel()
		} else {
			r.runTeardown(ctx)
		}
	}

	return r.conclude(ctx, results, duration)
}

// everySecond раз в секунду ведёт самоконтроль, закрывает окна SLO и проверяет стоп-условие, пока нагрузка не кончится.
func (r *runner) everySecond(loadCtx context.Context, done <-chan struct{}) {
	sampleSecond := summary.NewSampler().Sample
	if r.o.sample != nil {
		sampleSecond = r.o.sample
	}
	tk := time.NewTicker(time.Second)
	defer tk.Stop()
	for sec := 0; ; sec++ {
		select {
		case <-done:
			return
		case <-tk.C:
		}
		sample := sampleSecond()
		now := time.Now()
		avg := r.loadInFlightAverage(now)
		r.col.RecordSecond(sec, sample, r.inFlight.Load(), avg)
		if n := r.roomsLive.Load(); n > 0 {
			r.col.RecordRooms(time.Since(r.start), n, r.roomMembers.Load())
		}
		r.telemetrySecond(sec, sample)
		var seen *evidence
		if r.hold != nil {
			seen = &evidence{K: sec, InFlight: r.inFlight.Load(), InFlightAvg: avg, Busy: r.reqInFlight.Load(),
				Stages: r.hold.collect(now, sample, r.col.DispatchP99(sec))}
			if r.role == holdAlone {
				r.judge(now, seen)
			}
		}
		if r.col.SloStop() != nil {
			r.halt("slo_stop")
		}
		r.publish(sec+1, loadCtx.Err() != nil, sample, seen)
	}
}

// runScenario ведёт один сценарий тем, кто умеет его прибытия: закрытые, комнаты или диспетчер. Фон рядом со ступенями
// нужной длины живёт в bgCtx: он кончается вместе с нагрузкой.
func (r *runner) runScenario(loadCtx, bgCtx, iterCtx context.Context, sc *scenario) []dispatch.StageStats {
	if sc.closed != nil {
		return r.runClosed(loadCtx, iterCtx, sc)
	}
	if r.rooms != nil && !sc.background {
		return r.rooms.run(loadCtx, sc)
	}
	slots := sc.inFlight
	if sc.roomSize > 0 && slots > 0 {
		slots = max(1, slots/sc.roomSize) // комната занимает size слотов сразу или ни одного
	}
	var owns func(int64) bool
	if r.seg.partial() {
		owns = r.seg.owns
	}
	cfg := dispatch.Config{Phases: sc.phases, Start: r.start, InFlight: slots, Poisson: sc.poisson, Seed: sc.seed,
		Owns: owns, Iterate: func(_ context.Context, t dispatch.Tick) { r.iterate(iterCtx, sc, t) }}
	ctx := loadCtx
	switch {
	case sc.background && r.hold != nil:
		ctx = bgCtx
	case r.hold != nil:
		cfg.Cuts, cfg.Unsent = r.hold.cuts, r.hold.unsent
		if r.search != nil {
			cfg.Next = r.search.Phases(loadCtx, sc.id)
		}
	}
	return dispatch.Run(ctx, cfg)
}

// conclude собирает сводку после teardown и решает, чем кончился прогон.
func (r *runner) conclude(ctx context.Context, results [][]dispatch.StageStats, duration time.Duration) ([]byte, job.Outcome, string) {
	r.col.SetRoles(r.setup, r.teardown)
	stats := r.merge(results)
	if r.o.onStats != nil {
		r.o.onStats(stats)
	}
	s, _, err := r.col.Build(stats, duration)
	if err != nil {
		return r.noSummary(err)
	}
	if r.haltedReason() == "" && ctx.Err() == nil && s.SloStop != nil {
		// Нарушение нашла только сборка сводки (последнее окно кончилось вместе с нагрузкой): это тоже остановка по
		// SLO, код 99 — иначе Worker отбросит slo_stop прогона, дошедшего до конца.
		r.setHalted("slo_stop")
	}
	r.applyBlocks(s)
	if r.tel != nil {
		r.finishTelemetry(s, duration)
	}
	body, err := r.fit(s, stats, duration)
	if err != nil {
		return r.noSummary(err)
	}
	switch halted := r.haltedReason(); {
	case halted == stopCommand:
		return body, job.Stopped, stopCommand
	case halted != "":
		return body, job.SelfStop, halted
	case ctx.Err() != nil:
		// Срок MAX_SECONDS истёк раньше конца плана: сводка того, что успели, и обрыв.
		return body, job.Aborted, "max_seconds reached"
	}
	return body, job.Completed, ""
}

// applyBlocks пишет в сводку то, чего не знает её сборщик: полки, поиск, target_stop. Повторный вызов даёт то же.
func (r *runner) applyBlocks(s *summary.Summary) {
	r.hold.apply(s)
	r.searchApply(s)
	if r.rooms != nil {
		r.rooms.apply(s)
	}
	if reason, ok := strings.CutPrefix(r.haltedReason(), targetStop); ok {
		s.TargetStop = &summary.TargetStop{Reason: reason}
	}
}

// fit — JSON сводки не больше summary.MaxBytes. Сборщик мерил её без блоков applyBlocks и otlp: не поместились —
// сводка собирается грубее, а сами блоки остаются.
func (r *runner) fit(s *summary.Summary, stats []dispatch.StageStats, duration time.Duration) ([]byte, error) {
	limit, otlp := summary.MaxBytes, s.OTLP
	for {
		body, err := json.Marshal(s)
		if err != nil || len(body) <= summary.MaxBytes {
			return body, err
		}
		limit -= len(body) - summary.MaxBytes
		if s, _, err = r.col.BuildWithin(stats, duration, limit); err != nil {
			return nil, err
		}
		r.applyBlocks(s)
		s.OTLP = otlp
	}
}

// noSummary — сводка не собралась: прогон оборван.
func (r *runner) noSummary(err error) ([]byte, job.Outcome, string) {
	r.o.Logf("engine: summary: " + err.Error())
	return rolesSummary(nil, nil), job.Aborted, "summary: " + err.Error()
}

// stageIDAt — id ступени, идущей в момент at от начала нагрузки (для секундного бакета).
func (r *runner) stageIDAt(at time.Duration) string {
	if r.search != nil {
		r.hold.mu.Lock()
		id := r.search.StageAt(r.start.Add(at))
		r.hold.mu.Unlock()
		return id
	}
	stages := r.col.Stages()
	for i := len(stages) - 1; i >= 0; i-- {
		st := stages[i]
		if at >= st.Start && (st.Duration <= 0 || at < st.Start+st.Duration) {
			return st.ID
		}
	}
	if len(stages) > 0 {
		return stages[len(stages)-1].ID
	}
	return "default"
}

// publish отдаёт снимок секунды sec; без канала (тесты, офлайн) — ничего.
func (r *runner) publish(sec int, stopping bool, sample summary.SelfSample, seen *evidence) {
	if r.ctl.Publish == nil {
		return
	}
	sent, failed, p99 := r.col.Progress(sec, progressRecent)
	live := r.col.Live(sec, progressRecent)
	game := r.col.Game(sec, progressRecent)
	if game != nil {
		game.Rooms, game.Players = r.roomsLive.Load(), r.roomMembers.Load()
	}
	var second *job.Second
	if r.role != holdAlone {
		second = &job.Second{LatencyHist: r.col.TakeArrivals(), StageID: r.stageIDAt(time.Duration(max(sec-1, 0)) * time.Second),
			Health:             &job.Health{CPUPct: sample.CPUPct, RSSMB: sample.RSSMB, SchedP99Ms: sample.SchedP99Ms},
			DispatchDelayP99Ms: r.col.DispatchP99(sec - 1), Evidence: r.wireEvidence(seen)}
	}
	r.ctl.Publish(job.Snapshot{Schema: job.ProgressSchema, ElapsedS: sec, Iterations: r.iterations.Load(),
		InFlight: r.inFlight.Load(), Sent: sent, Failed: failed, P99Ms: p99, Stopping: stopping, Stages: r.liveStages(),
		TransactionsTotal: live.TransactionsTotal, Transactions: live.Transactions, Operations: live.Operations,
		RoomMembers: r.roomMembers.Load(), Game: game, MediaFailed: live.MediaFailed, QueueBuildup: r.hold.QueueBuildup(),
		Second: second})
}

// wireEvidence — замеры секунды для координатора; nil — полок в плане нет.
func (r *runner) wireEvidence(seen *evidence) json.RawMessage {
	if seen == nil {
		return nil
	}
	if r.search != nil && r.det.Reason() == stop.NoResponse {
		r.hold.mu.Lock()
		seen.Silent = search.StageID(r.search.Cur())
		r.hold.mu.Unlock()
	}
	r.hold.compact(seen.Stages)
	raw, err := json.Marshal(seen)
	if err != nil {
		r.o.Logf("engine: evidence: " + err.Error())
		return nil
	}
	return raw
}

// iterate — одна итерация тика: учёт тика, итерация интерпретатора, учёт завершения.
func (r *runner) iterate(ctx context.Context, sc *scenario, t dispatch.Tick) {
	n := r.inFlight.Add(1)
	defer r.inFlight.Add(-1)
	if !sc.background {
		r.changeLoadInFlight(1, time.Now())
		defer func() { r.changeLoadInFlight(-1, time.Now()) }()
	}
	r.col.RecordTick(time.Since(r.start), t.DispatchDelay, t.SlotWait, n)
	stage, ok := r.stageIndex[t.Stage]
	if !ok || sc.background {
		stage = -1
	} else {
		r.tel.Tick(t.Stage, t.DispatchDelay, t.SlotWait)
	}
	r.hold.tick(stage, t.Intended, t.DispatchDelay)
	num := r.iterations.Add(1) - 1
	ctx = r.stageContext(stage, ctx)
	if sc.roomSize > 0 {
		r.playRoom(ctx, sc, t, stage, num, nil)
		return
	}
	seed := fmt.Sprintf("%s:%s:%s:%d", r.traceSalt, r.plan.LoadPlanDigest, sc.id, num)
	sum := sha256.Sum256([]byte(seed))
	lease := sc.pool.Acquire()
	defer lease.Release()
	it := &iteration{r: r, sc: sc, stage: stage, intended: t.Intended, lease: lease, sent: map[*workflow.Response]sentInfo{}}
	copy(it.trace[:], sum[:16])
	it.sampled = r.tel.Sampled(it.trace)
	begin := time.Now()
	iterKey := t.Key
	if iterKey == "" {
		iterKey = fmt.Sprintf("tick:%d", t.Index)
	}
	_, err := sc.prog.Run(ctx, &workflow.Iteration{
		Iteration: num, IterationInInstance: r.seg.global(sc.count.Add(1) - 1), Phase: t.Stage, Unsampled: !it.sampled,
		TraceID: hex.EncodeToString(sum[:16]), TraceSeed: seed, SetupOutputs: r.setupOutputs,
		Sender: it, Recorder: it, IterationKey: iterKey, Voice: r.voiceHook(it),
		ShiftIntended: func(d time.Duration) {
			if d <= 0 {
				return
			}
			it.mu.Lock()
			it.intended = it.intended.Add(d)
			it.mu.Unlock()
		},
	})
	switch {
	case err != nil || ctx.Err() != nil:
		r.hold.lost(stage, t.Intended)
	case sc.background:
		r.col.RecordBackgroundIteration(sc.id)
	default:
		r.col.RecordIteration(stage)
		r.col.RecordWorkflow(sc.id, time.Since(r.start), time.Since(begin))
	}
}

// voiceHook открывает голосовую сессию шага: результат отдаётся workflow и пишется в voice/media сводки.
func (r *runner) voiceHook(it *iteration) func(ctx context.Context, step string, call *media.VoiceCall) media.VoiceResult {
	return func(ctx context.Context, step string, call *media.VoiceCall) media.VoiceResult {
		res := media.RunVoice(ctx, r.o.Voice, call, nil)
		res.Media.Step = step
		if res.Fail != "" && res.Media.Fail == "" {
			res.Media.Fail = res.Fail
		}
		if it.counted() {
			r.col.RecordMedia(it.stage, &res.Media)
		}
		return res
	}
}

// playRoom — итерация-комната: size участников, у каждого свои лиз, cookie, номер строки и место; первый провал
// отменяет остальных. Комната — одна итерация и одна транзакция; запросы и сессии — участников. live — комната
// поиска комнат (nil — обычная). true — комнату провалил участник (не отмена).
func (r *runner) playRoom(ctx context.Context, sc *scenario, t dispatch.Tick, stage int, num int64, live *liveRoom) bool {
	index := sc.rooms.Add(1) - 1
	rm := newRoom(ctx, roomID(r.traceSalt, sc.id, num), sc.barriers)
	rm.live, rm.col, rm.start = live, r.col, r.start
	var failed atomic.Bool
	defer rm.cancel(nil)
	r.roomMembers.Add(int64(sc.roomSize))
	defer r.roomMembers.Add(-int64(sc.roomSize))
	r.roomsLive.Add(1)
	defer r.roomsLive.Add(-1)
	r.col.RecordRoomMembers(r.roomMembers.Load())
	r.col.RecordRooms(time.Since(r.start), r.roomsLive.Load(), r.roomMembers.Load())
	begin := time.Now()
	var wg sync.WaitGroup
	for seat := range sc.roomSize {
		wg.Add(1)
		go func(seat int) {
			defer wg.Done()
			seed := fmt.Sprintf("%s:%s:%s:%d:%d", r.traceSalt, r.plan.LoadPlanDigest, sc.id, num, seat)
			sum := sha256.Sum256([]byte(seed))
			lease := sc.pool.Acquire()
			defer lease.Release()
			it := &iteration{r: r, sc: sc, stage: stage, intended: t.Intended, lease: lease, sent: map[*workflow.Response]sentInfo{},
				live: live}
			copy(it.trace[:], sum[:16])
			it.sampled = r.tel.Sampled(it.trace)
			iterKey := t.Key
			if iterKey == "" {
				iterKey = fmt.Sprintf("tick:%d", t.Index)
			}
			o, err := sc.prog.Run(rm.ctx, &workflow.Iteration{
				Iteration: num, IterationInInstance: r.seg.global(index)*int64(sc.roomSize) + int64(seat), Phase: t.Stage, Unsampled: !it.sampled,
				TraceID: hex.EncodeToString(sum[:16]), TraceSeed: seed, SetupOutputs: r.setupOutputs,
				Sender: it, Recorder: it, Room: member{room: rm, seat: seat}, IterationKey: iterKey, Voice: r.voiceHook(it),
				ShiftIntended: func(d time.Duration) {
					if d <= 0 {
						return
					}
					it.mu.Lock()
					it.intended = it.intended.Add(d)
					it.mu.Unlock()
				},
			})
			if (err != nil || o.Outcome != "completed") && rm.ctx.Err() == nil {
				// Первый провал места: остальные отменяются (cancelled — не провал и не таймаут цели).
				failed.Store(true)
				rm.cancel(errRoomCancelled)
			}
		}(seat)
	}
	wg.Wait()
	for range rm.waitedOut.Load() {
		// Истёкшее ожидание $room.steps — причина провала участника room_wait, а не провал запроса.
		r.col.RecordAborted(stage, -1, &session.WSResult{End: session.RoomWait}, nil, 0)
		if live != nil {
			live.record(true)
		}
	}
	switch {
	case ctx.Err() != nil:
		r.hold.lost(stage, t.Intended)
	default:
		r.col.RecordIteration(stage)
		r.col.RecordWorkflow(sc.id, time.Since(r.start), time.Since(begin))
	}
	return failed.Load()
}

// runSetup — setup один раз до нагрузки, вне сводки; провал обрывает прогон.
func (r *runner) runSetup(ctx context.Context) error {
	prog := r.engine.Setup()
	if prog == nil {
		return nil
	}
	o, it, err := r.runOnce(ctx, prog, "setup")
	if err != nil {
		r.setup = &summary.RoleResult{Step: new(string)}
		return fmt.Errorf("setup failed: %w", err)
	}
	if o.Outcome != "completed" {
		r.setup = &summary.RoleResult{Step: &o.BreakingStep, Status: it.status, OutputLimit: it.tooLarge}
		return fmt.Errorf("setup failed: %s at %s", o.Outcome, o.BreakingStep)
	}
	if missing := r.engine.MissingSetupOutput(o); missing != "" {
		r.setup = &summary.RoleResult{Step: new(string)}
		return fmt.Errorf("setup failed: %s was not produced: its step did not run", missing)
	}
	r.setup = &summary.RoleResult{OK: true}
	r.setupOutputs = map[string]map[string]any{}
	if o.Outputs == nil {
		return nil
	}
	for _, step := range o.Outputs.Keys {
		v, _ := o.Outputs.Get(step)
		outs := map[string]any{}
		if obj, ok := v.(*jsonv.Object); ok {
			for _, k := range obj.Keys {
				outs[k], _ = obj.Get(k)
			}
		}
		r.setupOutputs[step] = outs
	}
	return nil
}

// runTeardown — teardown после нагрузки, вне сводки; исход на прогон не влияет.
func (r *runner) runTeardown(ctx context.Context) {
	prog := r.engine.Teardown()
	if prog == nil {
		return
	}
	r.teardown = &summary.RoleResult{Step: new(string)}
	if ctx.Err() != nil {
		return
	}
	o, _, err := r.runOnce(ctx, prog, "teardown")
	switch {
	case err == nil && o.Outcome == "completed":
		r.teardown = &summary.RoleResult{OK: true}
	case err == nil:
		r.teardown.Step = &o.BreakingStep
		fallthrough
	default:
		r.o.Logf("engine: teardown did not complete")
	}
}

// runOnce — setup или teardown; it — её итерация: статус и output больше предела у последнего ответа (у провала —
// ответа шага, на котором он провалился).
func (r *runner) runOnce(ctx context.Context, prog *workflow.Program, role string) (workflow.Outcome, *iteration, error) {
	pool := httpc.NewPool(r.httpOpts)
	defer pool.Close()
	lease := pool.Acquire()
	defer lease.Release()
	seed := r.traceSalt + ":" + r.plan.LoadPlanDigest + ":" + role
	sum := sha256.Sum256([]byte(seed))
	it := &iteration{r: r, lease: lease, quiet: true}
	o, err := prog.Run(ctx, &workflow.Iteration{Role: role, TraceID: hex.EncodeToString(sum[:16]), TraceSeed: seed,
		SetupOutputs: r.setupOutputs, Sender: it, Recorder: it, Deadline: time.Now().Add(time.Minute)})
	return o, it, err
}

// merge складывает учёт диспетчера сценариев по ступеням в порядке r.stages.
func (r *runner) merge(results [][]dispatch.StageStats) []dispatch.StageStats {
	out := make([]dispatch.StageStats, len(r.stages))
	for i := range out {
		out[i].ID = r.stages[i].ID
	}
	for _, rs := range results {
		for k := range rs {
			st := &rs[k]
			i, ok := r.stageIndex[st.ID]
			if !ok {
				continue // фаза фонового workflow — не ступень
			}
			o := &out[i]
			o.Planned += st.Planned
			o.Sent += st.Sent
			o.UnsentDispatch += st.UnsentDispatch
			o.UnsentSlot += st.UnsentSlot
			o.DispatchDelay.Merge(&st.DispatchDelay)
			o.SlotWait.Merge(&st.SlotWait)
			o.LimitedByInFlight = o.LimitedByInFlight || st.LimitedByInFlight
		}
	}
	return out
}

// rolesSummary — сводка без измерений, только с итогами setup и teardown: Worker ждёт тело и у обрыва до нагрузки.
func rolesSummary(setup, teardown *summary.RoleResult) []byte {
	c := summary.New(summary.Config{})
	c.SetRoles(setup, teardown)
	_, b, err := c.Build(nil, 0)
	if err != nil {
		return []byte(`{}`)
	}
	return b
}
