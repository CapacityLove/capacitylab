package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

func (s *Server) beginStream(w http.ResponseWriter, r *http.Request) (Profile, *lease, *prng, bool) {
	ordinal := s.nextRequestOrdinal(classStream)
	p, res := s.acquireSlot(r.Context(), classStream)
	if res.cancelled {
		return p, nil, nil, false
	}
	s.setWorkloadHeaders(w, p)
	s.streamRequests.Add(1)
	if res.rejected {
		writeJSON(w, res.status, map[string]any{"error": map[string]string{"code": "overloaded", "message": "synthetic capacity exhausted"}})
		return p, nil, nil, false
	}
	elapsed := s.elapsedSeconds()
	if p.Stream.HTTPErrorRatio > 0 &&
		ordinal >= uint64(p.Stream.HTTPErrorAfterRequests) &&
		elapsed >= p.Stream.HTTPErrorAfterS {
		errRNG := newPRNG(p.Seed^0x9e3779b97f4a7c15, classStream, ordinal)
		if errRNG.Float64() < p.Stream.HTTPErrorRatio {
			if p.Stream.HTTPErrorDelayMs > 0 && !sleepCtx(r.Context(), float64(p.Stream.HTTPErrorDelayMs)) {
				res.lease.Release()
				return p, nil, nil, false
			}
			if p.Stream.HTTPErrorRetryAfterS > 0 {
				w.Header().Set("Retry-After", strconv.Itoa(p.Stream.HTTPErrorRetryAfterS))
			}
			writeJSON(w, p.Stream.HTTPErrorStatus, map[string]any{"error": map[string]any{
				"type": "provider_error", "code": "stub_provider_error", "message": "synthetic provider error",
			}})
			res.lease.Release()
			return p, nil, nil, false
		}
	}
	return p, res.lease, newPRNG(p.Seed, classStream, ordinal), true
}

func (s *Server) streamFirstDelay(p Profile, lease *lease) float64 {
	base := timeAdjustedMs(float64(p.Stream.FirstMs), s.elapsedSeconds(), p)
	return scaledDelayMs(base, lease.Factor(), p.Stream.Capacity.DegradeCapMs)
}

func (s *Server) streamChunkDelay(p Profile) float64 {
	base := timeAdjustedMs(float64(p.Stream.ChunkMs), s.elapsedSeconds(), p)
	factor := s.currentStreamFactor()
	return scaledDelayMs(base, factor, p.Stream.Capacity.DegradeCapMs)
}

type streamPlan struct {
	chunks      int
	firstMs     float64
	chunkMs     float64
	firstJitter int
	chunkJitter int
}

// newStreamPlan snapshots per-request performance parameters: optional output
// length range, bimodal first/chunk bases and jitter spans. It consumes PRNG
// values only for configured random features so fixed profiles stay repeatable.
func newStreamPlan(s *StreamProfile, rng *prng) streamPlan {
	plan := streamPlan{
		chunks:      s.Chunks,
		firstMs:     float64(s.FirstMs),
		chunkMs:     float64(s.ChunkMs),
		firstJitter: s.FirstJitterMs,
		chunkJitter: s.ChunkJitterMs,
	}
	if s.ChunksMin > 0 && s.ChunksMax >= s.ChunksMin {
		span := s.ChunksMax - s.ChunksMin + 1
		plan.chunks = s.ChunksMin + int(rng.next()%uint64(span))
	}
	if s.FirstBimodalShare > 0 {
		if rng.Float64() < s.FirstBimodalShare {
			plan.firstMs = float64(s.FirstBimodalSlowMs)
		} else {
			plan.firstMs = float64(s.FirstBimodalFastMs)
		}
	}
	if s.ChunkBimodalShare > 0 {
		if rng.Float64() < s.ChunkBimodalShare {
			plan.chunkMs = float64(s.ChunkBimodalSlowMs)
		} else {
			plan.chunkMs = float64(s.ChunkBimodalFastMs)
		}
	}
	return plan
}

func (plan streamPlan) firstDelayMs(s *Server, p Profile, lease *lease, rng *prng) float64 {
	base := timeAdjustedMs(plan.firstMs, s.elapsedSeconds(), p)
	base += float64(rng.Jitter(plan.firstJitter))
	if base < 0 {
		base = 0
	}
	return scaledDelayMs(base, lease.Factor(), p.Stream.Capacity.DegradeCapMs)
}

