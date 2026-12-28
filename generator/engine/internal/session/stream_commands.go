package session

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
)

const (
	commandRingCap    = 64
	maxCommandPathLen = 4096
	maxInterpParts    = 64
	commandDrainLimit = 4096
)

type replyWaiter struct {
	match   Match
	matched bool
	at      time.Time
	ch      chan struct{}
}

// eventRing — неблокирующий кольцевой буфер на 64 события между читателем потока и горутиной commands.
type eventRing struct {
	mu      sync.Mutex
	buf     [commandRingCap]*Frame
	head    int
	count   int
	holding bool
	closed  bool
	endErr  string
	waiter  *replyWaiter
	notify  chan struct{}
	closedC chan struct{}
}

func newEventRing() *eventRing {
	return &eventRing{
		notify:  make(chan struct{}, 1),
		closedC: make(chan struct{}),
	}
}

func (r *eventRing) push(f *Frame, st *state) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.waiter != nil && !r.waiter.matched {
		if st.matches(r.waiter.match, f) {
			r.waiter.matched = true
			r.waiter.at = time.Now()
			close(r.waiter.ch)
			return
		}
	}
	if r.holding {
		return
	}
	if r.count == commandRingCap {
		r.buf[r.head] = f
		r.head = (r.head + 1) % commandRingCap
	} else {
		idx := (r.head + r.count) % commandRingCap
		r.buf[idx] = f
		r.count++
	}
	select {
	case r.notify <- struct{}{}:
	default:
	}
}

func (r *eventRing) pop() (*Frame, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.count == 0 {
		return nil, false
	}
	f := r.buf[r.head]
	r.buf[r.head] = nil
	r.head = (r.head + 1) % commandRingCap
	r.count--
	return f, true
}

func (r *eventRing) setHolding(v bool) {
	r.mu.Lock()
	r.holding = v
	if v {
		r.clearLocked()
	}
	r.mu.Unlock()
}

func (r *eventRing) clearLocked() {
	for i := 0; i < r.count; i++ {
		r.buf[(r.head+i)%commandRingCap] = nil
	}
	r.head, r.count = 0, 0
}

func (r *eventRing) armWaiter(m Match) *replyWaiter {
	w := &replyWaiter{match: m, ch: make(chan struct{})}
	r.mu.Lock()
	r.clearLocked()
	r.waiter = w
	r.mu.Unlock()
	return w
}

func (r *eventRing) disarmWaiter() {
	r.mu.Lock()
	r.waiter = nil
	r.mu.Unlock()
}

func (r *eventRing) closeStream(end string) {
	r.mu.Lock()
	if !r.closed {
		r.closed = true
		r.endErr = end
		close(r.closedC)
	}
	r.mu.Unlock()
}

func (r *eventRing) streamClosed() (bool, string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.closed, r.endErr
}

// walkTemplate проходит по литералам и `{...}`-вставкам строки (не больше maxInterpParts частей).
// При allowUnclosed=false незакрытая `{` возвращает false; при true — передаётся как литерал.
func walkTemplate(text string, allowUnclosed bool, onLit, onBrace func(string) bool) bool {
	parts := 0
	for i := 0; i < len(text); {
		open := strings.IndexByte(text[i:], '{')
		if open < 0 {
			parts++
			if parts > maxInterpParts || (onLit != nil && !onLit(text[i:])) {
				return false
			}
			break
		}
		if open > 0 {
			parts++
			if parts > maxInterpParts || (onLit != nil && !onLit(text[i:i+open])) {
				return false
			}
		}
		start := i + open + 1
		closeIdx := strings.IndexByte(text[start:], '}')
		if closeIdx < 0 {
			if !allowUnclosed {
				return false
			}
			parts++
			return parts <= maxInterpParts && (onLit == nil || onLit(text[i+open:]))
		}
		parts++
		if parts > maxInterpParts || (onBrace != nil && !onBrace(text[start:start+closeIdx])) {
			return false
		}
		i = start + closeIdx + 1
	}
	return parts <= maxInterpParts
}

func scalarStringOf(v any) (string, bool) {
	switch t := v.(type) {
	case string:
		return t, true
	case float64:
		return jsonv.FormatNumber(t), true
	case bool:
		if t {
			return "true", true
		}
		return "false", true
	default:
		return "", false
	}
}

func unhexByte(c byte) (byte, bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true
	default:
		return 0, false
	}
}

func validPathSegment(val string) bool {
	if val == "" || val == "." || val == ".." {
		return false
	}
	for i := 0; i < len(val); i++ {
		c := val[i]
		if c < 0x20 || c == 0x7f || c == '/' || c == '\\' || c == '?' || c == '#' {
			return false
		}
	}
	return true
}

func validQueryValue(val string) bool {
	for i := 0; i < len(val); i++ {
		c := val[i]
		if c < 0x20 || c == 0x7f || c == '#' {
			return false
		}
	}
	return true
}

