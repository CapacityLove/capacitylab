package main

import (
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pion/ice/v4"
	"github.com/pion/logging"
	"github.com/pion/webrtc/v4"
	pmedia "github.com/pion/webrtc/v4/pkg/media"
)

//go:embed clips/speech.ogg
var clips embed.FS

type Profile struct {
	ResponseDelayMs int  `json:"response_delay_ms"`
	SpeechMs        int  `json:"speech_ms"`
	NoAudio         bool `json:"no_audio"`
	CloseAfterMs    int  `json:"close_after_ms"`
}

func defaultProfile() Profile {
	return Profile{ResponseDelayMs: 80, SpeechMs: 600, NoAudio: false, CloseAfterMs: 0}
}

type TURNConfig struct {
	URLs     []string `json:"uris"`
	Username string   `json:"username"`
	Password string   `json:"password"`
}

type Server struct {
	mu       sync.Mutex
	profile  Profile
	revision int64
	stateID  string
	start    time.Time
	active   atomic.Int64
	proof    string
	token    string
	turn     *TURNConfig

	sessionsMu sync.Mutex
	sessions   map[string]*Session
}

type Session struct {
	token string
}

func NewServer(proof, token string) *Server {
	return &Server{
		profile:  defaultProfile(),
		revision: 1,
		stateID:  newUUID(),
		start:    time.Now(),
		proof:    proof,
		token:    token,
		sessions: map[string]*Session{},
	}
}

func (s *Server) SetTURN(t *TURNConfig) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if t == nil || len(t.URLs) == 0 {
		s.turn = nil
		return
	}
	cp := *t
	cp.URLs = append([]string(nil), t.URLs...)
	s.turn = &cp
}

func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func newToken() string {
	var b [12]byte
	_, _ = rand.Read(b[:])
	return "emb_" + hex.EncodeToString(b[:])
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
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+s.token)) != 1 {
		writeErr(w, 401, "unauthorized", "authorization required")
		return false
	}
	return true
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
		body, err := io.ReadAll(io.LimitReader(r.Body, 64<<10))
		if err != nil {
			writeErr(w, 400, "invalid_body", err.Error())
			return
		}
		var p Profile
		dec := json.NewDecoder(strings.NewReader(string(body)))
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

func validateProfile(p *Profile) error {
	if p.ResponseDelayMs < 0 || p.ResponseDelayMs > 60000 {
		return fmt.Errorf("response_delay_ms must be in [0,60000]")
	}
	if p.SpeechMs < 0 || p.SpeechMs > 30000 {
		return fmt.Errorf("speech_ms must be in [0,30000]")
	}
	if p.CloseAfterMs < 0 || p.CloseAfterMs > 60000 {
		return fmt.Errorf("close_after_ms must be in [0,60000]")
	}
	return nil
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
	if s.active.Load() > 0 {
		s.mu.Unlock()
		writeErr(w, 409, "busy", "cannot reset while calls are active")
		return
	}
	if resetProfile {
		s.profile = defaultProfile()
		s.revision++
	}
	s.stateID = newUUID()
	s.start = time.Now()
	s.mu.Unlock()
	s.sessionsMu.Lock()
	s.sessions = map[string]*Session{}
	s.sessionsMu.Unlock()
	s.mu.Lock()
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

func (s *Server) handleInit(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, 405, "method_not_allowed", "method not allowed")
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(r.Body, 64<<10))
	sess := &Session{token: newToken()}
	s.sessionsMu.Lock()
	s.sessions[sess.token] = sess
	s.sessionsMu.Unlock()
	writeJSON(w, 200, map[string]any{
		"session_token": sess.token,
		"chat_session":  map[string]any{"revision": 1, "turns": []any{}},
	})
}

func (s *Server) handleTurnCredentials(w http.ResponseWriter, r *http.Request, token string) {
	s.sessionsMu.Lock()
	_, ok := s.sessions[token]
	s.sessionsMu.Unlock()
	if !ok {
		writeErr(w, 404, "unknown_session", "unknown session")
		return
	}
	s.mu.Lock()
	turn := s.turn
	s.mu.Unlock()
	if turn == nil || len(turn.URLs) == 0 {
		writeErr(w, 503, "turn_disabled", "TURN is not configured")
		return
	}
	writeJSON(w, 200, turn)
}

var upgrader = websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}

var silenceFrame = []byte{0xf8, 0xff, 0xfe}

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

type peerState struct {
	mu        sync.Mutex
	playing   [][]byte
	noAudio   bool
	delay     time.Duration
	speech    [][]byte
	closed    chan struct{}
	closeOnce sync.Once
	gen       int
}

func (p *peerState) close() { p.closeOnce.Do(func() { close(p.closed) }) }