func (plan streamPlan) chunkDelayMs(s *Server, p Profile, rng *prng) float64 {
	base := timeAdjustedMs(plan.chunkMs, s.elapsedSeconds(), p)
	base += float64(rng.Jitter(plan.chunkJitter))
	if base < 0 {
		base = 0
	}
	return scaledDelayMs(base, s.currentStreamFactor(), p.Stream.Capacity.DegradeCapMs)
}

type streamControl struct {
	p           *Profile
	lease       *lease
	ctx         context.Context
	dropEnabled bool
	dropAt      int
	errEnabled  bool
	errAt       int
	stalled     bool
	count       int
	errorFn     func() error
}

func newStreamControl(ctx context.Context, p *Profile, lease *lease, errorFn func() error) *streamControl {
	dropAt := p.Stream.DropAfter
	dropEnabled := dropAt > 0 || lease.Drop()
	return &streamControl{
		p:           p,
		lease:       lease,
		ctx:         ctx,
		dropEnabled: dropEnabled,
		dropAt:      dropAt,
		errEnabled:  p.Stream.ErrorAfter > 0,
		errAt:       p.Stream.ErrorAfter,
		errorFn:     errorFn,
	}
}

func (sc *streamControl) BeforeOutput() bool {
	if sc.dropEnabled && sc.dropAt == 0 {
		abortConnection()
		return false
	}
	return true
}

func (sc *streamControl) AfterOutput() bool {
	sc.count++
	if sc.errEnabled && sc.count == sc.errAt {
		if sc.errorFn != nil {
			_ = sc.errorFn()
		}
		return true
	}
	if sc.dropEnabled && sc.count == sc.dropAt {
		abortConnection()
		return true
	}
	if !sc.stalled && sc.p.Stream.StallAfter > 0 && sc.p.Stream.StallMs > 0 && sc.count == sc.p.Stream.StallAfter {
		sc.stalled = true
		if !sleepCtx(sc.ctx, float64(sc.p.Stream.StallMs)) {
			return true
		}
	}
	return false
}

func (sc *streamControl) outputTokens() int {
	if sc.p.Stream.OutputTokens > 0 {
		return sc.p.Stream.OutputTokens
	}
	return sc.count
}

func applyStreamAliases(p *StreamProfile, model string) (suppressContent bool) {
	m := strings.ToLower(model)
	if strings.Contains(m, "slow") {
		p.FirstMs = 80
		p.ChunkMs = 150
	}
	if strings.Contains(m, "fast") {
		p.FirstMs = 10
		p.ChunkMs = 5
	}
	if strings.Contains(m, "no-usage") {
		p.NoUsage = true
	}
	if strings.Contains(m, "length") {
		p.Finish = "length"
	}
	if strings.Contains(m, "reasoning") {
		p.Reasoning = true
	}
	if strings.Contains(m, "tool") {
		p.ToolCalls = true
		p.Finish = "tool_calls"
		suppressContent = true
	}
	if strings.Contains(m, "error") {
		p.ErrorAfter = 1
	}
	if strings.Contains(m, "drop") {
		p.DropAfter = 1
	}
	if strings.Contains(m, "filter") {
		p.Finish = "content_filter"
	}
	if strings.Contains(m, "empty") || strings.Contains(m, "no-output") {
		p.NoOutput = true
	}
	return suppressContent
}

func startSSE(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	flushWriter(w)
}

func writeSSEData(w http.ResponseWriter, data string) bool {
	_, err := fmt.Fprintf(w, "data: %s\n\n", data)
	if err != nil {
		return false
	}
	flushWriter(w)
	return true
}

func writeSSEEvent(w http.ResponseWriter, event, data string) bool {
	_, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, data)
	if err != nil {
		return false
	}
	flushWriter(w)
	return true
}

func streamErrorSSE(w http.ResponseWriter, style string) error {
	if style == "anthropic" {
		writeSSEEvent(w, "error", jsonEvent(map[string]any{
			"type": "error", "error": map[string]any{"type": "overloaded_error", "message": "stub error"},
		}))
		return io.EOF
	}
	writeSSEData(w, "{\"error\":{\"message\":\"stub error\",\"type\":\"overloaded_error\"}}")
	return io.EOF
}

