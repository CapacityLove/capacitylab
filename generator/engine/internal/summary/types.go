package summary

// Типы JSON `capacitylab.summary/2` (схема — shared/analysis/summary.ts). `seconds`, `invalid_seconds` и `unreliable`
// ступени схема TS не знает и отбрасывает: вердикт считает недостоверные секунды по таймлайну, а эти поля читает
// отметка прогона в OTLP (telemetry/mark.go).

// Summary — сводка прогона движка.
type Summary struct {
	Schema             string            `json:"schema"`
	Precision          string            `json:"precision"`
	Requests           int64             `json:"requests"`
	FailedRate         float64           `json:"failed_rate"`
	RPSActual          float64           `json:"rps_actual"`
	DurationS          float64           `json:"duration_s"`
	LatencyMs          Latency           `json:"latency_ms"`
	Statuses           map[string]int64  `json:"statuses"`
	BusinessOperations *int64            `json:"business_operations,omitempty"`
	Failures           []StepFailures    `json:"failures,omitempty"`
	SloStop            *SloStop          `json:"slo_stop,omitempty"`
	TargetStop         *TargetStop       `json:"target_stop,omitempty"`
	Planned            *int64            `json:"planned,omitempty"`
	UnsentDispatch     int64             `json:"unsent_dispatch"`
	UnsentSlot         int64             `json:"unsent_slot"`
	LatencyHist        *Hist             `json:"latency_hist,omitempty"`
	ErrLatencyHist     *Hist             `json:"err_latency_hist,omitempty"`
	TimingMs           *Timing           `json:"timing_ms,omitempty"`
	TimingHist         *TimingHist       `json:"timing_hist,omitempty"`
	NewConns           *int64            `json:"new_conns,omitempty"`
	BytesIn            int64             `json:"bytes_in,omitempty"`
	Stages             []StageSummary    `json:"stages,omitempty"`
	Operations         []Operation       `json:"operations,omitempty"`
	Timeline           []TimelinePoint   `json:"timeline,omitempty"`
	TimelineSeries     *TimelineSeries   `json:"timeline_series,omitempty"`
	Generator          *GeneratorHealth  `json:"generator,omitempty"`
	Exemplars          []Exemplar        `json:"exemplars,omitempty"`
	CapabilitiesUsed   []string          `json:"capabilities_used,omitempty"`
	Workflows          []WorkflowLatency `json:"workflows,omitempty"`

	Stream               *StreamSummary    `json:"stream,omitempty"`
	Websocket            *WebsocketSummary `json:"websocket,omitempty"`
	Media                *MediaSummary     `json:"media,omitempty"`
	Voice                *VoiceSummary     `json:"voice,omitempty"`
	RoomMembersMax       *int64            `json:"room_members_max,omitempty"`
	CacheHits            []CacheHits       `json:"cache_hits,omitempty"`
	Setup                *RoleResult       `json:"setup,omitempty"`
	Teardown             *RoleResult       `json:"teardown,omitempty"`
	BackgroundIterations *int64            `json:"background_iterations,omitempty"`
	Background           []Background      `json:"background,omitempty"`
	SoakQuarters         []SoakQuarter     `json:"soak_quarters,omitempty"`
	Search               *Search           `json:"search,omitempty"`
	OTLP                 *OTLP             `json:"otlp,omitempty"`
}

// OTLP — живой экспорт клиенту (internal/telemetry): точки метрик и span, ушедшие и отброшенные, последняя ошибка
// (без значений заголовков).
type OTLP struct {
	Exported  OTLPCounts `json:"exported"`
	Dropped   OTLPCounts `json:"dropped"`
	LastError string     `json:"last_error,omitempty"`
}

// OTLPCounts — точки метрик и span; Seconds — непустые секунды (окна) метрик, ушедшие или потерянные целиком: при
// молчащем приёмнике потеря видна в секундах прогона, а не только в точках.
type OTLPCounts struct {
	Points  int64 `json:"points"`
	Spans   int64 `json:"spans"`
	Seconds int64 `json:"seconds"`
}

