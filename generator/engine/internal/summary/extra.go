package summary

import (
	"slices"
	"sort"
	"strings"
	"time"

	"capacitylab.dev/engine/internal/histogram"
	"capacitylab.dev/engine/internal/session"
)

// Блоки сводки сверх времени ответа (задача 14): потоки SSE и сессии WebSocket по прогону и ступеням,
// ответы из кеша по шагам, фоновые workflow, четверти soak, итог setup и teardown (формат — shared/analysis/summary.ts).

// BrokenTriple — полоса длительностей оборванных (broken) потоков (p10, med, p90), мс.
type BrokenTriple struct {
	P10 float64 `json:"p10"`
	Med float64 `json:"med"`
	P90 float64 `json:"p90"`
}

// StreamSummary — `stream` сводки, ступени, шага за прогон и шага внутри ступени.
type StreamSummary struct {
	Requests       int64            `json:"requests"`
	Events         int64            `json:"events"`
	OutputTokens   int64            `json:"output_tokens"`
	InputTokens    *int64           `json:"input_tokens,omitempty"`
	ToolCalls      int64            `json:"tool_calls"`
	ITLMs          *Triple          `json:"itl_ms,omitempty"`
	ITLGaps        *int64           `json:"itl_gaps,omitempty"`
	TPOTMs         *Triple          `json:"tpot_ms,omitempty"`
	TPOTHist       *Hist            `json:"tpot_hist,omitempty"`
	NoTPOT         *int64           `json:"no_tpot,omitempty"`
	Finish         map[string]int64 `json:"finish,omitempty"`
	CostMicros     *int64           `json:"cost_micros,omitempty"`
	PricedStreams  *int64           `json:"priced_streams,omitempty"`
	NoCost         *int64           `json:"no_cost,omitempty"`
	FirstEventMs   Triple           `json:"first_event_ms"`
	FirstEventHist *Hist            `json:"first_event_hist,omitempty"`
	NoFirstEvent   *int64           `json:"no_first_event,omitempty"`
	FirstTextMs    Triple           `json:"first_text_ms"`
	FirstTextHist  *Hist            `json:"first_text_hist,omitempty"`
	NoFirstText    *int64           `json:"no_first_text,omitempty"`
	FirstToolMs    *Triple          `json:"first_tool_ms,omitempty"`
	FirstToolHist  *Hist            `json:"first_tool_hist,omitempty"`
	NoFirstTool    *int64           `json:"no_first_tool,omitempty"`
	DurationMs     AvgMedP95        `json:"duration_ms"`
	// Endings — потоки по тому, как кончились (done, held, timeout, broken, error, aborted). aborted — открытые
	// в момент остановки прогона: в requests и времени их нет.
	Endings map[string]int64 `json:"endings,omitempty"`
	// Tally — входящих событий по условиям `tally` потокового шага, по именам.
	Tally map[string]int64 `json:"tally,omitempty"`
	// Reconnects / ReconnectFailed — попытки переподключения GET SSE (sse-reconnect-and-transport).
	Reconnects      int64 `json:"reconnects,omitempty"`
	ReconnectFailed int64 `json:"reconnect_failed,omitempty"`
	// HTTP1Streams / HTTP2Streams — протокол исходного ответа по не-aborted потокам.
	HTTP1Streams    int64 `json:"http1_streams,omitempty"`
	HTTP2Streams    int64 `json:"http2_streams,omitempty"`
	BufferedStreams int64 `json:"buffered_streams,omitempty"`
	// Метаданные шага для диагностики прокси в отчёте (operations[].stream и единый summary.stream).
	RequestedTransport string        `json:"requested_transport,omitempty"`
	HoldMs             int64         `json:"hold_ms,omitempty"`
	BrokenDurationMs   *BrokenTriple `json:"broken_duration_ms,omitempty"`
	BrokenDurationHist *Hist         `json:"broken_duration_hist,omitempty"`
	// Двухканальный SSE (sse-two-channel): задержка и неотвеченные ответы на commands[].send + именованные ходы.
	ReplyMs         *Triple                 `json:"reply_ms,omitempty"`
	ReplyHist       *Hist                   `json:"reply_hist,omitempty"`
	ReplyUnanswered *int64                  `json:"reply_unanswered,omitempty"`
	Moves           map[string]*MoveSummary `json:"moves,omitempty"`
}