func jsonString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func jsonEvent(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

type openAIRequest struct {
	Model         string `json:"model"`
	Stream        *bool  `json:"stream"`
	StreamOptions struct {
		IncludeUsage *bool `json:"include_usage"`
	} `json:"stream_options"`
	MaxTokens           int `json:"max_tokens"`
	MaxCompletionTokens int `json:"max_completion_tokens"`
}

func (s *Server) handleOpenAI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost && r.Method != http.MethodOptions {
		writeAPIError(w, &apiError{Status: 405, Code: "method_not_allowed", Message: "method not allowed"})
		return
	}
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	var req openAIRequest
	if err := decodeRequestBody(r, &req); err != nil {
		writeAPIError(w, badRequest("invalid_json", "invalid JSON: "+err.Error()))
		return
	}
	if req.Model == "" {
		req.Model = "default"
	}
	p, lease, rng, ok := s.beginStream(w, r)
	if !ok {
		return
	}
	defer lease.Release()
	model := req.Model
	suppress := applyStreamAliases(&p.Stream, model)
	plan := newStreamPlan(&p.Stream, rng)
	p.Stream.Chunks = plan.chunks
	maxTok := req.MaxTokens
	if maxTok == 0 {
		maxTok = req.MaxCompletionTokens
	}
	if maxTok > 0 && maxTok < p.Stream.Chunks {
		p.Stream.Chunks = maxTok
		if p.Stream.Finish == "stop" {
			p.Stream.Finish = "length"
		}
	}
	includeUsage := req.StreamOptions.IncludeUsage != nil && *req.StreamOptions.IncludeUsage
	stream := true
	if req.Stream != nil {
		stream = *req.Stream
	}
	created := time.Now().Unix()

	if !stream {
		if !sleepCtx(r.Context(), plan.firstDelayMs(s, p, lease, rng)) {
			return
		}
		var sb strings.Builder
		if !suppress && !p.Stream.NoOutput {
			for i := 0; i < p.Stream.Chunks; i++ {
				sb.WriteString(fmt.Sprintf("tok%d ", i+1))
			}
		}
		msg := map[string]any{"role": "assistant", "content": sb.String()}
		if p.Stream.Reasoning && !p.Stream.NoOutput {
			msg["reasoning_content"] = "thinking "
		}
		if p.Stream.ToolCalls && !p.Stream.NoOutput {
			msg["tool_calls"] = []any{map[string]any{
				"id": "call_1", "type": "function",
				"function": map[string]any{"name": "search", "arguments": "{\"city\":\"Moscow\"}"},
			}}
		}
		resp := map[string]any{
			"id": "chatcmpl-stand", "object": "chat.completion", "created": created, "model": model,
			"choices": []any{map[string]any{"index": 0, "message": msg, "finish_reason": p.Stream.Finish}},
		}
		if !p.Stream.NoUsage {
			out := p.Stream.OutputTokens
			if out == 0 {
				out = p.Stream.Chunks
			}
			resp["usage"] = map[string]any{"prompt_tokens": p.Stream.InputTokens, "completion_tokens": out, "total_tokens": p.Stream.InputTokens + out}
		}
		writeJSON(w, 200, resp)
		return
	}

	sc := newStreamControl(r.Context(), &p, lease, func() error { return streamErrorSSE(w, p.Stream.ErrorStyle) })
	startSSE(w)
	if !sc.BeforeOutput() {
		return
	}
	if !sleepCtx(r.Context(), plan.firstDelayMs(s, p, lease, rng)) {
		return
	}
	role := jsonEvent(map[string]any{
		"id": "chatcmpl-stand", "object": "chat.completion.chunk", "created": created, "model": model,
		"choices": []any{map[string]any{"index": 0, "delta": map[string]any{"role": "assistant"}, "finish_reason": nil}},
	})
	if !writeSSEData(w, role) {
		return
	}
	emitted := false
	emit := func(event map[string]any) bool {
		if emitted {
			if !sleepCtx(r.Context(), plan.chunkDelayMs(s, p, rng)) {
				return false
			}
		}
		if !writeSSEData(w, jsonEvent(event)) {
			return false
		}
		emitted = true
		return !sc.AfterOutput()
	}
	deltaChunk := func(delta map[string]any) map[string]any {
		return map[string]any{
			"id": "chatcmpl-stand", "object": "chat.completion.chunk", "created": created, "model": model,
			"choices": []any{map[string]any{"index": 0, "delta": delta, "finish_reason": nil}},
		}
	}
	if p.Stream.Reasoning && !p.Stream.NoOutput {
		if !emit(deltaChunk(map[string]any{"reasoning_content": "thinking "})) {
			return
		}
	}
	if !suppress && !p.Stream.NoOutput {
		for i := 0; i < p.Stream.Chunks; i++ {
			if !emit(deltaChunk(map[string]any{"content": fmt.Sprintf("tok%d ", i+1)})) {
				return
			}
		}
	}
	if p.Stream.ToolCalls && !p.Stream.NoOutput {
		if !emit(deltaChunk(map[string]any{"tool_calls": []any{map[string]any{
			"index": 0, "id": "call_1", "type": "function",
			"function": map[string]any{"name": "search", "arguments": "{\"city\":\"Moscow\"}"},
		}}})) {
			return
		}
	}
	finish := jsonEvent(map[string]any{
		"id": "chatcmpl-stand", "object": "chat.completion.chunk", "created": created, "model": model,
		"choices": []any{map[string]any{"index": 0, "delta": map[string]any{}, "finish_reason": p.Stream.Finish}},
	})
	if !writeSSEData(w, finish) {
		return
	}
	if includeUsage && !p.Stream.NoUsage {
		out := p.Stream.OutputTokens
		if out == 0 {
			out = sc.count
		}
		usage := jsonEvent(map[string]any{
			"id": "chatcmpl-stand", "object": "chat.completion.chunk", "created": created, "model": model,
			"choices": []any{}, "usage": map[string]any{"prompt_tokens": p.Stream.InputTokens, "completion_tokens": out, "total_tokens": p.Stream.InputTokens + out},
		})
		if !writeSSEData(w, usage) {
			return
		}
	}
	writeSSEData(w, "[DONE]")
}