// Search — поиск ёмкости: диапазон и точность, граница last_pass … first_fail (it/s; нет — такой ступени не было),
// почему поиск кончился (internal/search, End*) и решение после каждой ступени.
type Search struct {
	From      float64          `json:"from"`
	To        float64          `json:"to"`
	Precision float64          `json:"precision"`
	LastPass  *float64         `json:"last_pass,omitempty"`
	FirstFail *float64         `json:"first_fail,omitempty"`
	End       string           `json:"end"`
	Decisions []SearchDecision `json:"decisions"`
	// Unit — "rooms" у поиска комнат (room-search): from, to, last_pass, first_fail и уровни решений — комнаты; нет — it/s.
	Unit string `json:"unit,omitempty"`
	// UnitNames — как назвать комнату поиска (из плана): «holds 6 games at once»; нет — room/rooms.
	UnitNames *UnitNames `json:"unit_names,omitempty"`
}

// UnitNames — название единицы поиска комнат в единственном и множественном числе.
type UnitNames struct {
	One  string `json:"one"`
	Many string `json:"many"`
}

// RoomStage — то, по чему судилась ступень поиска комнат (shared/analysis/verdict.ts повторяет вердикт): ответы на ходы после
// рассадки (гистограмма, µs) и неотвеченные ходы, выборка errors (ответы HTTP и сессии участников), сыгранные и павшие
// после рассадки комнаты, момент рассадки от начала ступени (нет — не рассажена).
type RoomStage struct {
	ReplyHist   *Hist    `json:"reply_hist,omitempty"`
	Unanswered  int64    `json:"unanswered"`
	Requests    int64    `json:"requests"`
	Failed      int64    `json:"failed"`
	RoomsPlayed int64    `json:"rooms_played"`
	RoomsFailed int64    `json:"rooms_failed"`
	SeatedS     *float64 `json:"seated_s,omitempty"`
}

// SearchDecision — ступень поиска: начало от старта нагрузки (между ступенями бывают паузы), частота, исход для
// поиска и следующая частота (нет — поиск кончился) с паузой перед ней.
type SearchDecision struct {
	Stage           string   `json:"stage"`
	StartS          float64  `json:"start_s"`
	RPS             float64  `json:"rps,omitempty"`
	Outcome         string   `json:"outcome"`
	NextRPS         *float64 `json:"next_rps,omitempty"`
	PauseS          float64  `json:"pause_s,omitempty"`
	RecoveryTimeout bool     `json:"recovery_timeout,omitempty"`
	// Level и NextLevel — комнат на ступени и на следующей (поиск комнат, вместо rps и next_rps); Judged — её выборка.
	Level     int64      `json:"level,omitempty"`
	NextLevel *int64     `json:"next_level,omitempty"`
	Judged    *RoomStage `json:"judged,omitempty"`
}

// Latency — время ответа за прогон, мс.
type Latency struct {
	Avg float64 `json:"avg"`
	Min float64 `json:"min"`
	Med float64 `json:"med"`
	P90 float64 `json:"p90"`
	P95 float64 `json:"p95"`
	P99 float64 `json:"p99"`
	Max float64 `json:"max"`
}

// Triple — med, p95, p99, мс.
type Triple struct {
	Med float64 `json:"med"`
	P95 float64 `json:"p95"`
	P99 float64 `json:"p99"`
}

// MedP95 — med и p95, мс.
type MedP95 struct {
	Med float64 `json:"med"`
	P95 float64 `json:"p95"`
}

// Timing — разбивка времени (p50/p95 каждой части), мс. dns/connect/tls/dial опускаются при new_conns == 0.
type Timing struct {
	DNS     *MedP95 `json:"dns,omitempty"`
	Connect *MedP95 `json:"connect,omitempty"`
	TLS     *MedP95 `json:"tls,omitempty"`
	Dial    *MedP95 `json:"dial,omitempty"`
	Wait    MedP95  `json:"wait"`
	Receive MedP95  `json:"receive"`
}

// TimingHist — компактные гистограммы фаз (scale 3) для точной склейки регионов.
type TimingHist struct {
	Dial    *Hist `json:"dial,omitempty"`
	Wait    *Hist `json:"wait,omitempty"`
	Receive *Hist `json:"receive,omitempty"`
}

