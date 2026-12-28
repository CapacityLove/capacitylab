package media

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
	"github.com/gorilla/websocket"
	"github.com/pion/ice/v4"
	"github.com/pion/logging"
	"github.com/pion/webrtc/v4"
	pmedia "github.com/pion/webrtc/v4/pkg/media"
)

type swTransport struct {
	pc       *webrtc.PeerConnection
	track    *webrtc.TrackLocalStaticSample
	ws       *websocket.Conn
	started  time.Time
	connect  time.Time
	first    time.Time
	packets  int64
	bytesIn  int64
	sent     atomic.Int64
	received bool
	closed   atomic.Bool
	once     sync.Once
	result   Result
}

func (t *swTransport) WriteAudio(frame []byte) error {
	if t.track == nil {
		return errors.New("voice: no audio track")
	}
	if err := t.track.WriteSample(pmedia.Sample{Data: frame, Duration: 20 * time.Millisecond}); err == nil {
		t.sent.Add(int64(len(frame) + 12))
	}
	return nil
}
func (t *swTransport) Close() {
	t.once.Do(func() {
		t.closed.Store(true)
		if t.ws != nil {
			_ = t.ws.Close()
		}
		if t.pc != nil {
			_ = t.pc.Close()
		}
	})
}
func (t *swTransport) Result() Result {
	r := Result{Connected: true, ConnectMs: float64(t.connect.Sub(t.started).Milliseconds()), FirstMs: -1}
	if !t.first.IsZero() {
		r.FirstMs = float64(t.first.Sub(t.connect).Milliseconds())
	}
	r.Packets, r.BytesIn = t.packets, t.bytesIn
	r.BytesOut = t.sent.Load()
	r.TracksExpected = 1
	if t.received {
		r.TracksReceived = 1
	}
	r.Seconds = time.Since(t.connect).Seconds()
	return r
}

func (v *VoiceClients) httpClientForVoice() *http.Client {
	tr := &http.Transport{
		DialContext:           v.addresses().dial,
		TLSClientConfig:       v.TLSConfig,
		ForceAttemptHTTP2:     false,
		ResponseHeaderTimeout: 10 * time.Second,
	}
	return &http.Client{
		Timeout:   10 * time.Second,
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("voice: too many redirects")
			}
			if len(via) > 0 && req.URL.Host != via[0].URL.Host {
				return errors.New("voice: redirect to another host refused")
			}
			return nil
		},
	}
}

func (v *VoiceClients) dialVoiceWS(ctx context.Context, rawURL string, header http.Header) (*websocket.Conn, *http.Response, error) {
	dialer := websocket.Dialer{
		NetDialContext:    v.addresses().dial,
		TLSClientConfig:   v.TLSConfig,
		HandshakeTimeout:  15 * time.Second,
		ReadBufferSize:    4096,
		WriteBufferSize:   4096,
		Subprotocols:      nil,
		EnableCompression: false,
	}
	return dialer.DialContext(ctx, rawURL, header)
}

