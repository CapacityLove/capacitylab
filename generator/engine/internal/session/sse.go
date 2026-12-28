package session

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"capacitylab.dev/engine/internal/histogram"
	"capacitylab.dev/engine/internal/jsonv"
)

// StreamDefaultTimeout — поток без своего таймаута шага: модели с рассуждением генерируют минутами.
const StreamDefaultTimeout = 300 * time.Second

// Пределы потока: строка, данные одного события, id события и clamp retry:.
const (
	MaxLineBytes    = 1 << 20
	MaxEventBytes   = 1 << 20
	MaxEventIDBytes = 1024
	MinRetryDelay   = 100 * time.Millisecond
	MaxRetryDelay   = 60 * time.Second
)

var errTooLong = errors.New("sse: line too long")

// readLine — строка до '\n' включительно, не длиннее MaxLineBytes (иначе errTooLong).
func readLine(r *bufio.Reader) (string, error) {
	var b []byte
	for {
		chunk, err := r.ReadSlice('\n')
		if len(b)+len(chunk) > MaxLineBytes {
			return "", errTooLong
		}
		b = append(b, chunk...)
		if !errors.Is(err, bufio.ErrBufferFull) {
			return string(b), err
		}
	}
}

// StreamResult — итог потока SSE/NDJSON. FirstEvent — до первого события с выводом (0 — его не было), Events —
// событий с выводом, Tokens — выходных токенов, о которых сообщил сам поток (-1 — не сообщил).
type StreamResult struct {
	FirstEvent          time.Duration
	HasFirst            bool
	Events              int64
	Tokens              int64
	End                 string
	Captured            map[string]any
	Tally               map[string]int64
	ExpectFailed        bool
	Reconnects          int64
	ReconnectFailed     int64
	ProtoMajor          int
	Buffered            bool
	HoldMs              int64
	RequestedTransport  string
	Replies             []time.Duration
	ReplyUnanswered     int64
	HasReplySpec        bool
	Step                string
	Moves               map[string]*Move
	CommandStatus       int
	CommandTransportErr bool
	// Нормализованный итог потока (ai-agent-sse): поля для outputs $stream.*, assert и метрик.
	Final           *jsonv.Object
	ToolCalls       int64
	InputTokens     int64
	HasInputTokens  bool
	HasOutputTokens bool
	FirstText       time.Duration
	HasFirstText    bool
	FirstTool       time.Duration
	HasFirstTool    bool
	AssertFailed    bool
	LimitExceeded   bool
	// Метрики генерации и стоимости (llm-inference-metrics).
	ITL        histogram.Histogram
	ITLGaps    int64
	HasTPOT    bool
	TPOT       time.Duration
	NoTPOT     bool
	SkipTiming bool
	Finish     string
	HasPricing bool
	HasCost    bool
	CostMicros int64
	NoCost     bool
}

// StreamOptions — расширенные параметры чтения потока (sse-events-and-outputs, sse-reconnect-and-transport, sse-two-channel).
type StreamOptions struct {
	Spec             *StreamSpec
	Env              Env
	OnFirst          func(time.Duration)
	OnFirstText      func(time.Duration)
	OnFirstTool      func(time.Duration)
	ExpectedStatuses map[int]bool
	BaseURL          string
	OnHeaders        func(http.Header)
	CookiesFor       func(*url.URL) []*http.Cookie
	CommandDo        func(*http.Request) (*http.Response, error)
	OnReply          func(time.Duration, bool)
}

// streamRunState — непрерывное состояние потока через возможные реконнекты и двухканальные команды.
type streamRunState struct {
	mu             sync.Mutex
	format         string
	spec           *StreamSpec
	opts           StreamOptions
	started        time.Time
	res            *StreamResult
	st             *state
	seenExpect     []bool
	lastEventID    string
	serverRetry    time.Duration
	hasServerRetry bool
	framingErr     bool
	onFrame        func(*Frame)
	final          *streamFinal
	firstOutput    time.Duration
	lastOutput     time.Duration
	hasFirstOutput bool
	hasLastOutput  bool
	outputEvents   int64
}

func newStreamRunState(started time.Time, hold time.Duration, opts StreamOptions) *streamRunState {
	spec := opts.Spec
	format := "sse"
	requestedTransport := ""
	if spec != nil {
		if spec.Format != "" {
			format = spec.Format
		}
		if spec.Transport == "http1" || spec.Transport == "h2-multiplex" {
			requestedTransport = spec.Transport
		}
	}
	var seenExpect []bool
	if spec != nil && len(spec.Expects) > 0 {
		seenExpect = make([]bool, len(spec.Expects))
	}
	return &streamRunState{
		format:     format,
		spec:       spec,
		opts:       opts,
		started:    started,
		st:         &state{vars: map[string]any{}, values: opts.Env.Values},
		seenExpect: seenExpect,
		final:      newStreamFinal(format, spec),
		res: &StreamResult{
			Tokens:             -1,
			HoldMs:             hold.Milliseconds(),
			RequestedTransport: requestedTransport,
			SkipTiming:         spec != nil && len(spec.Commands) > 0,
		},
	}
}