// WebsocketSummary — `websocket` сводки и ступени.
type WebsocketSummary struct {
	Sessions  int64     `json:"sessions"`
	Dropped   int64     `json:"dropped"`
	Messages  int64     `json:"messages"`
	ConnectMs Triple    `json:"connect_ms"`
	ReplyMs   Triple    `json:"reply_ms"`
	SessionMs AvgMedP95 `json:"session_ms"`
	// Endings — сессии по тому, как кончились (done, closed_early, timeout, refused, aborted). aborted — открытые
	// в момент остановки прогона: в sessions и времени их нет.
	Endings map[string]int64 `json:"endings,omitempty"`
	// Undecoded — кадров, которые кодек не раскодировал; AnswerSkipped — ответов, значение которых не вычислилось;
	// AnswerUnanswered — измеряемых ответов без ответа сервера в срок; Tally — входящих кадров по условиям `tally`.
	Undecoded        int64            `json:"undecoded,omitempty"`
	AnswerSkipped    int64            `json:"answer_skipped,omitempty"`
	AnswerUnanswered int64            `json:"answer_unanswered,omitempty"`
	Tally            map[string]int64 `json:"tally,omitempty"`
	// ReplyHist — ответы на сообщения (µs) ступени или прогона: по ней и answer_unanswered вердикт судит reply_pXX.
	ReplyHist *Hist `json:"reply_hist,omitempty"`
	// Moves — ходы с именем (ws-named-moves) по имени.
	Moves map[string]*MoveSummary `json:"moves,omitempty"`
}

// MoveSummary — ход с именем: шаг, отправлено с ожиданием ответа, ответов, без ответа в срок, время ответа и гистограмма (µs).
type MoveSummary struct {
	Step       string `json:"step"`
	Sent       int64  `json:"sent"`
	Replies    int64  `json:"replies"`
	Unanswered int64  `json:"unanswered"`
	ReplyMs    Triple `json:"reply_ms"`
	ReplyHist  *Hist  `json:"reply_hist,omitempty"`
}

// AvgMedP95 — среднее, медиана и p95, мс.
type AvgMedP95 struct {
	Avg float64 `json:"avg"`
	Med float64 `json:"med"`
	P95 float64 `json:"p95"`
}

// CacheMiss — Request.Cache ответа, который прошёл через кеш, но пришёл от источника.
const CacheMiss = "miss"

// maxCacheRows — строк cache_hits не больше предела схемы Worker (StepCacheHits); первыми выпадают нулевые.
const maxCacheRows = 64

// CacheHits — ответы шага, которые отдал кеш, по источнику (`cache_hits`). Hits 0 — признаки кеша были, попаданий
// нет; шаг без признаков кеша строки не получает.
type CacheHits struct {
	Operation string           `json:"operation"`
	Method    string           `json:"method"`
	Path      string           `json:"path"`
	Requests  int64            `json:"requests"`
	Hits      int64            `json:"hits"`
	Sources   map[string]int64 `json:"sources"`
}

// Background — фоновый workflow: его запросы не входят в показатели нагрузки.
type Background struct {
	Workflow   string  `json:"workflow"`
	Iterations int64   `json:"iterations"`
	Requests   int64   `json:"requests"`
	FailedRate float64 `json:"failed_rate"`
	LatencyMs  Triple  `json:"latency_ms"`
}

// WorkflowLatency — длительность итераций одного нагрузочного workflow (`workflows`).
type WorkflowLatency struct {
	Workflow     string `json:"workflow"`
	Iterations   int64  `json:"iterations"`
	DurationMs   Triple `json:"duration_ms"`
	DurationHist *Hist  `json:"duration_hist,omitempty"`
}

// maxWorkflowRows — предел строк `workflows` (BREAKDOWN_MAX_ROWS харнесса).
const maxWorkflowRows = 64

// submetricValue — id, допустимый в `workflows` сводки (SUBMETRIC_VALUE): другие туда не попадают.
func submetricValue(id string) bool {
	if len(id) == 0 || len(id) > maxNameLen {
		return false
	}
	for _, ch := range []byte(id) {
		if !(ch >= 'A' && ch <= 'Z' || ch >= 'a' && ch <= 'z' || ch >= '0' && ch <= '9' || ch == '_' || ch == '.' || ch == '-') {
			return false
		}
	}
	return true
}

// SoakQuarter — четверть длинного прогона (q1..q4).
type SoakQuarter struct {
	Quarter     string  `json:"quarter"`
	Requests    int64   `json:"requests"`
	FailedRate  float64 `json:"failed_rate"`
	LatencyMs   Triple  `json:"latency_ms"`
	LatencyHist *Hist   `json:"latency_hist,omitempty"`
}