func (s *Server) handleOllama(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost && r.Method != http.MethodOptions {
		writeAPIError(w, &apiError{Status: 405, Code: "method_not_allowed", Message: "method not allowed"})
		return
	}
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	var req struct {
		Model string `json:"model"`
	}
	if err := decodeRequestBody(r, &req); err != nil {
		writeAPIError(w, badRequest("invalid_json", "invalid JSON: "+err.Error()))
		return
	}
	p, lease, rng, ok := s.beginStream(w, r)
	if !ok {
		return
	}
	defer lease.Release()
	suppress := applyStreamAliases(&p.Stream, req.Model)
	plan := newStreamPlan(&p.Stream, rng)
	p.Stream.Chunks = plan.chunks
	sc := newStreamControl(r.Context(), &p, lease, func() error {
		_, err := io.WriteString(w, "{\"error\":\"stub error\"}\n")
		flushWriter(w)
		return err
	})
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.WriteHeader(http.StatusOK)
	flushWriter(w)
	if !sc.BeforeOutput() {
		return
	}
	emitted := false
	writeLine := func(v any) bool {
		if _, err := io.WriteString(w, jsonEvent(v)+"\n"); err != nil {
			return false
		}
		flushWriter(w)
		return true
	}
	emit := func(v any) bool {
		if !emitted {
			if !sleepCtx(r.Context(), plan.firstDelayMs(s, p, lease, rng)) {
				return false
			}
		} else {
			if !sleepCtx(r.Context(), plan.chunkDelayMs(s, p, rng)) {
				return false
			}
		}
		if !writeLine(v) {
			return false
		}
		emitted = true
		return !sc.AfterOutput()
	}
	if p.Stream.Reasoning && !p.Stream.NoOutput {
		if !emit(map[string]any{"message": map[string]any{"content": "", "thinking": "thinking "}, "done": false}) {
			return
		}
	}
	if !suppress && !p.Stream.NoOutput {
		for i := 0; i < p.Stream.Chunks; i++ {
			if !emit(map[string]any{"message": map[string]any{"content": fmt.Sprintf("tok%d ", i+1)}, "done": false}) {
				return
			}
		}
	}
	if p.Stream.ToolCalls && !p.Stream.NoOutput {
		if !emit(map[string]any{"message": map[string]any{"content": "", "tool_calls": []any{
			map[string]any{"function": map[string]any{"name": "search", "arguments": "{\"city\":\"Moscow\"}"}},
		}}, "done": false}) {
			return
		}
	}
	final := map[string]any{"message": map[string]any{"content": ""}, "done": true, "done_reason": p.Stream.Finish}
	if !p.Stream.NoUsage {
		out := p.Stream.OutputTokens
		if out == 0 {
			out = sc.count
		}
		final["eval_count"] = out
		final["prompt_eval_count"] = p.Stream.InputTokens
	}
	writeLine(final)
}