func (rs *streamRunState) handleEvent(eventName, rawData string) bool {
	trimmed := strings.TrimSpace(rawData)
	if rs.format == "sse" && trimmed == "[DONE]" {
		return true
	}
	var doc any
	var parsedObj *jsonv.Object
	if trimmed != "" {
		if v, err := jsonv.Parse([]byte(trimmed)); err == nil {
			doc = v
			parsedObj, _ = v.(*jsonv.Object)
		} else if rs.format == "ndjson" {
			rs.setEnd(Broken)
			rs.framingErr = true
			return false
		}
	}
	if rs.format == "ndjson" && parsedObj == nil {
		rs.setEnd(Broken)
		rs.framingErr = true
		return false
	}
	effectiveEvent := ""
	if rs.format == "sse" {
		effectiveEvent = strings.TrimSpace(eventName)
		if effectiveEvent == "" {
			effectiveEvent = "message"
		}
	}

	// 1. Разбор события: вид, токены, вывод.
	ev := parseStreamEvent(rs.format, effectiveEvent, trimmed, parsedObj)
	kind := ev.kind
	if ev.output >= 0 {
		rs.res.Tokens = ev.output
	}
	if kind == "text" {
		if !rs.res.HasFirst {
			rs.res.FirstEvent, rs.res.HasFirst = time.Since(rs.started), true
			if rs.opts.OnFirst != nil {
				rs.opts.OnFirst(rs.res.FirstEvent)
			}
		}
		rs.res.Events++
	}

	// 2–5. Пользовательские правила (capture → tally → expect → error) и доставка в commands.
	var customErr bool
	spec := rs.spec
	hasAccumulate := spec != nil && spec.Accumulate != nil && (len(spec.Accumulate.Text) > 0 || len(spec.Accumulate.Reasoning) > 0)
	needFrame := rs.onFrame != nil || (spec != nil && (len(spec.Captures) > 0 || len(spec.Tallies) > 0 || len(spec.Expects) > 0 || len(spec.Errors) > 0 || hasAccumulate))
	var frame *Frame
	if needFrame {
		frame = &Frame{Event: effectiveEvent, Text: rawData, Doc: doc, HasDoc: true}
	}
	if kind != "error" {
		rs.absorbEvent(ev, rawData, parsedObj != nil, frame)
	}
	if needFrame {
		rs.mu.Lock()
		if spec != nil {
			for i := range spec.Captures {
				rs.st.capture(&spec.Captures[i], frame)
			}
			for i := range spec.Tallies {
				if rs.st.matches(spec.Tallies[i].Match, frame) {
					if rs.res.Tally == nil {
						rs.res.Tally = map[string]int64{}
					}
					rs.res.Tally[spec.Tallies[i].Name]++
				}
			}
			for i := range spec.Expects {
				if !rs.seenExpect[i] && rs.st.matches(spec.Expects[i], frame) {
					rs.seenExpect[i] = true
				}
			}
			for i := range spec.Errors {
				if rs.st.matches(spec.Errors[i], frame) {
					customErr = true
					break
				}
			}
		}
		if kind == "error" || customErr {
			rs.res.End = Error
			rs.mu.Unlock()
			return false
		}
		if rs.onFrame != nil {
			rs.onFrame(frame)
		}
		rs.mu.Unlock()
		return true
	}

	if kind == "error" {
		rs.setEnd(Error)
		return false
	}
	return true
}

func (rs *streamRunState) finalize(totalDur time.Duration) *StreamResult {
	rs.finishFinal()
	if len(rs.st.vars) > 0 {
		rs.res.Captured = rs.st.vars
	}
	if rs.res.End == Done || rs.res.End == Held {
		for _, ok := range rs.seenExpect {
			if !ok {
				rs.res.ExpectFailed = true
				break
			}
		}
	}
	if rs.res.End == Done && rs.res.Events >= 5 && totalDur >= time.Second && rs.res.HasFirst &&
		totalDur-rs.res.FirstEvent <= 250*time.Millisecond && float64(rs.res.FirstEvent) >= 0.9*float64(totalDur) {
		rs.res.Buffered = true
	}
	return rs.res
}