func (v *VoiceClients) voiceIceServers(ctx context.Context, call *VoiceCall) ([]webrtc.ICEServer, error) {
	sw := call.Spec.SmallWebRTC
	var out []webrtc.ICEServer
	addURLs := func(urls []string, username, credential string) {
		var kept []string
		for _, raw := range urls {
			u, err := ice.ParseURL(raw)
			if err != nil {
				continue
			}
			if _, err := v.addresses().resolve(ctx, u.Host); err == nil {
				kept = append(kept, raw)
			}
		}
		if len(kept) > 0 {
			out = append(out, webrtc.ICEServer{URLs: kept, Username: username, Credential: credential})
		}
	}
	for _, s := range sw.ICEServers {
		addURLs(s.URLs, s.Username, s.Credential)
	}
	if sw.ICE != nil && sw.ICE.Get != "" {
		client := v.httpClientForVoice()
		url := "https://" + call.Spec.Host + sw.ICE.Get
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return nil, &VoiceError{Reason: FailICE}
		}
		req.Header = call.Headers.Clone()
		for _, c := range call.Cookies {
			req.AddCookie(c)
		}
		if req.Header.Get("Accept") == "" {
			req.Header.Set("Accept", "application/json")
		}
		res, err := client.Do(req)
		if err != nil {
			return nil, &VoiceError{Reason: FailICE}
		}
		body, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
		res.Body.Close()
		if res.StatusCode == http.StatusNotFound || res.StatusCode == http.StatusServiceUnavailable {
			if sw.ICE.Optional {
				return out, nil
			}
			return nil, &VoiceError{Reason: FailICE}
		}
		if res.StatusCode != http.StatusOK {
			return nil, &VoiceError{Reason: FailICE}
		}
		doc, err := jsonv.Parse(body)
		if err != nil {
			return nil, &VoiceError{Reason: FailICE}
		}
		readStr := func(ptr string) string {
			if ptr == "" {
				return ""
			}
			val, _ := jsonv.ResolvePointer(doc, ptr)
			s, _ := val.(string)
			return s
		}
		urlsPtr := sw.ICE.URLs
		var urls []string
		if urlsPtr != "" {
			val, _ := jsonv.ResolvePointer(doc, urlsPtr)
			switch t := val.(type) {
			case string:
				urls = []string{t}
			case []any:
				for _, item := range t {
					if s, ok := item.(string); ok {
						urls = append(urls, s)
					}
				}
			}
		}
		if len(urls) > 0 {
			addURLs(urls, readStr(sw.ICE.Username), readStr(sw.ICE.Credential))
		}
	}
	return out, nil
}

func (v *VoiceClients) voicePionAPI() (*webrtc.API, error) {
	m := &webrtc.MediaEngine{}
	if err := m.RegisterCodec(webrtc.RTPCodecParameters{RTPCodecCapability: webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2, SDPFmtpLine: "minptime=10;useinbandfec=1",
	}, PayloadType: opusPT}, webrtc.RTPCodecTypeAudio); err != nil {
		return nil, err
	}
	se := webrtc.SettingEngine{}
	se.SetRemoteIPFilter(v.addresses().keepRemote)
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6, webrtc.NetworkTypeTCP4, webrtc.NetworkTypeTCP6})
	se.LoggerFactory = &logging.DefaultLoggerFactory{Writer: io.Discard, DefaultLogLevel: logging.LogLevelDisabled}
	return webrtc.NewAPI(webrtc.WithMediaEngine(m), webrtc.WithSettingEngine(se)), nil
}

// newVoicePeer — соединение со звуковой дорожкой в обе стороны.
func (v *VoiceClients) newVoicePeer(ctx context.Context, call *VoiceCall) (*webrtc.PeerConnection, *webrtc.TrackLocalStaticSample, error) {
	api, err := v.voicePionAPI()
	if err != nil {
		return nil, nil, &VoiceError{Reason: FailICE}
	}
	iceServers, err := v.voiceIceServers(ctx, call)
	if err != nil {
		return nil, nil, err
	}
	cfg := webrtc.Configuration{ICEServers: iceServers}
	if call.Spec.SmallWebRTC.ICETransportPolicy == "relay" {
		cfg.ICETransportPolicy = webrtc.ICETransportPolicyRelay
	}
	pc, err := api.NewPeerConnection(cfg)
	if err != nil {
		return nil, nil, &VoiceError{Reason: FailICE}
	}
	track, err := webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, "audio", "audio")
	if err != nil {
		pc.Close()
		return nil, nil, &VoiceError{Reason: FailICE}
	}
	if _, err := pc.AddTransceiverFromTrack(track, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendrecv}); err != nil {
		pc.Close()
		return nil, nil, &VoiceError{Reason: FailICE}
	}
	return pc, track, nil
}

// swHeaders — заголовки шага для рукопожатия сигналинга: без тех, что ставит само рукопожатие, cookie — одной строкой.
func swHeaders(call *VoiceCall) http.Header {
	header := http.Header{}
	for k, vs := range call.Headers {
		lk := strings.ToLower(k)
		if lk == "upgrade" || lk == "connection" || strings.HasPrefix(lk, "sec-websocket-") || lk == "content-type" || lk == "cookie" {
			continue
		}
		for _, val := range vs {
			header.Add(k, val)
		}
	}
	var cookieParts []string
	for _, c := range call.Cookies {
		cookieParts = append(cookieParts, c.Name+"="+c.Value)
	}
	if len(cookieParts) > 0 {
		header.Set("Cookie", strings.Join(cookieParts, "; "))
	}
	return header
}