// resolveCommandPath строит и строго проверяет URL для commands[].send по правилам SSRF same-origin + path-prefix.
func resolveCommandPath(rawPath, baseURL string, st *state) (string, bool) {
	baseU, err := url.Parse(baseURL)
	if err != nil || (baseU.Scheme != "http" && baseU.Scheme != "https") || baseU.Host == "" {
		return "", false
	}
	prefix := strings.TrimRight(baseU.Path, "/")

	var resolved string
	if strings.HasPrefix(rawPath, "$") {
		v, ok, isRef := st.lookupRef(rawPath)
		if !isRef || !ok {
			return "", false
		}
		s, ok := scalarStringOf(v)
		if !ok {
			return "", false
		}
		resolved = s
	} else {
		var b strings.Builder
		inQuery := false
		ok := walkTemplate(rawPath, false, func(lit string) bool {
			if strings.IndexByte(lit, '?') >= 0 {
				inQuery = true
			}
			b.WriteString(lit)
			return true
		}, func(inner string) bool {
			if !strings.HasPrefix(inner, "$") {
				b.WriteByte('{')
				b.WriteString(inner)
				b.WriteByte('}')
				return true
			}
			v, found, isRef := st.lookupRef(inner)
			if !isRef || !found {
				return false
			}
			val, ok := scalarStringOf(v)
			if !ok {
				return false
			}
			if !inQuery {
				if !validPathSegment(val) {
					return false
				}
				b.WriteString(url.PathEscape(val))
			} else {
				if !validQueryValue(val) {
					return false
				}
				b.WriteString(url.QueryEscape(val))
			}
			return true
		})
		if !ok {
			return "", false
		}
		resolved = b.String()
	}

	if len(resolved) == 0 || len(resolved) > maxCommandPathLen {
		return "", false
	}
	if resolved[0] != '/' {
		return "", false
	}
	if len(resolved) >= 2 && (resolved[1] == '/' || resolved[1] == '\\') {
		return "", false
	}
	for i := 0; i < len(resolved); i++ {
		c := resolved[i]
		if c < 0x20 || c == 0x7f || c == '\\' || c == '#' || c == ' ' || c == '\t' {
			return "", false
		}
	}
	rawPathPart, rawQuery, hasQuery := strings.Cut(resolved, "?")
	for i := 0; i < len(rawPathPart); i++ {
		if rawPathPart[i] == '%' {
			if i+2 >= len(rawPathPart) {
				return "", false
			}
			hi, ok1 := unhexByte(rawPathPart[i+1])
			lo, ok2 := unhexByte(rawPathPart[i+2])
			if !ok1 || !ok2 {
				return "", false
			}
			dec := (hi << 4) | lo
			if dec < 0x20 || dec == 0x7f || dec == '\\' {
				return "", false
			}
			i += 2
		}
	}
	for _, seg := range strings.Split(rawPathPart, "/") {
		dec, err := url.PathUnescape(seg)
		if err != nil || dec == "." || dec == ".." {
			return "", false
		}
	}
	if prefix != "" && rawPathPart != prefix && !strings.HasPrefix(rawPathPart, prefix+"/") {
		return "", false
	}
	out := baseU.Scheme + "://" + baseU.Host + rawPathPart
	if hasQuery {
		out += "?" + rawQuery
	}
	return out, true
}

func resolveStringTemplate(tmpl string, st *state) (string, bool) {
	if v, ok, isRef := st.lookupRef(tmpl); isRef {
		if !ok {
			return "", false
		}
		return scalarStringOf(v)
	}
	var b strings.Builder
	ok := walkTemplate(tmpl, true, func(lit string) bool {
		b.WriteString(lit)
		return true
	}, func(inner string) bool {
		v, found, isRef := st.lookupRef(inner)
		if !isRef {
			b.WriteByte('{')
			b.WriteString(inner)
			b.WriteByte('}')
			return true
		}
		if !found {
			return false
		}
		s, ok := scalarStringOf(v)
		if !ok {
			return false
		}
		b.WriteString(s)
		return true
	})
	if !ok {
		return "", false
	}
	return b.String(), true
}

func resolveJSONTemplate(v any, st *state) (any, bool) {
	switch t := v.(type) {
	case string:
		if val, ok, isRef := st.lookupRef(t); isRef {
			return val, ok
		}
		if strings.IndexByte(t, '{') >= 0 {
			return resolveStringTemplate(t, st)
		}
		return t, true
	case []any:
		out := make([]any, len(t))
		for i, item := range t {
			r, ok := resolveJSONTemplate(item, st)
			if !ok {
				return nil, false
			}
			out[i] = r
		}
		return out, true
	case *jsonv.Object:
		out := jsonv.NewObject()
		for i, k := range t.Keys {
			r, ok := resolveJSONTemplate(t.Vals[i], st)
			if !ok {
				return nil, false
			}
			out.Set(k, r)
		}
		return out, true
	default:
		return v, true
	}
}