func (p *peerState) onSpeechEnd() {
	p.mu.Lock()
	p.gen++
	gen := p.gen
	p.mu.Unlock()
	if p.noAudio {
		return
	}
	go func() {
		t := time.NewTimer(p.delay)
		defer t.Stop()
		select {
		case <-t.C:
		case <-p.closed:
			return
		}
		p.mu.Lock()
		if p.gen == gen {
			p.playing = append([][]byte(nil), p.speech...)
		}
		p.mu.Unlock()
	}()
}

func (s *Server) handleSignaling(w http.ResponseWriter, r *http.Request, token string) {
	s.sessionsMu.Lock()
	_, ok := s.sessions[token]
	s.sessionsMu.Unlock()
	if !ok {
		writeErr(w, 404, "unknown_session", "unknown session")
		return
	}
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	s.mu.Lock()
	prof := s.profile
	turn := s.turn
	s.mu.Unlock()
	ps := &peerState{
		noAudio: prof.NoAudio,
		delay:   time.Duration(prof.ResponseDelayMs) * time.Millisecond,
		speech:  speechFrames(prof.SpeechMs),
		closed:  make(chan struct{}),
	}
	defer ps.close()
	if prof.CloseAfterMs > 0 {
		go func() {
			t := time.NewTimer(time.Duration(prof.CloseAfterMs) * time.Millisecond)
			defer t.Stop()
			select {
			case <-t.C:
				ps.close()
				_ = conn.Close()
			case <-ps.closed:
			}
		}()
	}
	s.active.Add(1)
	defer s.active.Add(-1)

	pc, err := newPeer(turn)
	if err != nil {
		return
	}
	defer pc.Close()
	call := &agentCall{conn: conn, pc: pc, ps: ps}
	pc.OnICECandidate(call.sendCandidate)
	pc.OnTrack(func(remote *webrtc.TrackRemote, _ *webrtc.RTPReceiver) { ps.hear(remote) })
	call.read()
}

func newPeer(turn *TURNConfig) (*webrtc.PeerConnection, error) {
	m := &webrtc.MediaEngine{}
	_ = m.RegisterCodec(webrtc.RTPCodecParameters{RTPCodecCapability: webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2, SDPFmtpLine: "minptime=10;useinbandfec=1",
	}, PayloadType: 111}, webrtc.RTPCodecTypeAudio)
	se := webrtc.SettingEngine{}
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6, webrtc.NetworkTypeTCP4, webrtc.NetworkTypeTCP6})
	se.LoggerFactory = &logging.DefaultLoggerFactory{Writer: io.Discard, DefaultLogLevel: logging.LogLevelDisabled}
	api := webrtc.NewAPI(webrtc.WithMediaEngine(m), webrtc.WithSettingEngine(se))
	cfg := webrtc.Configuration{}
	if turn != nil && len(turn.URLs) > 0 {
		cfg.ICEServers = []webrtc.ICEServer{{
			URLs:       append([]string(nil), turn.URLs...),
			Username:   turn.Username,
			Credential: turn.Password,
		}}
	}
	return api.NewPeerConnection(cfg)
}

// hear ждёт конца речи клиента: после неё агент отвечает.
func (p *peerState) hear(remote *webrtc.TrackRemote) {
	active := false
	var lastActive time.Time
	for {
		pkt, _, err := remote.ReadRTP()
		if err != nil {
			return
		}
		isActive := len(pkt.Payload) > 3 && string(pkt.Payload) != string(silenceFrame)
		now := time.Now()
		if isActive {
			active = true
			lastActive = now
		} else if active && now.Sub(lastActive) >= 70*time.Millisecond {
			active = false
			p.onSpeechEnd()
		}
	}
}

// speak шлёт кадр каждые 20 мс, пока звонок не закрыт: речь агента, если она идёт, иначе тишину.
func (p *peerState) speak(track *webrtc.TrackLocalStaticSample) {
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-p.closed:
			return
		case <-ticker.C:
			frame := silenceFrame
			p.mu.Lock()
			if len(p.playing) > 0 {
				frame = p.playing[0]
				p.playing = p.playing[1:]
			}
			p.mu.Unlock()
			_ = track.WriteSample(pmedia.Sample{Data: frame, Duration: 20 * time.Millisecond})
		}
	}
}

// agentCall — сторона агента в сигналинге одного звонка. Всё, кроме send, трогает только read.
type agentCall struct {
	conn      *websocket.Conn
	pc        *webrtc.PeerConnection
	ps        *peerState
	wsMu      sync.Mutex
	track     *webrtc.TrackLocalStaticSample
	remoteSet bool
	pending   []webrtc.ICECandidateInit
}

func (c *agentCall) send(kind string, payload map[string]any) {
	c.wsMu.Lock()
	defer c.wsMu.Unlock()
	_ = c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	_ = c.conn.WriteJSON(map[string]any{"type": kind, "payload": payload})
}

