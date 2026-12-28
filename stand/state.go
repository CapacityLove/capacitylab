package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type HostGuardThresholds struct {
	Goroutines int    `json:"goroutines"`
	RSSBytes   uint64 `json:"rss_bytes"`
}

type HostGuardStatus struct {
	Status     string              `json:"status"`
	Goroutines int                 `json:"goroutines"`
	RSSBytes   uint64              `json:"rss_bytes"`
	Thresholds HostGuardThresholds `json:"thresholds"`
}

type hostGuardState struct {
	warned bool
}

type Config struct {
	ListenAddr      string
	ControlToken    string
	HostProof       string
	GuardGoroutines int
	GuardRSSBytes   uint64
}

func ConfigFromEnv() (Config, error) {
	cfg := Config{
		ListenAddr:      os.Getenv("LISTEN_ADDR"),
		ControlToken:    os.Getenv("CONTROL_TOKEN"),
		HostProof:       os.Getenv("HOST_PROOF"),
		GuardGoroutines: 2000,
		GuardRSSBytes:   268435456,
	}
	if cfg.ListenAddr == "" {
		cfg.ListenAddr = ":8080"
	}
	if v := os.Getenv("STUB_HOST_GUARD_GOROUTINES"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n <= 0 {
			return Config{}, fmt.Errorf("STUB_HOST_GUARD_GOROUTINES must be a positive integer")
		}
		cfg.GuardGoroutines = n
	}
	if v := os.Getenv("STUB_HOST_GUARD_RSS_BYTES"); v != "" {
		n, err := strconv.ParseUint(v, 10, 64)
		if err != nil || n == 0 {
			return Config{}, fmt.Errorf("STUB_HOST_GUARD_RSS_BYTES must be a positive integer")
		}
		cfg.GuardRSSBytes = n
	}
	if !isLoopbackListen(cfg.ListenAddr) && cfg.ControlToken == "" {
		return Config{}, fmt.Errorf("CONTROL_TOKEN is required when LISTEN_ADDR is not loopback")
	}
	proof, err := normalizeProof(cfg.HostProof)
	if err != nil {
		return Config{}, err
	}
	cfg.HostProof = proof
	return cfg, nil
}

func isLoopbackListen(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		host = addr
	}
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}

func normalizeProof(raw string) (string, error) {
	if raw == "" {
		return "", nil
	}
	// Accept literal backslash-n as a convenience for single-line environment
	// definitions, then normalize line endings and trim blank lines.
	raw = strings.ReplaceAll(raw, "\\n", "\n")
	raw = strings.ReplaceAll(raw, "\r\n", "\n")
	lines := strings.Split(raw, "\n")
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line != "" {
			out = append(out, line)
		}
	}
	res := strings.Join(out, "\n")
	if len(res) > 0 {
		res += "\n"
	}
	if len(res) > 4096 {
		return "", fmt.Errorf("HOST_PROOF exceeds 4 KiB")
	}
	return res, nil
}

type Server struct {
	cfg Config

	mu       sync.Mutex
	profile  Profile
	revision int64
	stateID  string
	start    time.Time

	httpPool   poolState
	streamPool poolState

	httpOrdinal    atomic.Uint64
	streamOrdinal  atomic.Uint64
	httpRequests   atomic.Int64
	streamRequests atomic.Int64

	payloadMu        sync.Mutex
	payloadCompleted int

	guard hostGuardState

	dograhMu sync.Mutex
	dograh   map[string]*dograhSession

	reconnectMu sync.Mutex
	reconnect   map[string]*reconnectSession

	commandsMu sync.Mutex
	commands   map[string]*commandSession

	now func() time.Time
}

type dograhSession struct {
	revision int
}

type reconnectSession struct {
	expires   time.Time
	delivered int
	dropped   bool
	dropUsed  bool
	done      bool
}

type commandSession struct {
	ch chan commandItem
}

type commandItem struct {
	id any
}

func NewServer(cfg Config) *Server {
	if cfg.HostProof != "" {
		if p, err := normalizeProof(cfg.HostProof); err == nil {
			cfg.HostProof = p
		}
	}
	if cfg.GuardGoroutines == 0 {
		cfg.GuardGoroutines = 2000
	}
	if cfg.GuardRSSBytes == 0 {
		cfg.GuardRSSBytes = 268435456
	}
	now := time.Now
	s := &Server{
		cfg:       cfg,
		profile:   DefaultProfile(),
		revision:  1,
		stateID:   newUUID(),
		start:     now(),
		dograh:    map[string]*dograhSession{},
		reconnect: map[string]*reconnectSession{},
		commands:  map[string]*commandSession{},
		now:       now,
	}
	s.httpPool.freed = make(chan struct{})
	s.streamPool.freed = make(chan struct{})
	return s
}