// hear передаёт звук агента в sink и считает пакеты, пока дорожка не кончится.
func (t *swTransport) hear(remote *webrtc.TrackRemote, sink VoiceSink) {
	for {
		pkt, _, err := remote.ReadRTP()
		if err != nil {
			if sink.TrackEnded != nil {
				sink.TrackEnded(remote.ID())
			}
			return
		}
		if t.first.IsZero() {
			t.first = time.Now()
		}
		t.packets++
		t.bytesIn += int64(len(pkt.Payload))
		t.received = true
		if sink.Audio != nil {
			sink.Audio(remote.ID(), append([]byte(nil), pkt.Payload...), time.Now())
		}
	}
}

// swSignaling — обмен SDP и кандидатами по сокету сигналинга.
type swSignaling struct {
	t    *swTransport
	pcID string
	wmu  sync.Mutex
	// Кандидаты агента, пришедшие раньше answer, ждут удалённого описания.
	mu        sync.Mutex
	remoteSet bool
	pending   []webrtc.ICECandidateInit
}

func (g *swSignaling) send(msg any) error {
	g.wmu.Lock()
	defer g.wmu.Unlock()
	_ = g.t.ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return g.t.ws.WriteJSON(msg)
}

func (g *swSignaling) sendCandidate(cand *webrtc.ICECandidate) {
	if g.t.ws == nil {
		return
	}
	if cand == nil {
		_ = g.send(map[string]any{"type": "ice-candidate", "payload": map[string]any{"pc_id": g.pcID, "candidate": nil}})
		return
	}
	j := cand.ToJSON()
	_ = g.send(map[string]any{"type": "ice-candidate", "payload": map[string]any{
		"pc_id":     g.pcID,
		"candidate": map[string]any{"candidate": j.Candidate, "sdpMid": j.SDPMid, "sdpMLineIndex": j.SDPMLineIndex},
	}})
}

func (g *swSignaling) acceptAnswer(sdp string) error {
	if err := g.t.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: sdp}); err != nil {
		return err
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.remoteSet = true
	for _, c := range g.pending {
		_ = g.t.pc.AddICECandidate(c)
	}
	g.pending = nil
	return nil
}

func (g *swSignaling) addCandidate(init webrtc.ICECandidateInit) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.remoteSet {
		g.pending = append(g.pending, init)
		return
	}
	_ = g.t.pc.AddICECandidate(init)
}

