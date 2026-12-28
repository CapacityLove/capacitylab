package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"capacitylab.dev/stand/ws/media"
	"github.com/gorilla/websocket"
	"github.com/livekit/protocol/auth"
)

//go:embed clips/speech.ogg
var clips embed.FS

var silenceFrame = []byte{0xf8, 0xff, 0xfe}

type Profile struct {
	ReplyDelayMs   int `json:"reply_delay_ms"`
	PushIntervalMs int `json:"push_interval_ms"`
}

func defaultProfile() Profile { return Profile{} }

type Server struct {
	mu       sync.Mutex
	profile  Profile
	revision int64
	stateID  string
	start    time.Time
	proof    string
	token    string

	livekitURL       string
	livekitAPIKey    string
	livekitAPISecret string
	agents           map[string]*agentRun

	wsMu      sync.Mutex
	wsRooms   map[string]map[*wsClient]struct{}
	wsClients map[*wsClient]struct{}
	active    atomic.Int64
}

type wsClient struct {
	conn    *websocket.Conn
	writeMu sync.Mutex
	mu      sync.Mutex
	room    string
	joined  bool
}

func (c *wsClient) setRoom(room string) {
	c.mu.Lock()
	c.room = room
	c.joined = room != ""
	c.mu.Unlock()
}

func (c *wsClient) currentRoom() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.room
}

func (c *wsClient) writeJSON(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return c.writeText(b)
}

func (c *wsClient) writeText(b []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_ = c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return c.conn.WriteMessage(websocket.TextMessage, b)
}

type agentRun struct {
	ready  chan struct{}
	err    error
	cancel context.CancelFunc
	done   chan struct{}
}

func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func isLoopbackListen(addr string) bool {
	return strings.HasPrefix(addr, "127.0.0.1:") || strings.HasPrefix(addr, "localhost:") || strings.HasPrefix(addr, "[::1]:")
}

func normalizeProof(raw string) string {
	raw = strings.ReplaceAll(raw, "\\n", "\n")
	raw = strings.ReplaceAll(raw, "\r\n", "\n")
	var out []string
	for _, line := range strings.Split(raw, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			out = append(out, line)
		}
	}
	res := strings.Join(out, "\n")
	if res != "" {
		res += "\n"
	}
	return res
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, map[string]any{"error": map[string]string{"code": code, "message": msg}})
}

func (s *Server) auth(w http.ResponseWriter, r *http.Request) bool {
	if s.token == "" {
		return true
	}
	got := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	if got == s.token {
		return true
	}
	writeErr(w, 401, "unauthorized", "control token required")
	return false
}

func validateProfile(p *Profile) error {
	if p.ReplyDelayMs < 0 || p.ReplyDelayMs > 60000 {
		return errors.New("reply_delay_ms must be in [0,60000]")
	}
	if p.PushIntervalMs < 0 || p.PushIntervalMs > 60000 {
		return errors.New("push_interval_ms must be in [0,60000]")
	}
	return nil
}

func (s *Server) handleControl(w http.ResponseWriter, r *http.Request) {
	if !s.auth(w, r) {
		return
	}
	switch r.Method {
	case http.MethodGet:
		s.mu.Lock()
		resp := map[string]any{"revision": s.revision, "state_id": s.stateID, "profile": s.profile}
		s.mu.Unlock()
		writeJSON(w, 200, resp)
	case http.MethodPut:
		defer r.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(r.Body, 64<<10))
		var p Profile
		dec := json.NewDecoder(bytes.NewReader(body))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&p); err != nil {
			writeErr(w, 400, "invalid_profile", err.Error())
			return
		}
		if err := validateProfile(&p); err != nil {
			writeErr(w, 400, "invalid_profile", err.Error())
			return
		}
		s.mu.Lock()
		s.profile = p
		s.revision++
		resp := map[string]any{"revision": s.revision, "state_id": s.stateID, "profile": s.profile}
		s.mu.Unlock()
		writeJSON(w, 200, resp)
	default:
		writeErr(w, 405, "method_not_allowed", "method not allowed")
	}
}