func (s *Server) handleGenericStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodPost {
		writeAPIError(w, &apiError{Status: 405, Code: "method_not_allowed", Message: "method not allowed"})
		return
	}
	p, lease, rng, ok := s.beginStream(w, r)
	if !ok {
		return
	}
	defer lease.Release()
	plan := newStreamPlan(&p.Stream, rng)
	p.Stream.Chunks = plan.chunks
	sc := newStreamControl(r.Context(), &p, lease, func() error { return streamErrorSSE(w, p.Stream.ErrorStyle) })
	startSSE(w)
	if !sc.BeforeOutput() {
		return
	}
	emitted := false
	for i := 1; i <= p.Stream.Chunks && !p.Stream.NoOutput; i++ {
		if !emitted {
			if !sleepCtx(r.Context(), plan.firstDelayMs(s, p, lease, rng)) {
				return
			}
		} else {
			if !sleepCtx(r.Context(), plan.chunkDelayMs(s, p, rng)) {
				return
			}
		}
		if !writeSSEData(w, fmt.Sprintf("chunk%d", i)) {
			return
		}
		emitted = true
		if sc.AfterOutput() {
			return
		}
	}
}

func (s *Server) handleDograhInit(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost && r.Method != http.MethodOptions {
		writeAPIError(w, &apiError{Status: 405, Code: "method_not_allowed", Message: "method not allowed"})
		return
	}
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	token := "emb_" + strings.ReplaceAll(newUUID(), "-", "")[:24]
	s.dograhMu.Lock()
	s.dograh[token] = &dograhSession{revision: 1}
	s.dograhMu.Unlock()
	writeJSON(w, 200, map[string]any{
		"session_token": token,
		"chat_session":  map[string]any{"revision": 1, "turns": []any{}},
	})
}