func (c *agentCall) sendCandidate(cand *webrtc.ICECandidate) {
	if cand == nil {
		return
	}
	j := cand.ToJSON()
	c.send("ice-candidate", map[string]any{
		"pc_id": "synthetic-voice",
		"candidate": map[string]any{
			"candidate": j.Candidate, "sdpMid": j.SDPMid, "sdpMLineIndex": j.SDPMLineIndex,
		},
	})
}

func (c *agentCall) addCandidate(init webrtc.ICECandidateInit) {
	if c.remoteSet {
		_ = c.pc.AddICECandidate(init)
	} else {
		c.pending = append(c.pending, init)
	}
}

// answer отвечает на offer и на первом заводит дорожку агента. false — звонок не состоялся.
func (c *agentCall) answer(sdp, pcID string) bool {
	if err := c.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: sdp}); err != nil {
		c.send("error", map[string]any{"message": "bad offer"})
		return false
	}
	c.remoteSet = true
	for _, init := range c.pending {
		_ = c.pc.AddICECandidate(init)
	}
	c.pending = nil
	if c.track == nil {
		track, err := webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{
			MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2,
		}, "audio", "agent")
		if err == nil {
			_, err = c.pc.AddTrack(track)
		}
		if err != nil {
			c.send("error", map[string]any{"message": "track failed"})
			return false
		}
		c.track = track
		go c.ps.speak(track)
	}
	answer, err := c.pc.CreateAnswer(nil)
	if err != nil {
		return false
	}
	if err := c.pc.SetLocalDescription(answer); err != nil {
		return false
	}
	c.send("answer", map[string]any{"sdp": answer.SDP, "type": "answer", "pc_id": pcID})
	return true
}

func (c *agentCall) read() {
	for {
		_, data, err := c.conn.ReadMessage()
		if err != nil {
			c.ps.close()
			return
		}
		var msg struct {
			Type    string          `json:"type"`
			Payload json.RawMessage `json:"payload"`
		}
		if json.Unmarshal(data, &msg) != nil {
			continue
		}
		switch msg.Type {
		case "offer":
			var p struct {
				SDP  string `json:"sdp"`
				Type string `json:"type"`
				PCID string `json:"pc_id"`
			}
			if json.Unmarshal(msg.Payload, &p) != nil || p.SDP == "" {
				continue
			}
			if !c.answer(p.SDP, p.PCID) {
				return
			}
		case "ice-candidate":
			var p struct {
				Candidate *struct {
					Candidate     string  `json:"candidate"`
					SDPMid        *string `json:"sdpMid"`
					SDPMLineIndex *uint16 `json:"sdpMLineIndex"`
				} `json:"candidate"`
				PCID string `json:"pc_id"`
			}
			if json.Unmarshal(msg.Payload, &p) != nil || p.Candidate == nil || p.Candidate.Candidate == "" {
				continue
			}
			c.addCandidate(webrtc.ICECandidateInit{Candidate: p.Candidate.Candidate, SDPMid: p.Candidate.SDPMid, SDPMLineIndex: p.Candidate.SDPMLineIndex})
		}
	}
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
	case path == "/api/v1/public/embed/init":
		s.handleInit(w, r)
	case strings.HasPrefix(path, "/api/v1/public/embed/turn-credentials/"):
		token := strings.TrimPrefix(path, "/api/v1/public/embed/turn-credentials/")
		s.handleTurnCredentials(w, r, token)
	case strings.HasPrefix(path, "/api/v1/ws/public/signaling/"):
		token := strings.TrimPrefix(path, "/api/v1/ws/public/signaling/")
		s.handleSignaling(w, r, token)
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
	srv := NewServer(proof, token)
	turnURLs := os.Getenv("TURN_URLS")
	turnUser := os.Getenv("TURN_USERNAME")
	turnCredential := os.Getenv("TURN_CREDENTIAL")
	if strings.TrimSpace(turnURLs) != "" || turnUser != "" || turnCredential != "" {
		var urls []string
		for _, part := range strings.Split(turnURLs, ",") {
			if u := strings.TrimSpace(part); u != "" {
				urls = append(urls, u)
			}
		}
		if len(urls) == 0 || turnUser == "" || turnCredential == "" {
			log.Fatal("TURN_URLS, TURN_USERNAME and TURN_CREDENTIAL must be set together")
		}
		srv.SetTURN(&TURNConfig{URLs: urls, Username: turnUser, Password: turnCredential})
		log.Printf("synthetic voice stand TURN enabled (%d URL(s))", len(urls))
	}
	server := &http.Server{Addr: addr, Handler: srv, ReadHeaderTimeout: 10 * time.Second}
	log.Printf("synthetic voice stand listening on %s", addr)
	certFile, keyFile := os.Getenv("TLS_CERT_FILE"), os.Getenv("TLS_KEY_FILE")
	var err error
	if certFile != "" && keyFile != "" {
		err = server.ListenAndServeTLS(certFile, keyFile)
	} else {
		err = server.ListenAndServe()
	}
	if err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
}