func (s *Server) handleReset(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, 405, "method_not_allowed", "method not allowed")
		return
	}
	if !s.auth(w, r) {
		return
	}
	body, _ := io.ReadAll(io.LimitReader(r.Body, 64<<10))
	resetProfile := false
	if strings.TrimSpace(string(body)) != "" {
		var b struct {
			Profile string `json:"profile"`
		}
		if err := json.Unmarshal(body, &b); err != nil || b.Profile != "defaults" {
			writeErr(w, 400, "invalid_reset", "reset body must be empty or {\"profile\":\"defaults\"}")
			return
		}
		resetProfile = true
	}
	s.mu.Lock()
	if resetProfile {
		s.profile = defaultProfile()
		s.revision++
	}
	s.stateID = newUUID()
	s.start = time.Now()
	resp := map[string]any{"revision": s.revision, "state_id": s.stateID, "profile": s.profile}
	s.mu.Unlock()
	writeJSON(w, 200, resp)
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, 405, "method_not_allowed", "method not allowed")
		return
	}
	s.mu.Lock()
	elapsed := time.Since(s.start).Seconds()
	p := s.profile
	rev, id := s.revision, s.stateID
	s.mu.Unlock()
	writeJSON(w, 200, map[string]any{
		"revision":  rev,
		"state_id":  id,
		"elapsed_s": elapsed,
		"classes": map[string]any{
			"stream": map[string]any{"slots": 0, "active": s.active.Load(), "queued": 0},
		},
		"requests": map[string]any{"stream": s.active.Load()},
		"profile":  p,
	})
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain")
	_, _ = io.WriteString(w, "ok\n")
}

func (s *Server) handleProof(w http.ResponseWriter, r *http.Request) {
	if s.proof == "" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/plain")
	_, _ = io.WriteString(w, s.proof)
}

func (s *Server) profileSnapshot() Profile {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.profile
}

func (s *Server) addClient(c *wsClient, room string) int {
	s.wsMu.Lock()
	defer s.wsMu.Unlock()
	s.wsClients[c] = struct{}{}
	if room == "" {
		return 0
	}
	if s.wsRooms == nil {
		s.wsRooms = map[string]map[*wsClient]struct{}{}
	}
	if s.wsRooms[room] == nil {
		s.wsRooms[room] = map[*wsClient]struct{}{}
	}
	s.wsRooms[room][c] = struct{}{}
	return len(s.wsRooms[room])
}

func (s *Server) leaveRoom(c *wsClient, room string) {
	if room == "" {
		return
	}
	s.wsMu.Lock()
	defer s.wsMu.Unlock()
	if set := s.wsRooms[room]; set != nil {
		delete(set, c)
		if len(set) == 0 {
			delete(s.wsRooms, room)
		}
	}
}

func (s *Server) removeClient(c *wsClient) {
	room := c.currentRoom()
	s.leaveRoom(c, room)
	s.wsMu.Lock()
	delete(s.wsClients, c)
	s.wsMu.Unlock()
}

func (s *Server) broadcastRoom(room string, from *wsClient, msg any) {
	s.wsMu.Lock()
	var targets []*wsClient
	for c := range s.wsRooms[room] {
		if c != from {
			targets = append(targets, c)
		}
	}
	s.wsMu.Unlock()
	for _, c := range targets {
		_ = c.writeJSON(msg)
	}
}

func (s *Server) roomMembers(room string) int {
	s.wsMu.Lock()
	defer s.wsMu.Unlock()
	return len(s.wsRooms[room])
}