func (s *Server) handleDograhChat(w http.ResponseWriter, r *http.Request, token string) {
	if r.Method != http.MethodPost && r.Method != http.MethodOptions {
		writeAPIError(w, &apiError{Status: 405, Code: "method_not_allowed", Message: "method not allowed"})
		return
	}
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	s.dograhMu.Lock()
	_, exists := s.dograh[token]
	s.dograhMu.Unlock()
	if !exists {
		writeAPIError(w, &apiError{Status: 404, Code: "unknown_session", Message: "unknown Dograh session"})
		return
	}
	var body struct {
		Text             string `json:"text"`
		ExpectedRevision int    `json:"expected_revision"`
	}
	if err := decodeRequestBody(r, &body); err != nil {
		writeAPIError(w, badRequest("invalid_json", "invalid JSON: "+err.Error()))
		return
	}
	p, lease, rng, ok := s.beginStream(w, r)
	if !ok {
		return
	}
	defer lease.Release()
	plan := newStreamPlan(&p.Stream, rng)
	p.Stream.Chunks = plan.chunks
	s.dograhMu.Lock()
	sess := s.dograh[token]
	if sess == nil {
		s.dograhMu.Unlock()
		writeAPIError(w, &apiError{Status: 404, Code: "unknown_session", Message: "unknown Dograh session"})
		return
	}
	rev := sess.revision
	if body.ExpectedRevision > rev {
		rev = body.ExpectedRevision
	}
	sess.revision = rev + 1
	s.dograhMu.Unlock()
	sc := newStreamControl(r.Context(), &p, lease, func() error { return streamErrorSSE(w, p.Stream.ErrorStyle) })
	startSSE(w)
	if !sc.BeforeOutput() {
		return
	}
	sessionEvent := jsonEvent(map[string]any{"type": "session", "session_token": token, "session": map[string]any{"revision": rev}})
	if !writeSSEData(w, sessionEvent) {
		return
	}
	emitted := false
	emit := func(text string, index int) bool {
		if !emitted {
			if !sleepCtx(r.Context(), plan.firstDelayMs(s, p, lease, rng)) {
				return false
			}
		} else {
			if !sleepCtx(r.Context(), plan.chunkDelayMs(s, p, rng)) {
				return false
			}
		}
		ev := jsonEvent(map[string]any{"type": "message", "turn_id": "t", "index": index, "message": map[string]any{"text": text}})
		if !writeSSEData(w, ev) {
			return false
		}
		emitted = true
		return !sc.AfterOutput()
	}
	for i := 0; i < p.Stream.Chunks && !p.Stream.NoOutput; i++ {
		text := fmt.Sprintf("tok%d ", i-1)
		if i == 0 {
			text = "How can I "
		} else if i == 1 {
			text = "help you?"
		}
		if !emit(text, i) {
			return
		}
	}
	complete := map[string]any{"type": "complete", "session": map[string]any{"revision": rev + 1}}
	if !p.Stream.NoUsage {
		complete["usage"] = map[string]any{"input_tokens": p.Stream.InputTokens, "output_tokens": sc.outputTokens()}
	}
	writeSSEData(w, jsonEvent(complete))
}

func parseQueryInt(r *http.Request, name string, def int) (int, error) {
	raw := r.URL.Query().Get(name)
	if raw == "" {
		return def, nil
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 0 {
		return 0, fmt.Errorf("%s must be a non-negative integer", name)
	}
	return n, nil
}

func (s *Server) handleEventsStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeAPIError(w, &apiError{Status: 405, Code: "method_not_allowed", Message: "method not allowed"})
		return
	}
	session := r.URL.Query().Get("session")
	if session == "" {
		session = "default"
	}
	events, err := parseQueryInt(r, "events", 5)
	if err != nil || events <= 0 {
		writeAPIError(w, badRequest("invalid_query", "events must be a positive integer"))
		return
	}
	everyMs, err := parseQueryInt(r, "every_ms", 50)
	if err != nil {
		writeAPIError(w, badRequest("invalid_query", err.Error()))
		return
	}
	dropAt, err := parseQueryInt(r, "drop_after", 0)
	if err != nil {
		writeAPIError(w, badRequest("invalid_query", err.Error()))
		return
	}
	lastID := 0
	hasLastID := false
	if h := strings.TrimSpace(r.Header.Get("Last-Event-ID")); h != "" {
		if n, err := strconv.Atoi(h); err == nil && n >= 0 {
			lastID = n
			hasLastID = true
		}
	}
	p, lease, _, ok := s.beginStream(w, r)
	if !ok {
		return
	}
	defer lease.Release()
	now := s.now()
	s.reconnectMu.Lock()
	for k, sess := range s.reconnect {
		if now.After(sess.expires) {
			delete(s.reconnect, k)
		}
	}
	sess := s.reconnect[session]
	if sess == nil {
		sess = &reconnectSession{}
		s.reconnect[session] = sess
	}
	reconnected := false
	start := 1
	if hasLastID && sess.delivered > 0 && lastID <= sess.delivered && lastID <= events {
		start = lastID + 1
		reconnected = true
	}
	dropUsed := sess.dropUsed
	sess.expires = now.Add(60 * time.Second)
	s.reconnectMu.Unlock()
	defer func() {
		s.reconnectMu.Lock()
		if cur := s.reconnect[session]; cur == sess {
			sess.expires = s.now().Add(60 * time.Second)
		}
		s.reconnectMu.Unlock()
	}()
	startSSE(w)
	if start <= events {
		if !sleepCtx(r.Context(), s.streamFirstDelay(p, lease)) {
			return
		}
	}
	for i := start; i <= events; i++ {
		if i > start && everyMs > 0 {
			if !sleepCtx(r.Context(), float64(everyMs)) {
				return
			}
		}
		frame := fmt.Sprintf("id: %d\ndata: chunk%d\n\n", i, i)
		if i == start {
			frame = fmt.Sprintf("id: %d\nretry: 1000\ndata: chunk%d\n\n", i, i)
		}
		if _, err := io.WriteString(w, frame); err != nil {
			return
		}
		flushWriter(w)
		s.reconnectMu.Lock()
		sess.delivered = i
		s.reconnectMu.Unlock()
		if dropAt > 0 && !dropUsed && !reconnected && i == dropAt {
			s.reconnectMu.Lock()
			sess.dropUsed = true
			sess.dropped = true
			s.reconnectMu.Unlock()
			abortConnection()
			return
		}
	}
	s.reconnectMu.Lock()
	sess.delivered = events
	sess.done = true
	s.reconnectMu.Unlock()
}