// parseRetryMs разбирает WHATWG SSE retry: (только ASCII-цифры), зажимая результат (и переполнение) в [100ms, 60s].
func parseRetryMs(value string) (time.Duration, bool) {
	if value == "" {
		return 0, false
	}
	var ms int64
	overflow := false
	for i := 0; i < len(value); i++ {
		c := value[i]
		if c < '0' || c > '9' {
			return 0, false
		}
		if !overflow {
			ms = ms*10 + int64(c-'0')
			if ms > int64(MaxRetryDelay/time.Millisecond) {
				overflow = true
			}
		}
	}
	if overflow {
		return MaxRetryDelay, true
	}
	d := time.Duration(ms) * time.Millisecond
	if d < MinRetryDelay {
		return MinRetryDelay, true
	}
	return d, true
}

func (rs *streamRunState) setEnd(end string) {
	rs.mu.Lock()
	rs.res.End = end
	rs.mu.Unlock()
}

func (rs *streamRunState) setEndIfEmpty(end string) {
	rs.mu.Lock()
	if rs.res.End == "" {
		rs.res.End = end
	}
	rs.mu.Unlock()
}

func holdOrTimeout(hold time.Duration) string {
	if hold > 0 {
		return Held
	}
	return Timeout
}

func (rs *streamRunState) finishReadErr(err error, held bool, deadlineHit func(error) bool) {
	if errors.Is(err, io.EOF) {
		rs.setEndIfEmpty(Done)
		return
	}
	switch {
	case deadlineHit(err) && held:
		rs.setEnd(Held)
	case deadlineHit(err):
		rs.setEnd(Timeout)
	default:
		rs.setEnd(Broken)
	}
}

func (rs *streamRunState) readBody(body io.ReadCloser, held bool, deadlineHit func(error) bool) {
	defer body.Close()
	rs.setEnd("")
	r := bufio.NewReaderSize(body, 512)
	if rs.format == "ndjson" {
		for {
			line, err := readLine(r)
			if errors.Is(err, errTooLong) {
				rs.setEnd(Broken)
				rs.framingErr = true
				return
			}
			if err == nil || (errors.Is(err, io.EOF) && line != "") {
				line = strings.TrimSuffix(strings.TrimSuffix(line, "\n"), "\r")
				if strings.TrimSpace(line) != "" {
					if !rs.handleEvent("", line) {
						return
					}
				}
			}
			if err != nil {
				rs.finishReadErr(err, held, deadlineHit)
				return
			}
		}
	}

	var name string
	var eventID string
	hasEventID := false
	var data strings.Builder
	hasData := false
	dispatch := func() bool {
		defer func() { name, eventID, hasEventID, hasData = "", "", false, false; data.Reset() }()
		if !hasData {
			return true
		}
		// По WHATWG EventSource lastEventID обновляется только при dispatch события.
		if hasEventID {
			rs.lastEventID = eventID
		}
		return rs.handleEvent(name, data.String())
	}
	for {
		line, err := readLine(r)
		if errors.Is(err, errTooLong) {
			rs.setEnd(Broken)
			rs.framingErr = true
			return
		}
		if err == nil || (errors.Is(err, io.EOF) && line != "") {
			line = strings.TrimSuffix(strings.TrimSuffix(line, "\n"), "\r")
			switch {
			case line == "":
				if !dispatch() {
					return
				}
			case strings.HasPrefix(line, ":"):
			default:
				field, value, _ := strings.Cut(line, ":")
				value = strings.TrimPrefix(value, " ")
				switch field {
				case "event":
					name = value
				case "id":
					if !strings.ContainsRune(value, '\x00') && len(value) <= MaxEventIDBytes {
						eventID = value
						hasEventID = true
					}
				case "retry":
					if d, ok := parseRetryMs(value); ok {
						rs.serverRetry, rs.hasServerRetry = d, true
					}
				case "data":
					if data.Len()+len(value)+1 > MaxEventBytes {
						rs.setEnd(Broken) // событие больше предела рвёт поток, а не память генератора
						rs.framingErr = true
						return
					}
					if hasData {
						data.WriteByte('\n')
					}
					data.WriteString(value)
					hasData = true
				}
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				dispatch()
			}
			rs.finishReadErr(err, held, deadlineHit)
			return
		}
	}
}

// ReadWithOptions читает открытый поток SSE или NDJSON, выполняя однократный разбор JSON и порядок оценки:
// classify → capture → tally → expect → error.
func ReadWithOptions(body io.ReadCloser, started time.Time, held bool, deadlineHit func(error) bool, opts StreamOptions) *StreamResult {
	var holdDur time.Duration
	if held {
		holdDur = time.Millisecond // маркер удержания при прямом вызове ReadWithOptions
	}
	rs := newStreamRunState(started, holdDur, opts)
	rs.readBody(body, held, deadlineHit)
	return rs.finalize(time.Since(started))
}