var upgrader = websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }, Subprotocols: []string{"chat.v1"}}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	c := &wsClient{conn: conn}
	initialRoom := strings.TrimSpace(r.URL.Query().Get("room"))
	s.addClient(c, "")
	s.active.Add(1)
	defer func() {
		s.removeClient(c)
		s.active.Add(-1)
		_ = conn.Close()
	}()
	_ = c.writeJSON(map[string]any{"type": "welcome"})
	done := make(chan struct{})
	go func() {
		tick := time.NewTicker(100 * time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case <-done:
				return
			case <-tick.C:
				prof := s.profileSnapshot()
				room := c.currentRoom()
				if prof.PushIntervalMs > 0 && room != "" {
					// Avoid multiple pushes per tick; the ticker is already 100 ms.
					_ = c.writeJSON(map[string]any{"type": "room", "room": room, "members": s.roomMembers(room)})
				}
			}
		}
	}()
	defer close(done)
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		text := strings.TrimSpace(string(data))
		if text == "ping" {
			_ = c.writeText([]byte("pong"))
			continue
		}
		var obj map[string]any
		if err := json.Unmarshal(data, &obj); err != nil {
			_ = c.writeText([]byte("ok"))
			continue
		}
		kind, _ := obj["type"].(string)
		if kind == "" {
			kind, _ = obj["action"].(string)
		}
		switch kind {
		case "join", "subscribe":
			room, _ := obj["room"].(string)
			if room == "" {
				room = initialRoom
			}
			if room == "" {
				room = "default"
			}
			oldRoom := c.currentRoom()
			if oldRoom != room {
				s.leaveRoom(c, oldRoom)
			}
			c.setRoom(room)
			members := s.addClient(c, room)
			_ = c.writeJSON(map[string]any{"type": "joined", "room": room, "members": members})
			_ = c.writeJSON(map[string]any{"type": "event", "phase_change": map[string]any{"phase": "ROLE_REVEAL"}})
		case "message", "chat":
			room := c.currentRoom()
			if r2, _ := obj["room"].(string); r2 != "" {
				room = r2
			}
			textMsg, _ := obj["text"].(string)
			delay := s.profileSnapshot().ReplyDelayMs
			if delay > 0 {
				time.Sleep(time.Duration(delay) * time.Millisecond)
			}
			reply := map[string]any{"type": "message", "room": room, "text": textMsg}
			if id, ok := obj["id"]; ok {
				reply["id"] = id
			}
			_ = c.writeJSON(reply)
			s.broadcastRoom(room, c, map[string]any{"type": "broadcast", "room": room, "text": textMsg})
		case "ping":
			reply := map[string]any{"type": "pong"}
			if id, ok := obj["id"]; ok {
				reply["id"] = id
			}
			_ = c.writeJSON(reply)
		default:
			_ = c.writeJSON(map[string]any{"type": "ack", "request": kind})
		}
	}
}

func (s *Server) mintToken(room, identity string) (string, error) {
	if s.livekitURL == "" || s.livekitAPIKey == "" || s.livekitAPISecret == "" {
		return "", errors.New("livekit is not configured")
	}
	canPub, canSub := true, true
	at := auth.NewAccessToken(s.livekitAPIKey, s.livekitAPISecret).
		SetIdentity(identity).
		SetName(identity).
		SetValidFor(10 * time.Minute)
	at.SetVideoGrant(&auth.VideoGrant{
		RoomCreate:     true,
		RoomJoin:       true,
		Room:           room,
		CanPublish:     &canPub,
		CanSubscribe:   &canSub,
		CanPublishData: &canPub,
	})
	return at.ToJWT()
}

func (s *Server) ensureAgent(ctx context.Context, room string) error {
	s.mu.Lock()
	if s.agents == nil {
		s.agents = map[string]*agentRun{}
	}
	if run, ok := s.agents[room]; ok {
		s.mu.Unlock()
		select {
		case <-run.ready:
			if run.err != nil {
				return run.err
			}
			return nil
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(15 * time.Second):
			return errors.New("agent connect timeout")
		}
	}
	cctx, cancel := context.WithCancel(context.Background())
	run := &agentRun{ready: make(chan struct{}), cancel: cancel, done: make(chan struct{})}
	s.agents[room] = run
	s.mu.Unlock()
	go s.runAgent(cctx, room, run)
	select {
	case <-run.ready:
		if run.err != nil {
			s.mu.Lock()
			if s.agents[room] == run {
				delete(s.agents, room)
			}
			s.mu.Unlock()
			return run.err
		}
		return nil
	case <-ctx.Done():
		cancel()
		return ctx.Err()
	case <-time.After(15 * time.Second):
		cancel()
		return errors.New("agent connect timeout")
	}
}

