package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"strings"
	"time"
)

func (s *Server) elapsedSeconds() float64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.now().Sub(s.start).Seconds()
}

func (s *Server) beginHTTP(w http.ResponseWriter, r *http.Request) (Profile, *lease, *prng, bool) {
	ordinal := s.nextRequestOrdinal(classHTTP)
	p, res := s.acquireSlot(r.Context(), classHTTP)
	if res.cancelled {
		return p, nil, nil, false
	}
	s.setWorkloadHeaders(w, p)
	s.httpRequests.Add(1)
	if res.rejected {
		writeJSON(w, res.status, map[string]any{"error": map[string]string{"code": "overloaded", "message": "synthetic capacity exhausted"}})
		return p, nil, nil, false
	}
	return p, res.lease, newPRNG(p.Seed, classHTTP, ordinal), true
}

func sleepCtx(ctx context.Context, ms float64) bool {
	if ms <= 0 {
		select {
		case <-ctx.Done():
			return false
		default:
			return true
		}
	}
	return waitCtx(ctx, time.Duration(ms*float64(time.Millisecond)))
}

func timeAdjustedMs(base float64, elapsed float64, p Profile) float64 {
	if p.DriftMsPerSec > 0 {
		base += p.DriftMsPerSec * elapsed
	}
	if p.ChangepointAfterS > 0 && elapsed >= p.ChangepointAfterS {
		base += float64(p.ChangepointDeltaMs)
	}
	if p.SpikePeriodS > 0 && p.SpikeMs > 0 {
		phase := math.Mod(elapsed, p.SpikePeriodS)
		if phase < 0 {
			phase += p.SpikePeriodS
		}
		if phase*1000 < float64(p.SpikeWindowMs) {
			base += float64(p.SpikeMs)
		}
	}
	if base < 0 {
		return 0
	}
	return base
}

func scaledDelayMs(base, factor float64, capMs int) float64 {
	if base <= 0 {
		return 0
	}
	out := base
	if factor > 1 {
		out = base * factor
	}
	if capMs >= 0 && out > float64(capMs) {
		out = float64(capMs)
	}
	if out < 0 {
		return 0
	}
	return out
}

func httpEffectiveDelayMs(p Profile, elapsed float64, factor float64, rng *prng) float64 {
	base := float64(p.HTTP.DelayMs)
	if p.HTTP.BimodalShare > 0 && rng.Float64() < p.HTTP.BimodalShare {
		base = float64(p.HTTP.BimodalSlowMs)
	} else if p.HTTP.BimodalShare > 0 {
		base = float64(p.HTTP.BimodalFastMs)
	}
	base = timeAdjustedMs(base, elapsed, p)
	if p.HTTP.JitterMs > 0 {
		base += float64(rng.Jitter(p.HTTP.JitterMs))
		if base < 0 {
			base = 0
		}
	}
	return scaledDelayMs(base, factor, p.HTTP.Capacity.DegradeCapMs)
}

func httpBodyDelayMs(p Profile, factor float64) float64 {
	base := timeAdjustedMs(float64(p.HTTP.BodyMs), 0, p)
	return scaledDelayMs(base, factor, p.HTTP.Capacity.DegradeCapMs)
}

func abortConnection() {
	panic(http.ErrAbortHandler)
}

func flushWriter(w http.ResponseWriter) {
	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}
}

func (s *Server) writeHTTPBody(w http.ResponseWriter, r *http.Request, p Profile, lease *lease, contentType string, chunks []string, bodyMs float64) bool {
	drop := lease != nil && lease.Drop()
	dropAt := p.HTTP.Capacity.DropAfter
	if drop && dropAt == 0 {
		abortConnection()
		return false
	}
	if contentType != "" {
		w.Header().Set("Content-Type", contentType)
	}
	if p.HTTP.CloseConnection {
		w.Header().Set("Connection", "close")
	}
	if len(chunks) == 0 {
		chunks = []string{""}
	}
	w.WriteHeader(http.StatusOK)
	flushWriter(w)
	for i, chunk := range chunks {
		if i > 0 && bodyMs > 0 {
			if !sleepCtx(r.Context(), bodyMs) {
				return false
			}
		}
		if _, err := io.WriteString(w, chunk); err != nil {
			return false
		}
		flushWriter(w)
		if drop && dropAt > 0 && i+1 == dropAt {
			abortConnection()
			return false
		}
	}
	return true
}

func bodyChunks(p Profile, content []byte) []string {
	n := p.HTTP.BodyChunks
	if n <= 0 {
		return []string{string(content)}
	}
	if len(content) == 0 {
		content = []byte("{}")
	}
	out := make([]string, 0, n)
	for i := 0; i < n; i++ {
		start := len(content) * i / n
		end := len(content) * (i + 1) / n
		if end <= start {
			out = append(out, fmt.Sprintf("chunk%d", i+1))
		} else {
			out = append(out, string(content[start:end]))
		}
	}
	return out
}