// StageSummary — итог ступени.
type StageSummary struct {
	ID                 string  `json:"id"`
	DurationS          float64 `json:"duration_s"`
	StartRPS           float64 `json:"start_rps"`
	TargetRPS          float64 `json:"target_rps"`
	Requests           int64   `json:"requests"`
	BusinessOperations int64   `json:"business_operations"`
	FailedRate         float64 `json:"failed_rate"`
	LatencyMs          Triple  `json:"latency_ms"`
	// Share — доля плана, которую покрывают числа ступени (ставит Worker при склейке регионов; движок — нет).
	Share              *float64    `json:"share,omitempty"`
	LatencyHist        *Hist       `json:"latency_hist,omitempty"`
	ErrLatencyHist     *Hist       `json:"err_latency_hist,omitempty"`
	TimingHist         *TimingHist `json:"timing_hist,omitempty"`
	NewConns           *int64      `json:"new_conns,omitempty"`
	BytesIn            int64       `json:"bytes_in,omitempty"`
	Planned            *int64      `json:"planned,omitempty"`
	UnsentDispatch     *int64      `json:"unsent_dispatch,omitempty"`
	UnsentSlot         *int64      `json:"unsent_slot,omitempty"`
	DispatchDelayP99Ms *float64    `json:"dispatch_delay_p99_ms,omitempty"`
	SlotWaitP99Ms      *float64    `json:"slot_wait_p99_ms,omitempty"`
	Steps              []StageStep `json:"steps,omitempty"`
	TimingMs           *Timing     `json:"timing_ms,omitempty"`
	Seconds            int64       `json:"seconds"`
	InvalidSeconds     int64       `json:"invalid_seconds"`
	// LatenessMs — опоздание самого генератора на ступени: наибольший p99 планировщика или задержки отправки среди
	// её недостоверных секунд; нет — недостоверных секунд не было.
	LatenessMs *float64 `json:"lateness_ms,omitempty"`
	Unreliable bool     `json:"unreliable"`

	Stream    *StreamSummary    `json:"stream,omitempty"`
	Websocket *WebsocketSummary `json:"websocket,omitempty"`
	Media     *MediaSummary     `json:"media,omitempty"`
	Voice     *VoiceSummary     `json:"voice,omitempty"`
	// AdaptiveHold — как закрылась ступень нужной длины; DurationS — её фактическая длина.
	AdaptiveHold *StageHold `json:"adaptive_hold,omitempty"`
}

// StageHold — итог ступени нужной длины: End — pass (стабильный pass с hold.min), fail (сразу), not_delivered,
// unstable (pass без стабильности к hold.max: «не определено»), hold_max (дошла до верхней границы), stopped
// (прогон остановлен раньше).
type StageHold struct {
	End            string  `json:"end"`
	MinS           float64 `json:"min_s"`
	MaxS           float64 `json:"max_s"`
	UnstableReason string  `json:"unstable_reason,omitempty"`
}

// StageStep — шаг внутри ступени.
type StageStep struct {
	Operation    string         `json:"operation"`
	Requests     int64          `json:"requests"`
	Failed       int64          `json:"failed"`
	LatencyMs    MedP95         `json:"latency_ms"`
	LatencyHist  *Hist          `json:"latency_hist,omitempty"`
	IntendedHist *Hist          `json:"intended_hist,omitempty"`
	BytesIn      int64          `json:"bytes_in,omitempty"`
	Stream       *StreamSummary `json:"stream,omitempty"`
	Websocket    *StepReplies   `json:"websocket,omitempty"`
	Voice        *VoiceSummary  `json:"voice,omitempty"`
}

// StepReplies — ответы на сообщения WebSocket шага внутри ступени: по ним вердикт судит reply_pXX с operations.
type StepReplies struct {
	ReplyHist        *Hist `json:"reply_hist,omitempty"`
	AnswerUnanswered int64 `json:"answer_unanswered,omitempty"`
}

// Operation — шаг за прогон.
type Operation struct {
	Operation      string         `json:"operation"`
	Method         string         `json:"method"`
	Path           string         `json:"path"`
	Requests       int64          `json:"requests"`
	LatencyMs      Triple         `json:"latency_ms"`
	LatencyHist    *Hist          `json:"latency_hist,omitempty"`
	IntendedHist   *Hist          `json:"intended_hist,omitempty"`
	ErrLatencyHist *Hist          `json:"err_latency_hist,omitempty"`
	TimingMs       *Timing        `json:"timing_ms,omitempty"`
	TimingHist     *TimingHist    `json:"timing_hist,omitempty"`
	NewConns       *int64         `json:"new_conns,omitempty"`
	BytesIn        int64          `json:"bytes_in,omitempty"`
	Stream         *StreamSummary `json:"stream,omitempty"`
	Voice          *VoiceSummary  `json:"voice,omitempty"`
}