// RoleResult — итог setup или teardown (без outputs: в них могут быть данные цели).
type RoleResult struct {
	OK     bool    `json:"ok"`
	Step   *string `json:"step,omitempty"`
	Status int     `json:"status,omitempty"`
	// OutputLimit — setup провалился на output больше предела.
	OutputLimit *OutputLimit `json:"output_limit,omitempty"`
}

// SoakMinSeconds — от такой длины единственной ступени прогон делится на четверти (SOAK_MIN_SECONDS).
const SoakMinSeconds = 600

// endings — счётчики по исходу сессии или потока.
type endings map[string]int64

func (e *endings) add(end string) {
	if end == "" {
		return
	}
	if *e == nil {
		*e = endings{}
	}
	(*e)[end]++
}

type streamStat struct {
	requests, events, tokens, noFirst   int64
	toolCalls, noFirstText, noFirstTool int64
	inputTokens                         int64
	hasInput                            bool
	reconnects, reconnectFailed         int64
	http1, http2, buffered              int64
	hasReply                            bool
	replyUnanswered                     int64
	first, firstText, firstTool         histogram.Histogram
	duration, broken, reply             histogram.Histogram
	itl, tpot                           histogram.Histogram
	itlGaps, noTpot                     int64
	finish                              map[string]int64
	hasPricing                          bool
	costMicros, pricedStreams, noCost   int64
	endings                             endings
	tally                               map[string]int64
	moves                               map[string]*moveStat
	// Метаданные: seenMeta / uniform для корректного заполнения summary.stream при нескольких шагах.
	seenMeta          bool
	holdMs            int64
	holdMixed         bool
	reqTransport      string
	reqTransportMixed bool
}

func (s *streamStat) addTally(t map[string]int64) {
	for name, n := range t {
		if s.tally == nil {
			s.tally = map[string]int64{}
		}
		s.tally[name] += n
	}
}

func (s *streamStat) addFinish(finish string) {
	if finish == "" {
		return
	}
	if s.finish == nil {
		s.finish = map[string]int64{}
	}
	s.finish[finish]++
	if len(s.finish) > 16 {
		s.finish = foldFinish(s.finish)
	}
}

// foldFinish — детерминированно оставляет other + 15 самых частых ключей (при равенстве — лексикографически меньший).
func foldFinish(in map[string]int64) map[string]int64 {
	if len(in) <= 16 {
		return in
	}
	type pair struct {
		key string
		n   int64
	}
	list := make([]pair, 0, len(in))
	var other int64
	for k, n := range in {
		if k == "other" {
			other += n
			continue
		}
		list = append(list, pair{k, n})
	}
	slices.SortFunc(list, func(a, b pair) int {
		if a.n != b.n {
			if a.n > b.n {
				return -1
			}
			return 1
		}
		return strings.Compare(a.key, b.key)
	})
	out := map[string]int64{"other": other}
	for i := 0; i < len(list); i++ {
		if i < 15 {
			out[list[i].key] = list[i].n
		} else {
			out["other"] += list[i].n
		}
	}
	if out["other"] == 0 {
		delete(out, "other")
	}
	return out
}

func (s *streamStat) observeMeta(r *session.StreamResult) {
	if !s.seenMeta {
		s.seenMeta = true
		s.holdMs = r.HoldMs
		s.reqTransport = r.RequestedTransport
		return
	}
	if s.holdMs != r.HoldMs {
		s.holdMixed = true
	}
	if s.reqTransport != r.RequestedTransport {
		s.reqTransportMixed = true
	}
}

// received — что поток принёс до своего конца; missing — чего он не дождался, считать пропуском.
func (s *streamStat) received(r *session.StreamResult, missing bool) {
	s.endings.add(r.End)
	s.addTally(r.Tally)
	s.reconnects += r.Reconnects
	s.reconnectFailed += r.ReconnectFailed
	if r.HasReplySpec || len(r.Replies) > 0 || r.ReplyUnanswered > 0 {
		s.hasReply = true
	}
	s.replyUnanswered += r.ReplyUnanswered
	for _, rd := range r.Replies {
		s.reply.Record(histogram.Micros(rd))
	}
	addMovesMap(&s.moves, r.Step, r.Moves)
	if r.HasInputTokens {
		s.inputTokens += r.InputTokens
		s.hasInput = true
	}
	if r.HasFirst {
		s.first.Record(histogram.Micros(r.FirstEvent))
	} else if missing {
		s.noFirst++
	}
	if r.HasFirstText {
		s.firstText.Record(histogram.Micros(r.FirstText))
	} else if missing {
		s.noFirstText++
	}
	s.toolCalls += r.ToolCalls
	if r.ToolCalls == 0 && missing {
		s.noFirstTool++
	}
	if r.ToolCalls > 0 && r.HasFirstTool {
		s.firstTool.Record(histogram.Micros(r.FirstTool))
	}
}