func (s *Server) handleWork(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodPost && r.Method != http.MethodOptions {
		writeAPIError(w, &apiError{Status: 405, Code: "method_not_allowed", Message: "method not allowed"})
		return
	}
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	p, lease, rng, ok := s.beginHTTP(w, r)
	if !ok {
		return
	}
	defer lease.Release()
	elapsed := s.elapsedSeconds()
	factor := lease.Factor()

	hang := p.HTTP.HangRatio > 0 && rng.Float64() < p.HTTP.HangRatio
	errPick := p.HTTP.ErrorRatio > 0 && rng.Float64() < p.HTTP.ErrorRatio
	errorActive := elapsed >= p.HTTP.ErrorAfterS

	if hang {
		if !sleepCtx(r.Context(), float64(p.HTTP.HangMs)) {
			return
		}
		writeJSON(w, p.HTTP.ErrorStatus, map[string]any{"error": "stub hang"})
		return
	}
	if errPick && errorActive {
		if !sleepCtx(r.Context(), float64(p.HTTP.ErrorDelayMs)) {
			return
		}
		writeJSON(w, p.HTTP.ErrorStatus, map[string]any{"error": "stub error"})
		return
	}

	delayMs := httpEffectiveDelayMs(p, elapsed, factor, rng)
	if !sleepCtx(r.Context(), delayMs) {
		return
	}
	body := []byte("{\"ok\":true}")
	bodyMs := httpBodyDelayMs(p, factor)
	if lease.Drop() {
		abortAfter := p.HTTP.Capacity.DropAfter
		if abortAfter == 0 {
			abortConnection()
			return
		}
		if !s.writeHTTPBody(w, r, p, lease, "application/json", bodyChunks(p, body), bodyMs) {
			return
		}
		return
	}
	s.writeHTTPBody(w, r, p, lease, "application/json", bodyChunks(p, body), bodyMs)
}

func (s *Server) handleCache(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodPost {
		writeAPIError(w, &apiError{Status: 405, Code: "method_not_allowed", Message: "method not allowed"})
		return
	}
	p, lease, rng, ok := s.beginHTTP(w, r)
	if !ok {
		return
	}
	defer lease.Release()
	hit := p.HTTP.CacheShare > 0 && rng.Float64() < p.HTTP.CacheShare
	if hit {
		w.Header().Set("x-cache", "HIT")
		w.Header().Set("age", "30")
	} else {
		w.Header().Set("x-cache", "MISS")
	}
	body := []byte("{\"ok\":true}")
	factor := lease.Factor()
	bodyMs := httpBodyDelayMs(p, factor)
	s.writeHTTPBody(w, r, p, lease, "application/json", bodyChunks(p, body), bodyMs)
}

func (s *Server) handlePayload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodPost {
		writeAPIError(w, &apiError{Status: 405, Code: "method_not_allowed", Message: "method not allowed"})
		return
	}
	p, lease, _, ok := s.beginHTTP(w, r)
	if !ok {
		return
	}
	defer lease.Release()
	s.payloadMu.Lock()
	completed := s.payloadCompleted
	s.payloadMu.Unlock()
	size := p.HTTP.PayloadBaseBytes
	if p.HTTP.PayloadAfterRequests > 0 && completed >= p.HTTP.PayloadAfterRequests {
		size = int(math.Round(float64(p.HTTP.PayloadBaseBytes) * p.HTTP.PayloadChangeRatio))
	}
	if size < 0 {
		size = 0
	}
	if size > 1048576 {
		size = 1048576
	}
	body := []byte(strings.Repeat("a", size))
	factor := lease.Factor()
	bodyMs := httpBodyDelayMs(p, factor)
	okWrite := s.writeHTTPBody(w, r, p, lease, "application/octet-stream", bodyChunks(p, body), bodyMs)
	if okWrite {
		s.payloadMu.Lock()
		s.payloadCompleted++
		s.payloadMu.Unlock()
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeAPIError(w, &apiError{Status: 405, Code: "method_not_allowed", Message: "method not allowed"})
		return
	}
	w.Header().Set("Content-Type", "text/plain")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = io.WriteString(w, "ok\n")
	}
}

func (s *Server) handleProof(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeAPIError(w, &apiError{Status: 405, Code: "method_not_allowed", Message: "method not allowed"})
		return
	}
	if s.cfg.HostProof == "" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/plain")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = io.WriteString(w, s.cfg.HostProof)
	}
}

func decodeRequestBody(r *http.Request, v any) error {
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return err
	}
	if len(strings.TrimSpace(string(body))) == 0 {
		return nil
	}
	return json.Unmarshal(body, v)
}