func (s *Server) runAgent(parent context.Context, room string, run *agentRun) {
	defer func() {
		run.cancel()
		s.mu.Lock()
		if s.agents[room] == run {
			delete(s.agents, room)
		}
		s.mu.Unlock()
		close(run.done)
	}()
	ctx, cancel := context.WithTimeout(parent, 120*time.Second)
	defer cancel()
	token, err := s.mintToken(room, "synthetic-agent-"+room)
	if err != nil {
		run.err = err
		close(run.ready)
		return
	}
	var mu sync.Mutex
	active := false
	var lastActive time.Time
	var playing [][]byte
	var responseAt time.Time
	scheduled := false
	ev := media.Events{
		Audio: func(id string, payload []byte, at time.Time) {
			if len(payload) > 3 && !bytes.Equal(payload, silenceFrame) {
				mu.Lock()
				active = true
				lastActive = at
				mu.Unlock()
			}
		},
	}
	conn, err := (&media.LiveKit{Timeout: 25 * time.Second}).Connect(ctx, s.livekitURL, token, media.Options{
		Publish: media.PublishNone, Voice: true, Subscribe: true, Auto: true,
	}, ev)
	if err != nil {
		run.err = err
		close(run.ready)
		return
	}
	writer, ok := conn.(interface{ WriteAudio([]byte) error })
	if !ok {
		conn.Close()
		run.err = errors.New("livekit conn has no audio writer")
		close(run.ready)
		return
	}
	run.err = nil
	close(run.ready)
	speech := speechFrames(600)
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			conn.Close()
			return
		case <-ticker.C:
		}
		now := time.Now()
		mu.Lock()
		if active && now.Sub(lastActive) >= 70*time.Millisecond {
			active = false
			scheduled = true
			responseAt = now.Add(80 * time.Millisecond)
		}
		if scheduled && !now.Before(responseAt) {
			playing = append([][]byte(nil), speech...)
			scheduled = false
		}
		frame := silenceFrame
		if len(playing) > 0 {
			frame = playing[0]
			playing = playing[1:]
		}
		mu.Unlock()
		if err := writer.WriteAudio(frame); err != nil {
			conn.Close()
			return
		}
	}
}

func readOgg(data []byte) [][]byte {
	var out [][]byte
	var packet []byte
	for len(data) >= 27 && string(data[:4]) == "OggS" {
		n := int(data[26])
		if len(data) < 27+n {
			break
		}
		segments := data[27 : 27+n]
		off := 27 + n
		for _, seg := range segments {
			if off+int(seg) > len(data) {
				return out
			}
			packet = append(packet, data[off:off+int(seg)]...)
			off += int(seg)
			if seg < 255 {
				if !strings.HasPrefix(string(packet), "OpusHead") && !strings.HasPrefix(string(packet), "OpusTags") && len(packet) > 0 {
					out = append(out, append([]byte(nil), packet...))
				}
				packet = packet[:0]
			}
		}
		data = data[off:]
	}
	return out
}

func speechFrames(ms int) [][]byte {
	all, _ := clips.ReadFile("clips/speech.ogg")
	frames := readOgg(all)
	if len(frames) == 0 {
		frames = [][]byte{silenceFrame}
	}
	n := ms / 20
	if n < 1 {
		n = 1
	}
	out := make([][]byte, 0, n)
	for i := 0; i < n; i++ {
		out = append(out, frames[i%len(frames)])
	}
	return out
}