// StepFailures — неуспешные ответы шага по причинам.
type StepFailures struct {
	Operation string           `json:"operation"`
	Method    string           `json:"method"`
	Path      string           `json:"path"`
	Requests  int64            `json:"requests"`
	Failed    int64            `json:"failed"`
	Reasons   map[string]int64 `json:"reasons"`
	// OutputLimit — самый большой output шага, не влезший в предел (причина check или stream_output_limit).
	OutputLimit *OutputLimit `json:"output_limit,omitempty"`
}

// OutputLimit — output шага больше предела, в байтах UTF-8 его JSON (строка — без кавычек).
type OutputLimit struct {
	Step   string `json:"step"`
	Output string `json:"output"`
	Bytes  int    `json:"bytes"`
	Limit  int    `json:"limit"`
}

// TargetStop — движок перестал нагружать цель (internal/stop): reason — no_response или certificate.
type TargetStop struct {
	Reason string `json:"reason"`
}

// SloStop — прогон остановился по SLO.
type SloStop struct {
	StageID  string   `json:"stage_id,omitempty"`
	Breached []string `json:"breached"`
}

// TimelinePoint — интервал таймлайна.
type TimelinePoint struct {
	TS                 float64  `json:"t_s"`
	Seconds            float64  `json:"seconds"`
	Sent               int64    `json:"sent"`
	Failed             int64    `json:"failed"`
	RPS                float64  `json:"rps"`
	MedMs              float64  `json:"med_ms"`
	P99Ms              float64  `json:"p99_ms"`
	InFlight           int64    `json:"in_flight"`
	InFlightAvg        *float64 `json:"in_flight_avg,omitempty"`
	DispatchDelayP99Ms *float64 `json:"dispatch_delay_p99_ms,omitempty"`
	SlotWaitP99Ms      *float64 `json:"slot_wait_p99_ms,omitempty"`
	InvalidSeconds     *int64   `json:"invalid_seconds,omitempty"`
	LatencyHist        *Hist    `json:"latency_hist,omitempty"`
	// Ряды (live-series) по спискам TimelineSeries: итерации, запросы, ошибки и p95 операций в точке.
	TxTotal  *int64    `json:"tx_total,omitempty"`
	Tx       []int64   `json:"tx,omitempty"`
	OpSent   []int64   `json:"op_sent,omitempty"`
	OpFailed []int64   `json:"op_failed,omitempty"`
	OpP95Ms  []float64 `json:"op_p95_ms,omitempty"`
	// Ряды игры (game-series): комнат и участников в игре (наибольшее), ходов и сообщений, p95 ответа на ход — общий
	// и по TimelineSeries.Moves.
	Rooms      *int64    `json:"rooms,omitempty"`
	Players    *int64    `json:"players,omitempty"`
	MovesSent  *int64    `json:"moves_sent,omitempty"`
	Messages   *int64    `json:"messages,omitempty"`
	ReplyP95Ms *float64  `json:"reply_p95_ms,omitempty"`
	MoveP95Ms  []float64 `json:"move_p95_ms,omitempty"`
}

// TimelineSeries — списки рядов точек timeline: транзакции и операции, как в снимке хода.
type TimelineSeries struct {
	Workflows  []string `json:"workflows"`
	Operations []string `json:"operations"`
	Moves      []string `json:"moves,omitempty"` // ходы с именем рядов игры
}

// GeneratorHealth — самоконтроль за прогон.
type GeneratorHealth struct {
	LagP99Ms       float64 `json:"lag_p99_ms"`
	SchedP99MaxMs  float64 `json:"sched_p99_max_ms"`
	CPUPctMax      float64 `json:"cpu_pct_max"`
	RSSMaxMB       float64 `json:"rss_max_mb"`
	InvalidSeconds int64   `json:"invalid_seconds"`
}

// Exemplar — пример запроса.
type Exemplar struct {
	Kind      string          `json:"kind"`
	Operation string          `json:"operation"`
	StageID   string          `json:"stage_id,omitempty"`
	AtS       float64         `json:"at_s"`
	Status    int             `json:"status"`
	Ms        float64         `json:"ms"`
	TraceID   string          `json:"trace_id"`
	Sampled   bool            `json:"sampled"`
	TimingMs  *ExemplarTiming `json:"timing_ms,omitempty"`
}

// ExemplarTiming — разбивка времени примера, мс; нулевые части опущены.
type ExemplarTiming struct {
	DNS     *float64 `json:"dns,omitempty"`
	Connect *float64 `json:"connect,omitempty"`
	TLS     *float64 `json:"tls,omitempty"`
	Wait    *float64 `json:"wait,omitempty"`
	Receive *float64 `json:"receive,omitempty"`
}