func (s *streamStat) add(r *session.StreamResult, d time.Duration) {
	s.received(r, true)
	s.requests++
	s.events += r.Events
	if r.Tokens > 0 {
		s.tokens += r.Tokens
	}
	if r.ProtoMajor >= 2 {
		s.http2++
	} else if r.ProtoMajor == 1 {
		s.http1++
	}
	if r.Buffered {
		s.buffered++
	}
	if r.End == session.Broken {
		s.broken.Record(histogram.Micros(d))
	}
	s.observeMeta(r)
	s.duration.Record(histogram.Micros(d))
	if r.ITLGaps > 0 {
		s.itl.Merge(&r.ITL)
		s.itlGaps += r.ITLGaps
	}
	if r.HasTPOT {
		s.tpot.Record(histogram.Micros(r.TPOT))
	}
	if r.NoTPOT {
		s.noTpot++
	}
	if r.Finish != "" {
		s.addFinish(r.Finish)
	}
	if r.HasPricing {
		s.hasPricing = true
		if r.HasCost {
			s.costMicros += r.CostMicros
			s.pricedStreams++
		} else if r.NoCost {
			s.noCost++
		}
	}
}

func (s *streamStat) build(scale int) *StreamSummary {
	if s.requests == 0 && len(s.endings) == 0 && s.first.Count == 0 && s.noFirst == 0 {
		return nil
	}
	out := &StreamSummary{
		Requests:        s.requests,
		Events:          s.events,
		OutputTokens:    s.tokens,
		FirstEventMs:    triple(&s.first),
		FirstEventHist:  encode(&s.first, scale),
		NoFirstEvent:    ptr(s.noFirst),
		FirstTextMs:     triple(&s.firstText),
		FirstTextHist:   encode(&s.firstText, scale),
		NoFirstText:     ptr(s.noFirstText),
		NoFirstTool:     ptr(s.noFirstTool),
		ToolCalls:       s.toolCalls,
		DurationMs:      avgMedP95(&s.duration),
		Endings:         s.endings,
		Tally:           s.tally,
		Reconnects:      s.reconnects,
		ReconnectFailed: s.reconnectFailed,
		HTTP1Streams:    s.http1,
		HTTP2Streams:    s.http2,
		BufferedStreams: s.buffered,
		NoTPOT:          ptr(s.noTpot),
	}
	if s.itlGaps > 0 {
		out.ITLMs = ptr(triple(&s.itl))
		out.ITLGaps = ptr(s.itlGaps)
	}
	if s.tpot.Count > 0 {
		out.TPOTMs = ptr(triple(&s.tpot))
		out.TPOTHist = encode(&s.tpot, scale)
	}
	if len(s.finish) > 0 {
		fin := make(map[string]int64, len(s.finish))
		for k, v := range s.finish {
			fin[k] = v
		}
		out.Finish = fin
	}
	if s.hasPricing {
		out.CostMicros = ptr(s.costMicros)
		out.PricedStreams = ptr(s.pricedStreams)
		out.NoCost = ptr(s.noCost)
	}
	if s.firstTool.Count > 0 {
		t := triple(&s.firstTool)
		out.FirstToolMs = &t
		out.FirstToolHist = encode(&s.firstTool, scale)
	}
	if s.hasInput {
		out.InputTokens = ptr(s.inputTokens)
	}
	if s.hasReply {
		out.ReplyMs = ptr(triple(&s.reply))
		out.ReplyUnanswered = ptr(s.replyUnanswered)
		out.ReplyHist = encode(&s.reply, scale)
	}
	return out
}

// buildOp — поток шага за прогон: метаданные для диагностики прокси и время обрывов, но без гистограммы tpot
// (она у прогона и ступеней).
func (s *streamStat) buildOp(scale int) *StreamSummary {
	out := s.build(scale)
	if out == nil {
		return nil
	}
	out.TPOTHist = nil
	s.addMeta(out)
	s.addBroken(out)
	if s.endings[session.Broken] >= 1 && s.broken.Count > 0 {
		out.BrokenDurationHist = encode(&s.broken, scale)
	}
	return out
}