func (s *Server) handleLivekitToken(w http.ResponseWriter, r *http.Request, room string) {
	if r.Method != http.MethodGet {
		writeErr(w, 405, "method_not_allowed", "method not allowed")
		return
	}
	if room == "" {
		writeErr(w, 400, "invalid_room", "room is required")
		return
	}
	if s.livekitURL == "" || s.livekitAPIKey == "" || s.livekitAPISecret == "" {
		writeErr(w, 503, "livekit_not_configured", "LiveKit is not configured")
		return
	}
	if err := s.ensureAgent(r.Context(), room); err != nil {
		log.Printf("livekit agent for room %q failed: %v", room, err)
		writeErr(w, 503, "agent_unavailable", "synthetic LiveKit agent could not join the room")
		return
	}
	token, err := s.mintToken(room, "user-"+randomHex(6))
	if err != nil {
		writeErr(w, 500, "token_error", "could not mint token")
		return
	}
	writeJSON(w, 200, map[string]any{"token": token, "url": s.livekitURL})
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	switch {
	case path == "/healthz" || path == "/ready":
		s.handleHealth(w, r)
	case path == "/.well-known/capacitylab-verify.txt":
		s.handleProof(w, r)
	case path == "/__control":
		s.handleControl(w, r)
	case path == "/__reset":
		s.handleReset(w, r)
	case path == "/__status":
		s.handleStatus(w, r)
	case path == "/ws":
		s.handleWS(w, r)
	case path == "/api/livekit-token":
		s.handleLivekitToken(w, r, strings.TrimSpace(r.URL.Query().Get("room")))
	case strings.HasPrefix(path, "/api/lobbies/") && strings.HasSuffix(path, "/livekit-token"):
		room := strings.TrimSuffix(strings.TrimPrefix(path, "/api/lobbies/"), "/livekit-token")
		room = strings.Trim(room, "/")
		s.handleLivekitToken(w, r, room)
	default:
		http.NotFound(w, r)
	}
}

func main() {
	addr := os.Getenv("LISTEN_ADDR")
	if addr == "" {
		addr = ":8080"
	}
	token := os.Getenv("CONTROL_TOKEN")
	if !isLoopbackListen(addr) && token == "" {
		log.Fatal("CONTROL_TOKEN is required when LISTEN_ADDR is not loopback")
	}
	proof := normalizeProof(os.Getenv("HOST_PROOF"))
	if len(proof) > 4096 {
		log.Fatal("HOST_PROOF exceeds 4 KiB")
	}
	srv := &Server{
		profile:          defaultProfile(),
		revision:         1,
		stateID:          newUUID(),
		start:            time.Now(),
		proof:            proof,
		token:            token,
		livekitURL:       strings.TrimSpace(os.Getenv("LIVEKIT_URL")),
		livekitAPIKey:    strings.TrimSpace(os.Getenv("LIVEKIT_API_KEY")),
		livekitAPISecret: strings.TrimSpace(os.Getenv("LIVEKIT_API_SECRET")),
		agents:           map[string]*agentRun{},
		wsRooms:          map[string]map[*wsClient]struct{}{},
		wsClients:        map[*wsClient]struct{}{},
	}
	if srv.livekitURL != "" {
		log.Printf("synthetic ws stand LiveKit transport enabled (%s)", srv.livekitURL)
	}
	if grpcAddr := os.Getenv("GRPC_LISTEN_ADDR"); grpcAddr != "" {
		go func() { log.Fatal(grpcServer(grpcAddr, srv).ListenAndServe()) }()
	}
	server := &http.Server{Addr: addr, Handler: srv, ReadHeaderTimeout: 10 * time.Second}
	log.Printf("synthetic ws stand listening on %s", addr)
	var err error
	if certFile, keyFile := os.Getenv("TLS_CERT_FILE"), os.Getenv("TLS_KEY_FILE"); certFile != "" && keyFile != "" {
		err = server.ListenAndServeTLS(certFile, keyFile)
	} else {
		err = server.ListenAndServe()
	}
	if err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
}