func (r *StreamResult) move(name string) *Move { return moveOf(&r.Moves, name) }

func ctxDeadlineEnd(ctx context.Context) string {
	if ctx.Err() != nil {
		return Aborted
	}
	return Timeout
}

func closedOutcome(endErr string) string {
	if endErr == Error || endErr == Broken {
		return endErr
	}
	return ClosedEarly
}

func (rs *streamRunState) recordReply(sendStart time.Time, at time.Time, mv *Move) {
	dur := at.Sub(sendStart)
	if dur < 0 {
		dur = 0
	}
	rs.res.Replies = append(rs.res.Replies, dur)
	if mv != nil {
		mv.Replies = append(mv.Replies, dur)
	}
	if rs.opts.OnReply != nil {
		rs.opts.OnReply(dur, true)
	}
}

func (rs *streamRunState) recordUnanswered(cmd *StreamCommand, mv *Move) {
	if len(cmd.Reply) == 0 {
		return
	}
	rs.res.ReplyUnanswered++
	if mv != nil {
		mv.Unanswered++
	}
	if rs.opts.OnReply != nil {
		rs.opts.OnReply(0, false)
	}
}

func (rs *streamRunState) execHold(ctx, sctx context.Context, ring *eventRing, d time.Duration) string {
	ring.setHolding(true)
	defer ring.setHolding(false)
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return ""
	case <-ring.closedC:
		_, endErr := ring.streamClosed()
		return closedOutcome(endErr)
	case <-sctx.Done():
		return ctxDeadlineEnd(ctx)
	}
}

func (rs *streamRunState) execExpect(ctx, sctx context.Context, ring *eventRing, cmd *StreamCommand) string {
	cctx, ccancel := context.WithTimeout(sctx, cmd.Timeout)
	defer ccancel()
	for {
		for {
			f, ok := ring.pop()
			if !ok {
				break
			}
			rs.mu.Lock()
			hit := rs.st.matches(cmd.Expect, f)
			rs.mu.Unlock()
			if hit {
				return ""
			}
		}
		if closed, endErr := ring.streamClosed(); closed {
			return closedOutcome(endErr)
		}
		select {
		case <-ring.notify:
		case <-ring.closedC:
			// Drain any remaining buffered events before reporting closed.
		case <-cctx.Done():
			return ctxDeadlineEnd(ctx)
		}
	}
}

// correlationHeaders — заголовки, которыми владеет прогон (traceHeaders в workflow/send.go, reserved-headers.ts в CLI).
var correlationHeaders = []string{"traceparent", "tracestate", "baggage", "x-capacitylab-load-run-id"}

func (rs *streamRunState) buildSendRequest(cctx context.Context, outerReq *http.Request, baseURL string, snd *StreamSend) (*http.Request, bool) {
	// Подстановка переменных под мьютексом rs.mu (читатель может обновлять capture).
	rs.mu.Lock()
	targetURL, ok := resolveCommandPath(snd.Path, baseURL, rs.st)
	var headers [][2]string
	if ok && len(snd.Headers) > 0 {
		headers = make([][2]string, 0, len(snd.Headers))
		for _, h := range snd.Headers {
			val, hok := resolveStringTemplate(h[1], rs.st)
			if !hok {
				ok = false
				break
			}
			headers = append(headers, [2]string{h[0], val})
		}
	}
	var bodyStr string
	var isJSONBody bool
	if ok && snd.HasBody {
		resolvedBody, bok := resolveJSONTemplate(snd.Body, rs.st)
		if !bok {
			ok = false
		} else if s, isStr := resolvedBody.(string); isStr {
			bodyStr = s
		} else if s, sok := jsonv.Stringify(resolvedBody); sok {
			bodyStr, isJSONBody = s, true
		} else {
			ok = false
		}
	}
	rs.mu.Unlock()
	if !ok {
		return nil, false
	}

	var bodyReader io.Reader
	if snd.HasBody {
		bodyReader = strings.NewReader(bodyStr)
	}
	hreq, err := http.NewRequestWithContext(cctx, snd.Method, targetURL, bodyReader)
	if err != nil {
		return nil, false
	}
	hasCT := false
	for _, h := range headers {
		if strings.EqualFold(h[0], "content-type") {
			hasCT = true
		}
		hreq.Header.Set(h[0], h[1])
	}
	// Связь с прогоном — как у запроса потока: своё значение сценария отбрасывается.
	for _, name := range correlationHeaders {
		hreq.Header.Del(name)
		if outerReq == nil {
			continue
		}
		if v := outerReq.Header.Get(name); v != "" {
			hreq.Header.Set(name, v)
		}
	}
	if snd.HasBody && !hasCT {
		if isJSONBody {
			hreq.Header.Set("Content-Type", "application/json")
		} else {
			hreq.Header.Set("Content-Type", "text/plain; charset=utf-8")
		}
	}
	if rs.opts.CookiesFor != nil {
		for _, c := range rs.opts.CookiesFor(hreq.URL) {
			hreq.AddCookie(c)
		}
	}
	return hreq, true
}