// addMeta — транспорт и hold, если у всех потоков они одни.
func (s *streamStat) addMeta(out *StreamSummary) {
	if !s.reqTransportMixed && s.reqTransport != "" {
		out.RequestedTransport = s.reqTransport
	}
	if !s.holdMixed && s.holdMs > 0 {
		out.HoldMs = s.holdMs
	}
}

// addBroken — через сколько рвутся потоки; меньше пяти обрывов — не показатель.
func (s *streamStat) addBroken(out *StreamSummary) {
	if s.endings[session.Broken] >= 5 && s.broken.Count > 0 {
		out.BrokenDurationMs = &BrokenTriple{
			P10: quantileMs(&s.broken, 0.10),
			Med: quantileMs(&s.broken, 0.50),
			P90: quantileMs(&s.broken, 0.90),
		}
	}
}

type wsStat struct {
	sessions, dropped, messages    int64
	undecoded, skipped, unanswered int64
	tally                          map[string]int64
	connect, reply, session        histogram.Histogram
	endings                        endings
	moves                          map[string]*moveStat
}

type moveStat struct {
	step             string
	sent, unanswered int64
	reply            histogram.Histogram
}

func addMovesMap(dst *map[string]*moveStat, step string, moves map[string]*session.Move) {
	for name, m := range moves {
		if *dst == nil {
			*dst = map[string]*moveStat{}
		}
		ms := (*dst)[name]
		if ms == nil {
			ms = &moveStat{step: step}
			(*dst)[name] = ms
		}
		ms.sent += m.Sent
		ms.unanswered += m.Unanswered
		for _, d := range m.Replies {
			ms.reply.Record(histogram.Micros(d))
		}
	}
}

func buildMovesMap(moves map[string]*moveStat, scale int) map[string]*MoveSummary {
	if len(moves) == 0 {
		return nil
	}
	out := make(map[string]*MoveSummary, len(moves))
	for name, m := range moves {
		out[name] = &MoveSummary{Step: m.step, Sent: m.sent, Replies: int64(m.reply.Count), Unanswered: m.unanswered,
			ReplyMs: triple(&m.reply), ReplyHist: encode(&m.reply, scale)}
	}
	return out
}

// addMoves — ходы с именем сессии r (и отменённой: её ходы и ответы остаются в сводке).
func (s *wsStat) addMoves(r *session.WSResult) { addMovesMap(&s.moves, r.Step, r.Moves) }

// buildMoves — ходы по имени; scale < 0 — без гистограммы (у ступеней: 16 имён × 14 ступеней не влезли бы в сводку).
func (s *wsStat) buildMoves(scale int) map[string]*MoveSummary { return buildMovesMap(s.moves, scale) }

func (s *wsStat) add(r *session.WSResult) {
	s.endings.add(r.End)
	s.sessions++
	s.session.Record(histogram.Micros(r.Session))
	if r.Upgraded {
		s.connect.Record(histogram.Micros(r.Connect))
	}
	if r.End == session.ClosedEarly {
		s.dropped++
	}
	s.keep(r)
}

// keep — что остаётся от сессии, которую оборвал генератор (отмена комнаты, остановка прогона): сообщения, ответы и
// tally, без сессии и обрыва.
func (s *wsStat) keep(r *session.WSResult) {
	s.messages += r.Received
	s.undecoded += r.Undecoded
	s.skipped += r.AnswerSkipped
	s.unanswered += r.AnswerUnanswered
	for name, n := range r.Tally {
		if s.tally == nil {
			s.tally = map[string]int64{}
		}
		s.tally[name] += n
	}
	for _, d := range r.Replies {
		s.reply.Record(histogram.Micros(d))
	}
	s.addMoves(r)
}

func (s *wsStat) build() *WebsocketSummary {
	if s.sessions == 0 && len(s.endings) == 0 {
		return nil
	}
	return &WebsocketSummary{Sessions: s.sessions, Dropped: s.dropped, Messages: s.messages,
		ConnectMs: triple(&s.connect), ReplyMs: triple(&s.reply), SessionMs: avgMedP95(&s.session), Endings: s.endings,
		Undecoded: s.undecoded, AnswerSkipped: s.skipped, AnswerUnanswered: s.unanswered, Tally: s.tally}
}

func avgMedP95(h *histogram.Histogram) AvgMedP95 {
	out := AvgMedP95{Med: quantileMs(h, 0.5), P95: quantileMs(h, 0.95)}
	if h.Count > 0 {
		out.Avg = r3(h.Sum / float64(h.Count) / 1000)
	}
	return out
}