func newUUID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%032x", time.Now().UnixNano())
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	dst := make([]byte, 36)
	hex.Encode(dst[0:8], b[0:4])
	dst[8] = '-'
	hex.Encode(dst[9:13], b[4:6])
	dst[13] = '-'
	hex.Encode(dst[14:18], b[6:8])
	dst[18] = '-'
	hex.Encode(dst[19:23], b[8:10])
	dst[23] = '-'
	hex.Encode(dst[24:36], b[10:16])
	return string(dst)
}

func (s *Server) poolFor(cls class) *poolState {
	if cls == classHTTP {
		return &s.httpPool
	}
	return &s.streamPool
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeAPIError(w http.ResponseWriter, err *apiError) {
	writeJSON(w, err.Status, map[string]any{"error": map[string]string{"code": err.Code, "message": err.Message}})
}

func (s *Server) checkAuth(w http.ResponseWriter, r *http.Request) bool {
	if s.cfg.ControlToken == "" {
		return true
	}
	got := r.Header.Get("Authorization")
	want := "Bearer " + s.cfg.ControlToken
	if subtle.ConstantTimeCompare([]byte(got), []byte(want)) != 1 {
		writeAPIError(w, &apiError{Status: 401, Code: "unauthorized", Message: "authorization required"})
		return false
	}
	return true
}

func readLimitedBody(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, *apiError) {
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	b, err := io.ReadAll(r.Body)
	if err != nil {
		var mbe *http.MaxBytesError
		if errorsAs(err, &mbe) {
			return nil, &apiError{Status: 413, Code: "body_too_large", Message: "request body exceeds 64 KiB"}
		}
		return nil, badRequest("invalid_body", "cannot read request body")
	}
	return b, nil
}

func (s *Server) setWorkloadHeaders(w http.ResponseWriter, p Profile) {
	s.mu.Lock()
	rev := s.revision
	id := s.stateID
	s.mu.Unlock()
	w.Header().Set("x-stub-revision", strconv.FormatInt(rev, 10))
	w.Header().Set("x-stub-state-id", id)
}

func (s *Server) mutateControl(w http.ResponseWriter, r *http.Request, patch bool) {
	if !s.checkAuth(w, r) {
		return
	}
	body, apiErr := readLimitedBody(w, r, 64*1024)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	s.mu.Lock()
	current := s.profile
	s.mu.Unlock()
	var candidate Profile
	var err error
	if patch {
		candidate, err = decodeProfile(body, current, false)
	} else {
		candidate, err = decodeProfile(body, current, true)
	}
	if err != nil {
		if ae, ok := err.(*apiError); ok {
			writeAPIError(w, ae)
		} else {
			writeAPIError(w, badRequest("invalid_profile", err.Error()))
		}
		return
	}
	s.mu.Lock()
	if s.httpPool.active > 0 || s.httpPool.queued > 0 || s.streamPool.active > 0 || s.streamPool.queued > 0 {
		s.mu.Unlock()
		writeAPIError(w, &apiError{Status: 409, Code: "busy", Message: "cannot mutate while requests are active or queued"})
		return
	}
	s.profile = candidate
	s.revision++
	resp := controlResponse{Revision: s.revision, StateID: s.stateID, Profile: s.profile}
	s.mu.Unlock()
	writeJSON(w, 200, resp)
}

type controlResponse struct {
	Revision int64   `json:"revision"`
	StateID  string  `json:"state_id"`
	Profile  Profile `json:"profile"`
}

func (s *Server) handleControl(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		if !s.checkAuth(w, r) {
			return
		}
		s.mu.Lock()
		resp := controlResponse{Revision: s.revision, StateID: s.stateID, Profile: s.profile}
		s.mu.Unlock()
		writeJSON(w, 200, resp)
		return
	}
	if r.Method == http.MethodPut {
		s.mutateControl(w, r, false)
		return
	}
	if r.Method == http.MethodPatch {
		s.mutateControl(w, r, true)
		return
	}
	writeAPIError(w, &apiError{Status: 405, Code: "method_not_allowed", Message: "method not allowed"})
}