func (s *Server) handleMCPSSE(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeAPIError(w, &apiError{Status: 405, Code: "method_not_allowed", Message: "method not allowed"})
		return
	}
	session := r.URL.Query().Get("session")
	if session == "" {
		writeAPIError(w, badRequest("invalid_query", "session is required"))
		return
	}
	p, lease, _, ok := s.beginStream(w, r)
	if !ok {
		return
	}
	defer lease.Release()
	cs := &commandSession{ch: make(chan commandItem, 64)}
	s.commandsMu.Lock()
	s.commands[session] = cs
	s.commandsMu.Unlock()
	defer func() {
		s.commandsMu.Lock()
		if s.commands[session] == cs {
			delete(s.commands, session)
		}
		s.commandsMu.Unlock()
	}()
	startSSE(w)
	if !writeSSEEvent(w, "endpoint", "/mcp/messages/"+session) {
		return
	}
	out := make(chan commandItem)
	var wg sync.WaitGroup
	ctx, cancel := context.WithCancel(r.Context())
	defer func() {
		cancel()
		wg.Wait()
	}()
	for {
		select {
		case <-ctx.Done():
			return
		case item := <-cs.ch:
			wg.Add(1)
			go func(it commandItem) {
				defer wg.Done()
				if !sleepCtx(ctx, float64(p.Stream.CommandReplyMs)) {
					return
				}
				select {
				case out <- it:
				case <-ctx.Done():
				}
			}(item)
		case item := <-out:
			idJSON, _ := json.Marshal(item.id)
			payload := fmt.Sprintf("{\"id\":%s,\"ok\":true,\"session\":%s}", idJSON, jsonString(session))
			if !writeSSEEvent(w, "reply", payload) {
				return
			}
		}
	}
}

func (s *Server) handleMCPMessage(w http.ResponseWriter, r *http.Request, session string) {
	if r.Method != http.MethodPost {
		writeAPIError(w, &apiError{Status: 405, Code: "method_not_allowed", Message: "method not allowed"})
		return
	}
	body, apiErr := readLimitedBody(w, r, 64*1024)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	raw, err := parseJSONValue(body)
	if err != nil {
		writeAPIError(w, badRequest("invalid_json", "invalid JSON: "+err.Error()))
		return
	}
	obj, ok := raw.(map[string]any)
	if !ok {
		writeAPIError(w, badRequest("invalid_command", "command body must be an object"))
		return
	}
	id, has := obj["id"]
	if !has {
		writeAPIError(w, badRequest("invalid_command", "command requires id"))
		return
	}
	switch id.(type) {
	case string, json.Number:
	default:
		writeAPIError(w, badRequest("invalid_command", "command id must be a string or number"))
		return
	}
	s.commandsMu.Lock()
	cs := s.commands[session]
	s.commandsMu.Unlock()
	if cs == nil {
		writeAPIError(w, &apiError{Status: 404, Code: "unknown_session", Message: "no open SSE session"})
		return
	}
	select {
	case cs.ch <- commandItem{id: id}:
	default:
		writeAPIError(w, &apiError{Status: 429, Code: "too_many_commands", Message: "more than 64 commands pending"})
		return
	}
	writeJSON(w, 202, map[string]any{"accepted": true})
}