// realtime — потоки и сессии одной области (прогон или ступень).
type realtime struct {
	stream streamStat
	ws     wsStat
}

func (rt *realtime) add(r *Request) {
	if r.Stream != nil {
		rt.stream.add(r.Stream, r.Actual)
	}
	if r.WS != nil {
		rt.ws.add(r.WS)
	}
}

// ending — сессия или поток, кончившиеся при остановке прогона.
func (rt *realtime) ending(ws *session.WSResult, st *session.StreamResult, overdue bool) {
	if ws != nil {
		rt.ws.endings.add(ws.End)
		if ws.End == session.Cancelled || ws.End == session.Aborted {
			rt.ws.keep(ws)
		}
	} else {
		rt.stream.received(st, overdue)
	}
}

type bgStat struct {
	iterations, requests, failed int64
	latency                      histogram.Histogram
}

type quarterStat struct {
	requests, failed int64
	latency          histogram.Histogram
}

// stepReplies — ответы WebSocket шага внутри ступени.
type stepReplies struct {
	reply      histogram.Histogram
	unanswered int64
}

func (s *stepReplies) add(r *session.WSResult) {
	for _, d := range r.Replies {
		s.reply.Record(histogram.Micros(d))
	}
	s.unanswered += r.AnswerUnanswered
}

// build — nil без ответов и без гистограммы (scale < 0): неотвеченные без ответивших дали бы ложный провал.
func (s *stepReplies) build(scale int) *StepReplies {
	if scale < 0 || (s.reply.Count == 0 && s.unanswered == 0) {
		return nil
	}
	return &StepReplies{ReplyHist: encode(&s.reply, scale), AnswerUnanswered: s.unanswered}
}

// extra — учёт блоков этого файла внутри Collector (под его мьютексом).
type extra struct {
	run              realtime
	stages           []realtime
	stepStreams      []streamStat
	stepStageStreams [][]streamStat
	stepStageReplies [][]stepReplies
	voice            voiceExtra
	firstBound       []time.Duration    // по шагу: самый жёсткий порог first_event (0 — нет условия)
	replyBound       []time.Duration    // по шагу: самый широкий порог reply (0 — нет условия): счёт неотвеченных у условий общий
	cache            []map[string]int64 // по шагу: источник → ответов; nil — признаков кеша не было
	bg               map[string]*bgStat
	bgOrder          []string
	quarters         [4]quarterStat
	soak             time.Duration // длина ступени soak; 0 — прогон не soak
	setup            *RoleResult
	teardown         *RoleResult
	// workflows — итерации нагрузочных workflow по id из Config.Workflows: число и длительность.
	workflows map[string]*histogram.Histogram
	// roomMax — наибольшее число участников комнат в полёте.
	roomMax int64
	// media и stageMedia — медиаучастники прогона и ступеней (livekit-media).
	media      mediaStat
	stageMedia []mediaStat
}

// RecordRoomMembers — участников комнат в полёте сейчас; сводка держит максимум (room_members_max).
func (c *Collector) RecordRoomMembers(n int64) {
	c.mu.Lock()
	c.x.roomMax = max(c.x.roomMax, n)
	c.mu.Unlock()
}

func (x *extra) init(cfg *Config) {
	x.stages = make([]realtime, len(cfg.Stages))
	x.stageMedia = make([]mediaStat, len(cfg.Stages))
	x.stepStreams = make([]streamStat, len(cfg.Steps))
	x.stepStageStreams = make([][]streamStat, len(cfg.Steps))
	x.stepStageReplies = make([][]stepReplies, len(cfg.Steps))
	for i := range x.stepStageReplies {
		x.stepStageReplies[i] = make([]stepReplies, len(cfg.Stages))
	}
	x.voiceInit(cfg)
	x.firstBound = make([]time.Duration, len(cfg.Steps))
	for i := range x.stepStageStreams {
		x.stepStageStreams[i] = make([]streamStat, len(cfg.Stages))
	}
	conds := cfg.SLO
	if len(conds) == 0 && cfg.Stop != nil {
		conds = cfg.Stop.Conditions
	}
	x.replyBound = make([]time.Duration, len(cfg.Steps))
	for i, step := range cfg.Steps {
		for _, c := range conds {
			if len(c.Workflows) > 0 || len(c.Operations) > 0 && !slices.Contains(c.Operations, step.Name) {
				continue
			}
			if b, ok := c.Bound(MetricFirstEvent); ok && (x.firstBound[i] == 0 || b.Limit() < x.firstBound[i]) {
				x.firstBound[i] = b.Limit()
			}
			if b, ok := c.Bound(MetricReply); ok {
				x.replyBound[i] = max(x.replyBound[i], b.Limit())
			}
		}
	}
	x.cache = make([]map[string]int64, len(cfg.Steps))
	x.bg = map[string]*bgStat{}
	x.workflows = map[string]*histogram.Histogram{}
	for _, id := range cfg.Workflows {
		if submetricValue(id) {
			x.workflows[id] = &histogram.Histogram{}
		}
	}
	if len(cfg.Stages) == 1 && cfg.Stages[0].Duration >= SoakMinSeconds*time.Second {
		x.soak = cfg.Stages[0].Duration
	}
}