// StreamWithOptions — запрос потока: срок клиента — hold, иначе таймаут шага, иначе 300 s.
// При заданном Reconnect (GET SSE) переподключается с Last-Event-ID и учётом retry: в пределах общего срока шага.
func StreamWithOptions(ctx context.Context, do func(*http.Request) (*http.Response, error), req *http.Request, hold, timeout time.Duration, opts StreamOptions) (*http.Response, *StreamResult, time.Duration, error) {
	limit := StreamDefaultTimeout
	switch {
	case opts.Spec != nil && len(opts.Spec.Commands) > 0:
		limit = opts.Spec.CommandsTotalTimeout()
		if timeout > 0 && timeout < limit {
			limit = timeout
		}
	case hold > 0:
		limit = hold
	case timeout > 0:
		limit = timeout
	}
	sctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	started := time.Now()
	resp, err := do(req.WithContext(sctx))
	if err != nil {
		return nil, nil, time.Since(started), err
	}
	deadlineHit := func(error) bool {
		// Свой срок клиента обрывает поток на границе, какими бы словами ни говорила ошибка.
		return ctx.Err() == nil && sctx.Err() != nil
	}
	rs := newStreamRunState(started, hold, opts)
	rs.res.ProtoMajor = resp.ProtoMajor
	if rs.res.ProtoMajor == 0 {
		rs.res.ProtoMajor = 1
	}

	// Ошибка первичного статуса (до открытия потока): тело закрываем и не запускаем reconnect/commands.
	if len(opts.ExpectedStatuses) > 0 && !opts.ExpectedStatuses[resp.StatusCode] {
		_ = resp.Body.Close()
		rs.res.End = Done
		d := time.Since(started)
		return resp, rs.finalize(d), d, nil
	}
	if opts.OnHeaders != nil {
		opts.OnHeaders(resp.Header)
	}
	if opts.Spec != nil && len(opts.Spec.Commands) > 0 {
		rs.runCommands(ctx, sctx, req, resp, deadlineHit)
		d := time.Since(started)
		return resp, rs.finalize(d), d, nil
	}

	rs.readBody(resp.Body, hold > 0, deadlineHit)

	// Цикл переподключения (sse-reconnect-and-transport).
	var rc *ReconnectSpec
	if opts.Spec != nil {
		rc = opts.Spec.Reconnect
	}
	shouldReconnect := func() bool {
		if rc == nil || rs.framingErr || sctx.Err() != nil {
			return false
		}
		if rs.res.End == Broken && rc.OnBroken {
			return true
		}
		if rs.res.End == Done && hold > 0 && rc.OnEOF {
			return true
		}
		return false
	}

	attempts := 0
	for shouldReconnect() {
		if attempts >= rc.MaxAttempts {
			rs.res.End = Broken
			break
		}
		wait := rc.Delay
		if rc.RespectRetry && rs.hasServerRetry {
			wait = rs.serverRetry
		}
		timer := time.NewTimer(wait)
		select {
		case <-timer.C:
		case <-sctx.Done():
			timer.Stop()
			if ctx.Err() == nil {
				rs.res.End = holdOrTimeout(hold)
			}
			d := time.Since(started)
			return resp, rs.finalize(d), d, nil
		}

		// Собираем повторный GET с Last-Event-ID.
		r2 := req.Clone(sctx)
		if rs.lastEventID != "" {
			r2.Header.Set("Last-Event-ID", rs.lastEventID)
		} else {
			r2.Header.Del("Last-Event-ID")
		}
		attempts++
		rs.res.Reconnects++
		nextResp, rerr := do(r2)
		if rerr != nil {
			rs.res.ReconnectFailed++
			if sctx.Err() != nil {
				if ctx.Err() == nil {
					rs.res.End = holdOrTimeout(hold)
				}
				break
			}
			rs.res.End = Broken
			continue
		}
		if len(opts.ExpectedStatuses) > 0 && !opts.ExpectedStatuses[nextResp.StatusCode] {
			_ = nextResp.Body.Close()
			rs.res.ReconnectFailed++
			rs.res.End = Broken
			continue
		}
		rs.hasLastOutput = false // reconnect: пауза переподключения не входит в ITL
		rs.readBody(nextResp.Body, hold > 0, deadlineHit)
	}

	d := time.Since(started)
	return resp, rs.finalize(d), d, nil
}