// read разбирает сообщения агента до конца звонка или сокета; причина срыва соединения уходит в errCh.
func (g *swSignaling) read(sink VoiceSink, errCh chan<- string) {
	for {
		_, data, err := g.t.ws.ReadMessage()
		if err != nil {
			if sink.CallEnded != nil && !g.t.connect.IsZero() && !g.t.closed.Load() {
				sink.CallEnded("ws-closed")
			}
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
		case "answer":
			var p struct {
				SDP  string `json:"sdp"`
				Type string `json:"type"`
				PCID string `json:"pc_id"`
			}
			if json.Unmarshal(msg.Payload, &p) != nil || p.SDP == "" {
				continue
			}
			if g.acceptAnswer(p.SDP) != nil {
				errCh <- FailICE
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
			g.addCandidate(webrtc.ICECandidateInit{Candidate: p.Candidate.Candidate, SDPMid: p.Candidate.SDPMid, SDPMLineIndex: p.Candidate.SDPMLineIndex})
		case "error":
			errCh <- FailConnect
			return
		case "call-ended":
			if sink.CallEnded != nil {
				sink.CallEnded("call-ended")
			}
			return
		}
	}
}

func (v *VoiceClients) openSmallWebRTC(ctx context.Context, call *VoiceCall, sink VoiceSink) (VoiceTransport, error) {
	sw := call.Spec.SmallWebRTC
	if sw == nil {
		return nil, &VoiceError{Reason: FailConnect}
	}
	if fail := checkVoiceWSS(sw.Signaling, call.Spec.Host); fail != "" {
		return nil, &VoiceError{Reason: fail}
	}
	timeout := v.Timeout
	if timeout <= 0 {
		timeout = 25 * time.Second
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	t := &swTransport{started: time.Now()}
	pc, track, err := v.newVoicePeer(cctx, call)
	if err != nil {
		return nil, err
	}
	t.pc, t.track = pc, track
	pc.OnTrack(func(remote *webrtc.TrackRemote, _ *webrtc.RTPReceiver) { t.hear(remote, sink) })
	connected := make(chan struct{})
	errCh := make(chan string, 2)
	var connOnce sync.Once
	pc.OnICEConnectionStateChange(func(s webrtc.ICEConnectionState) {
		switch s {
		case webrtc.ICEConnectionStateConnected, webrtc.ICEConnectionStateCompleted:
			connOnce.Do(func() { close(connected) })
		case webrtc.ICEConnectionStateFailed:
			errCh <- FailICE
		case webrtc.ICEConnectionStateDisconnected, webrtc.ICEConnectionStateClosed:
			if t.connect.IsZero() {
				errCh <- FailDisconnected
			} else if sink.CallEnded != nil {
				sink.CallEnded("disconnected")
			}
		}
	})
	signaling := &swSignaling{t: t, pcID: randomPCID()}
	pc.OnICECandidate(signaling.sendCandidate)
	ws, resp, err := v.dialVoiceWS(cctx, sw.Signaling, swHeaders(call))
	if resp != nil && resp.Body != nil {
		resp.Body.Close()
	}
	if err != nil {
		pc.Close()
		return nil, &VoiceError{Reason: FailConnect}
	}
	t.ws = ws
	ws.SetReadLimit(1 << 20)
	refused := func(reason string) (VoiceTransport, error) {
		pc.Close()
		ws.Close()
		return nil, &VoiceError{Reason: reason}
	}
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		signaling.read(sink, errCh)
	}()
	offer, err := pc.CreateOffer(nil)
	if err != nil || pc.SetLocalDescription(offer) != nil {
		return refused(FailICE)
	}
	if err := signaling.send(map[string]any{
		"type":    "offer",
		"payload": map[string]any{"sdp": offer.SDP, "type": "offer", "pc_id": signaling.pcID},
	}); err != nil {
		return refused(FailConnect)
	}
	select {
	case <-connected:
	case reason := <-errCh:
		return refused(reason)
	case <-readDone:
		// Причину чтение кладёт до своего конца: если готовы оба события, решает она.
		select {
		case reason := <-errCh:
			return refused(reason)
		default:
			return refused(FailConnect)
		}
	case <-cctx.Done():
		return refused(FailICE)
	}
	t.connect = time.Now()
	return t, nil
}

func randomPCID() string {
	const chars = "abcdefghijklmnopqrstuvwxyz0123456789"
	b := make([]byte, 16)
	n, _ := io.ReadFull(cryptoReader{}, b)
	_ = n
	for i := range b {
		b[i] = chars[int(b[i])%len(chars)]
	}
	return "pc_" + string(b)
}

type cryptoReader struct{}

func (cryptoReader) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = byte(time.Now().UnixNano() >> (i % 8))
	}
	return len(p), nil
}

// CheckVoiceSignaling проверяет wss:// и совпадение host:port сигналинга с host (до отправки токена/заголовков).
func CheckVoiceSignaling(raw, host string) string { return checkVoiceWSS(raw, host) }

func checkVoiceWSS(raw, host string) string {
	if !strings.HasPrefix(raw, "wss://") {
		return FailConnect
	}
	rest := strings.TrimPrefix(raw, "wss://")
	auth := rest
	if i := strings.IndexAny(rest, "/?#"); i >= 0 {
		auth = rest[:i]
	}
	if auth == "" || strings.Contains(auth, "@") {
		return FailConnect
	}
	hp := auth
	if !strings.Contains(hp, ":") {
		hp += ":443"
	}
	want := host
	if !strings.Contains(want, ":") {
		want += ":443"
	}
	if strings.ToLower(hp) != strings.ToLower(want) {
		return FailConnect
	}
	return ""
}

var _ = tls.Config{}