func (x *extra) record(r *Request) {
	x.voiceRecord(r)
	x.run.add(r)
	x.stages[r.Stage].add(r)
	if r.Stream != nil {
		x.stepStreams[r.Step].add(r.Stream, r.Actual)
		x.stepStageStreams[r.Step][r.Stage].add(r.Stream, r.Actual)
	}
	if r.WS != nil {
		x.stepStageReplies[r.Step][r.Stage].add(r.WS)
	}
	if r.Cache != "" {
		if x.cache[r.Step] == nil {
			x.cache[r.Step] = map[string]int64{}
		}
		if r.Cache != CacheMiss {
			x.cache[r.Step][r.Cache]++
		}
	}
	if x.soak > 0 {
		q := &x.quarters[min(3, max(0, int(4*r.At/x.soak)))]
		q.requests++
		if r.Failed {
			q.failed++
		}
		q.latency.Record(histogram.Micros(r.Actual))
	}
}

func (x *extra) background(workflow string) *bgStat {
	b := x.bg[workflow]
	if b == nil {
		b = &bgStat{}
		x.bg[workflow] = b
		x.bgOrder = append(x.bgOrder, workflow)
	}
	return b
}

// RecordBackground учитывает ответ фонового workflow: отдельно от нагрузки, ни в ступени, ни в SLO.
func (c *Collector) RecordBackground(workflow string, actual time.Duration, failed bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	b := c.x.background(workflow)
	b.requests++
	if failed {
		b.failed++
	}
	b.latency.Record(histogram.Micros(actual))
}