func (s *Server) handleReset(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeAPIError(w, &apiError{Status: 405, Code: "method_not_allowed", Message: "method not allowed"})
		return
	}
	if !s.checkAuth(w, r) {
		return
	}
	body, apiErr := readLimitedBody(w, r, 64*1024)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	resetDefaults := false
	if len(strings.TrimSpace(string(body))) > 0 {
		raw, err := parseJSONValue(body)
		if err != nil {
			writeAPIError(w, badRequest("invalid_json", "invalid JSON: "+err.Error()))
			return
		}
		m, ok := raw.(map[string]any)
		if !ok || len(m) != 1 {
			writeAPIError(w, badRequest("invalid_reset", "reset body must be empty or {\"profile\":\"defaults\"}"))
			return
		}
		v, ok := m["profile"].(string)
		if !ok || v != "defaults" {
			writeAPIError(w, badRequest("invalid_reset", "reset body must be empty or {\"profile\":\"defaults\"}"))
			return
		}
		resetDefaults = true
	}
	s.mu.Lock()
	if s.httpPool.active > 0 || s.httpPool.queued > 0 || s.streamPool.active > 0 || s.streamPool.queued > 0 {
		s.mu.Unlock()
		writeAPIError(w, &apiError{Status: 409, Code: "busy", Message: "cannot reset while requests are active or queued"})
		return
	}
	if resetDefaults {
		s.profile = DefaultProfile()
		s.revision++
	}
	s.stateID = newUUID()
	s.start = s.now()
	s.httpOrdinal.Store(0)
	s.streamOrdinal.Store(0)
	s.httpRequests.Store(0)
	s.streamRequests.Store(0)
	s.payloadMu.Lock()
	s.payloadCompleted = 0
	s.payloadMu.Unlock()
	s.guard.warned = false
	s.mu.Unlock()
	s.dograhMu.Lock()
	s.dograh = map[string]*dograhSession{}
	s.dograhMu.Unlock()
	s.reconnectMu.Lock()
	s.reconnect = map[string]*reconnectSession{}
	s.reconnectMu.Unlock()
	s.commandsMu.Lock()
	s.commands = map[string]*commandSession{}
	s.commandsMu.Unlock()
	s.mu.Lock()
	resp := controlResponse{Revision: s.revision, StateID: s.stateID, Profile: s.profile}
	s.mu.Unlock()
	writeJSON(w, 200, resp)
}

type classStatus struct {
	Slots  int `json:"slots"`
	Active int `json:"active"`
	Queued int `json:"queued"`
}

func readRSSBytes() uint64 {
	b, err := os.ReadFile("/proc/self/statm")
	if err != nil {
		return 0
	}
	fields := strings.Fields(string(b))
	if len(fields) < 2 {
		return 0
	}
	pages, err := strconv.ParseUint(fields[1], 10, 64)
	if err != nil {
		return 0
	}
	return pages * uint64(os.Getpagesize())
}

func evaluateHostGuard(g *hostGuardState, goroutines int, rss uint64, th HostGuardThresholds) string {
	if goroutines > th.Goroutines || rss > th.RSSBytes {
		g.warned = true
	}
	if g.warned {
		return "warned"
	}
	return "normal"
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeAPIError(w, &apiError{Status: 405, Code: "method_not_allowed", Message: "method not allowed"})
		return
	}
	goroutines := runtime.NumGoroutine()
	rss := readRSSBytes()
	th := HostGuardThresholds{Goroutines: s.cfg.GuardGoroutines, RSSBytes: s.cfg.GuardRSSBytes}
	s.mu.Lock()
	p := s.profile
	elapsed := s.now().Sub(s.start).Seconds()
	hp := s.httpPool
	sp := s.streamPool
	guardStatus := evaluateHostGuard(&s.guard, goroutines, rss, th)
	resp := map[string]any{
		"revision":  s.revision,
		"state_id":  s.stateID,
		"elapsed_s": elapsed,
		"classes": map[string]any{
			"http":   classStatus{Slots: p.HTTP.Capacity.Slots, Active: hp.active, Queued: hp.queued},
			"stream": classStatus{Slots: p.Stream.Capacity.Slots, Active: sp.active, Queued: sp.queued},
		},
		"requests": map[string]any{
			"http":   s.httpRequests.Load(),
			"stream": s.streamRequests.Load(),
		},
		"synthetic_saturated": map[string]bool{
			"http":   p.HTTP.Capacity.Slots > 0 && (hp.active >= p.HTTP.Capacity.Slots || hp.queued > 0),
			"stream": p.Stream.Capacity.Slots > 0 && (sp.active >= p.Stream.Capacity.Slots || sp.queued > 0),
		},
		"host_guard": HostGuardStatus{Status: guardStatus, Goroutines: goroutines, RSSBytes: rss, Thresholds: th},
	}
	s.mu.Unlock()
	writeJSON(w, 200, resp)
}

func errorsAs(err error, target any) bool {
	if e, ok := err.(*http.MaxBytesError); ok {
		if t, ok := target.(**http.MaxBytesError); ok {
			*t = e
			return true
		}
	}
	return false
}