func (rs *streamRunState) execSend(ctx, sctx context.Context, ring *eventRing, outerReq *http.Request, baseURL string, cmd *StreamCommand) string {
	if closed, endErr := ring.streamClosed(); closed {
		return closedOutcome(endErr)
	}
	cctx, ccancel := context.WithTimeout(sctx, cmd.Timeout)
	defer ccancel()

	hreq, ok := rs.buildSendRequest(cctx, outerReq, baseURL, cmd.Send)
	if !ok {
		return Refused
	}

	var mv *Move
	var waiter *replyWaiter
	if len(cmd.Reply) > 0 {
		mv = rs.res.move(cmd.Name)
		if mv != nil {
			mv.Sent++
		}
		waiter = ring.armWaiter(cmd.Reply)
		defer ring.disarmWaiter()
	}
	sendStart := time.Now()
	if rs.opts.CommandDo == nil {
		rs.recordUnanswered(cmd, mv)
		rs.res.CommandTransportErr = true
		return Broken
	}
	cresp, cerr := rs.opts.CommandDo(hreq)
	if cerr != nil {
		rs.recordUnanswered(cmd, mv)
		if ctx.Err() != nil {
			return Aborted
		}
		if cctx.Err() != nil {
			return Timeout
		}
		rs.res.CommandTransportErr = true
		return Broken
	}
	if rs.opts.OnHeaders != nil {
		rs.opts.OnHeaders(cresp.Header)
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(cresp.Body, commandDrainLimit))
	_ = cresp.Body.Close()

	if !cmd.Send.Statuses[cresp.StatusCode] {
		rs.recordUnanswered(cmd, mv)
		rs.res.CommandStatus = cresp.StatusCode
		return Error
	}
	if waiter == nil {
		return ""
	}
	// Приоритет уже пойманному раннему ответу до проверки closedC/cctx.
	select {
	case <-waiter.ch:
		rs.recordReply(sendStart, waiter.at, mv)
		return ""
	default:
	}
	select {
	case <-waiter.ch:
		rs.recordReply(sendStart, waiter.at, mv)
		return ""
	case <-ring.closedC:
		rs.recordUnanswered(cmd, mv)
		_, endErr := ring.streamClosed()
		return closedOutcome(endErr)
	case <-cctx.Done():
		rs.recordUnanswered(cmd, mv)
		return ctxDeadlineEnd(ctx)
	}
}

func (rs *streamRunState) runCommands(ctx, sctx context.Context, outerReq *http.Request, resp *http.Response, deadlineHit func(error) bool) {
	ring := newEventRing()
	rs.onFrame = func(f *Frame) {
		ring.push(f, rs.st)
	}
	if rs.spec.HasCommandReply() {
		rs.res.HasReplySpec = true
	}
	if rs.spec.Step != "" {
		rs.res.Step = rs.spec.Step
	}

	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		rs.readBody(resp.Body, false, deadlineHit)
		rs.mu.Lock()
		end := rs.res.End
		rs.mu.Unlock()
		ring.closeStream(end)
	}()

	baseURL := rs.opts.BaseURL
	if baseURL == "" && outerReq != nil && outerReq.URL != nil {
		baseURL = outerReq.URL.Scheme + "://" + outerReq.URL.Host
	}

	var finalEnd string
	for i := range rs.spec.Commands {
		cmd := &rs.spec.Commands[i]
		switch cmd.Kind {
		case "hold":
			finalEnd = rs.execHold(ctx, sctx, ring, cmd.Hold)
		case "expect":
			finalEnd = rs.execExpect(ctx, sctx, ring, cmd)
		case "send":
			finalEnd = rs.execSend(ctx, sctx, ring, outerReq, baseURL, cmd)
		}
		if finalEnd != "" {
			break
		}
	}

	// Аккуратно останавливаем читателя перед фиксацией итогового End.
	_ = resp.Body.Close()
	<-readDone
	rs.mu.Lock()
	if finalEnd != "" {
		rs.res.End = finalEnd
	} else if rs.res.End == Error {
		// Встроенная или пользовательская ошибка потока уже сработала.
	} else if len(rs.spec.Commands) > 0 && rs.spec.Commands[len(rs.spec.Commands)-1].Kind == "hold" {
		rs.res.End = Held
	} else {
		rs.res.End = Done
	}
	rs.mu.Unlock()
}