// RecordAborted учитывает сессию WebSocket (ws) или поток (st), открытые в момент остановки прогона (срок
// MAX_SECONDS, stop, самоостановка или отмена хвоста провальной ступени поиска): исход (обычно aborted)
// пишется в блоки прогона, ступени и шага; уже полученное FirstEvent и просроченные без первого события
// (waited > самого жёсткого порога first_event шага) сохраняются без изменения requests и duration_ms.
func (c *Collector) RecordAborted(stage, step int, ws *session.WSResult, st *session.StreamResult, waited time.Duration) {
	if (ws == nil && st == nil) || stage < 0 || stage >= len(c.x.stages) {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	overdue := false
	if st != nil && !st.HasFirst && step >= 0 && step < len(c.x.firstBound) {
		if bound := c.x.firstBound[step]; bound > 0 && waited > bound {
			overdue = true
		}
	}
	c.x.run.ending(ws, st, overdue)
	c.x.stages[stage].ending(ws, st, overdue)
	if ws != nil && step >= 0 && step < len(c.x.stepStageReplies) {
		c.x.stepStageReplies[step][stage].add(ws)
	}
	if st != nil && step >= 0 && step < len(c.x.stepStreams) {
		c.x.stepStreams[step].received(st, overdue)
		c.x.stepStageStreams[step][stage].received(st, overdue)
	}
}

// ReplyBound — самый широкий порог reply_pXX шага step; 0 — порога нет.
func (c *Collector) ReplyBound(step int) time.Duration {
	if step < 0 || step >= len(c.x.replyBound) {
		return 0
	}
	return c.x.replyBound[step]
}

// RecordBackgroundIteration учитывает итерацию фонового workflow.
func (c *Collector) RecordBackgroundIteration(workflow string) {
	c.mu.Lock()
	c.x.background(workflow).iterations++
	c.mu.Unlock()
}

// RecordWorkflow учитывает итерацию нагрузочного workflow с исходом (completed, refused или failed) и её
// длительность — от начала до конца, с паузами и восстановлением, как `capacitylab_business_operation_duration`
// харнесса. Фоновые workflow и id вне Config.Workflows не учитываются.
func (c *Collector) RecordWorkflow(workflow string, at, d time.Duration) {
	c.mu.Lock()
	c.ser.finished(workflow, max(int(at/time.Second), 0)) // ряды транзакций — по секунде завершения at
	if h := c.x.workflows[workflow]; h != nil {
		h.Record(histogram.Micros(d))
	}
	c.mu.Unlock()
}

// SetRoles кладёт итог setup и teardown (nil — роли не было).
func (c *Collector) SetRoles(setup, teardown *RoleResult) {
	c.mu.Lock()
	c.x.setup, c.x.teardown = setup, teardown
	c.mu.Unlock()
}

// buildExtra дописывает блоки этого файла в сводку.
func (c *Collector) buildExtra(s *Summary, sc Scales) {
	x := &c.x
	streamOps := 0
	for i := range x.stepStreams {
		if x.stepStreams[i].requests > 0 || len(x.stepStreams[i].endings) > 0 {
			streamOps++
		}
	}
	s.Stream, s.Websocket = x.run.stream.build(sc.Run), x.run.ws.build()
	if s.Stream != nil {
		x.run.stream.addMeta(s.Stream)
		if streamOps == 1 {
			x.run.stream.addBroken(s.Stream) // обрывы разных шагов вместе ничего не говорят
		}
		s.Stream.Moves = buildMovesMap(x.run.stream.moves, sc.StepStage)
	}
	if s.Websocket != nil {
		s.Websocket.ReplyHist = encode(&x.run.ws.reply, sc.Run)
		s.Websocket.Moves = x.run.ws.buildMoves(sc.StepStage) // масштаб шага внутри ступени: 16 гистограмм хода по ~1 KB
	}
	if x.roomMax > 0 {
		s.RoomMembersMax = &x.roomMax
	}
	c.buildMedia(s)
	c.buildVoice(s, sc)
	for i := range s.Stages {
		s.Stages[i].Stream, s.Stages[i].Websocket = x.stages[i].stream.build(sc.Stage), x.stages[i].ws.build()
		if st := s.Stages[i].Stream; st != nil {
			st.Moves = buildMovesMap(x.stages[i].stream.moves, -1)
		}
		if w := s.Stages[i].Websocket; w != nil {
			w.ReplyHist = encode(&x.stages[i].ws.reply, sc.Stage)
			w.Moves = x.stages[i].ws.buildMoves(-1)
		}
	}
	for i, sources := range x.cache {
		if sources == nil {
			continue
		}
		var hits int64
		for _, n := range sources {
			hits += n
		}
		step := c.cfg.Steps[i]
		s.CacheHits = append(s.CacheHits, CacheHits{Operation: step.Name, Method: step.Method, Path: step.Path,
			Requests: c.steps[i].requests, Hits: hits, Sources: sources})
	}
	sort.SliceStable(s.CacheHits, func(i, j int) bool { return s.CacheHits[i].Hits > s.CacheHits[j].Hits })
	s.CacheHits = s.CacheHits[:min(len(s.CacheHits), maxCacheRows)]
	var bgIterations int64
	for _, id := range x.bgOrder {
		b := x.bg[id]
		row := Background{Workflow: id, Iterations: b.iterations, Requests: b.requests, LatencyMs: triple(&b.latency)}
		if b.requests > 0 {
			row.FailedRate = float64(b.failed) / float64(b.requests)
		}
		bgIterations += b.iterations
		if len(s.Background) < maxBackground {
			s.Background = append(s.Background, row)
		}
	}
	if len(x.bgOrder) > 0 {
		s.BackgroundIterations = ptr(bgIterations)
	}
	if x.soak > 0 {
		for i := range x.quarters {
			q := &x.quarters[i]
			row := SoakQuarter{Quarter: "q" + string(rune('1'+i)), Requests: q.requests, LatencyMs: triple(&q.latency),
				LatencyHist: encode(&q.latency, sc.Stage)}
			if q.requests > 0 {
				row.FailedRate = float64(q.failed) / float64(q.requests)
			}
			s.SoakQuarters = append(s.SoakQuarters, row)
		}
	}
	s.Setup, s.Teardown = x.setup, x.teardown
	seen := map[string]bool{} // повтор id в плане — одна строка
	for _, id := range c.cfg.Workflows {
		h := x.workflows[id]
		if h == nil || h.Count == 0 || seen[id] || len(s.Workflows) == maxWorkflowRows {
			continue
		}
		seen[id] = true
		s.Workflows = append(s.Workflows, WorkflowLatency{Workflow: id, Iterations: int64(h.Count), DurationMs: triple(h), DurationHist: encode(h, sc.WorkflowHist)})
	}
}
