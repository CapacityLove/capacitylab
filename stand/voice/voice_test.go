package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pion/ice/v4"
	"github.com/pion/logging"
	"github.com/pion/webrtc/v4"
	pmedia "github.com/pion/webrtc/v4/pkg/media"
)

func TestVoiceControlInitAndProof(t *testing.T) {
	srv := NewServer("capacitylab-verify=test\n", "tok")
	ts := httptest.NewServer(srv)
	defer ts.Close()
	resp, err := http.Get(ts.URL + "/healthz")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("health: %v", err)
	}
	resp, err = http.Get(ts.URL + "/.well-known/capacitylab-verify.txt")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("proof: %v", err)
	}
	req, _ := http.NewRequest("GET", ts.URL+"/__control", nil)
	resp, _ = http.DefaultClient.Do(req)
	if resp.StatusCode != 401 {
		t.Fatalf("control without token=%d", resp.StatusCode)
	}
	req, _ = http.NewRequest("GET", ts.URL+"/__control", nil)
	req.Header.Set("Authorization", "Bearer tok")
	resp, _ = http.DefaultClient.Do(req)
	if resp.StatusCode != 200 {
		t.Fatalf("control with token=%d", resp.StatusCode)
	}
	status, body := doJSON(t, "POST", ts.URL+"/__reset", "{\"profile\":\"defaults\"}", map[string]string{"Authorization": "Bearer tok"})
	if status != 200 {
		t.Fatalf("reset=%d %s", status, body)
	}
	status, body = doJSON(t, "POST", ts.URL+"/api/v1/public/embed/init", "{}", nil)
	if status != 200 || !strings.Contains(body, "session_token") {
		t.Fatalf("init=%d %s", status, body)
	}
	var init struct {
		SessionToken string `json:"session_token"`
	}
	_ = json.Unmarshal([]byte(body), &init)
	status, _ = doJSON(t, "GET", ts.URL+"/api/v1/public/embed/turn-credentials/"+init.SessionToken, "", nil)
	if status != 503 {
		t.Fatalf("turn credentials status=%d", status)
	}

	srv.SetTURN(&TURNConfig{URLs: []string{"turn:turn.example.com:3478?transport=tcp"}, Username: "voice", Password: "secret"})
	status, body = doJSON(t, "GET", ts.URL+"/api/v1/public/embed/turn-credentials/"+init.SessionToken, "", nil)
	if status != 200 || !strings.Contains(body, "turn:turn.example.com:3478?transport=tcp") || !strings.Contains(body, "\"username\":\"voice\"") || !strings.Contains(body, "\"password\":\"secret\"") {
		t.Fatalf("configured turn credentials=%d %s", status, body)
	}
	srv.SetTURN(nil)
	status, _ = doJSON(t, "GET", ts.URL+"/api/v1/public/embed/turn-credentials/"+init.SessionToken, "", nil)
	if status != 503 {
		t.Fatalf("cleared turn credentials status=%d", status)
	}
}

func doJSON(t *testing.T, method, url, body string, headers map[string]string) (int, string) {
	return doJSONWithClient(t, http.DefaultClient, method, url, body, headers)
}

func doJSONWithClient(t *testing.T, client *http.Client, method, url, body string, headers map[string]string) (int, string) {
	t.Helper()
	req, _ := http.NewRequest(method, url, strings.NewReader(body))
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

func waitCh(t *testing.T, ch <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(8 * time.Second):
		t.Fatalf("timeout waiting for %s", what)
	}
}

func TestSmallWebRTCSignalAndTurnResponse(t *testing.T) {
	srv := NewServer("", "tok")
	ts := httptest.NewTLSServer(srv)
	defer ts.Close()
	base := "https://" + strings.TrimPrefix(ts.URL, "https://")
	_, body := doJSONWithClient(t, ts.Client(), "POST", base+"/api/v1/public/embed/init", "{}", nil)
	var init struct {
		SessionToken string `json:"session_token"`
	}
	if err := json.Unmarshal([]byte(body), &init); err != nil || init.SessionToken == "" {
		t.Fatalf("init body=%s", body)
	}
	wsBase := "wss://" + strings.TrimPrefix(ts.URL, "https://")
	dialer := websocket.Dialer{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, HandshakeTimeout: 5 * time.Second}
	ws, _, err := dialer.Dial(wsBase+"/api/v1/ws/public/signaling/"+init.SessionToken, nil)
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer ws.Close()

	m := &webrtc.MediaEngine{}
	if err := m.RegisterCodec(webrtc.RTPCodecParameters{RTPCodecCapability: webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2, SDPFmtpLine: "minptime=10;useinbandfec=1",
	}, PayloadType: 111}, webrtc.RTPCodecTypeAudio); err != nil {
		t.Fatal(err)
	}
	se := webrtc.SettingEngine{}
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	se.LoggerFactory = &logging.DefaultLoggerFactory{Writer: discard{}, DefaultLogLevel: logging.LogLevelDisabled}
	api := webrtc.NewAPI(webrtc.WithMediaEngine(m), webrtc.WithSettingEngine(se))
	pc, err := api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	localTrack, err := webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, "audio", "user")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pc.AddTransceiverFromTrack(localTrack, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendrecv}); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	remoteAudio := make(chan []byte, 256)
	pc.OnTrack(func(remote *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		for {
			pkt, _, err := remote.ReadRTP()
			if err != nil {
				return
			}
			select {
			case remoteAudio <- append([]byte(nil), pkt.Payload...):
			default:
			}
		}
	})
	connected := make(chan struct{})
	var once sync.Once
	pc.OnICEConnectionStateChange(func(st webrtc.ICEConnectionState) {
		if st == webrtc.ICEConnectionStateConnected || st == webrtc.ICEConnectionStateCompleted {
			once.Do(func() { close(connected) })
		}
	})
	writeJSON := func(v any) {
		mu.Lock()
		defer mu.Unlock()
		_ = ws.WriteJSON(v)
	}
	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c == nil {
			return
		}
		j := c.ToJSON()
		writeJSON(map[string]any{"type": "ice-candidate", "payload": map[string]any{
			"pc_id":     "client",
			"candidate": map[string]any{"candidate": j.Candidate, "sdpMid": j.SDPMid, "sdpMLineIndex": j.SDPMLineIndex},
		}})
	})
	readDone := make(chan struct{})
	remoteSet := false
	var pending []webrtc.ICECandidateInit
	go func() {
		defer close(readDone)
		for {
			_, data, err := ws.ReadMessage()
			if err != nil {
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
					SDP string `json:"sdp"`
				}
				if json.Unmarshal(msg.Payload, &p) != nil || p.SDP == "" {
					continue
				}
				if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: p.SDP}); err != nil {
					continue
				}
				remoteSet = true
				for _, c := range pending {
					_ = pc.AddICECandidate(c)
				}
				pending = nil
			case "ice-candidate":
				var p struct {
					Candidate *struct {
						Candidate     string  `json:"candidate"`
						SDPMid        *string `json:"sdpMid"`
						SDPMLineIndex *uint16 `json:"sdpMLineIndex"`
					} `json:"candidate"`
				}
				if json.Unmarshal(msg.Payload, &p) != nil || p.Candidate == nil || p.Candidate.Candidate == "" {
					continue
				}
				init := webrtc.ICECandidateInit{Candidate: p.Candidate.Candidate, SDPMid: p.Candidate.SDPMid, SDPMLineIndex: p.Candidate.SDPMLineIndex}
				if remoteSet {
					_ = pc.AddICECandidate(init)
				} else {
					pending = append(pending, init)
				}
			}
		}
	}()
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	writeJSON(map[string]any{"type": "offer", "payload": map[string]any{"sdp": offer.SDP, "type": "offer", "pc_id": "client"}})
	waitCh(t, connected, "ICE connected")

	active := speechFrames(120)
	go func() {
		ticker := time.NewTicker(20 * time.Millisecond)
		defer ticker.Stop()
		i := 0
		for {
			select {
			case <-readDone:
				return
			case <-ticker.C:
				frame := silenceFrame
				if i < len(active) {
					frame = active[i]
					i++
				}
				_ = localTrack.WriteSample(pmedia.Sample{Data: frame, Duration: 20 * time.Millisecond})
			}
		}
	}()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case p := <-remoteAudio:
			if len(p) > 3 && string(p) != string(silenceFrame) {
				return
			}
		case <-deadline:
			t.Fatal("no agent speech received")
		}
	}
}

type discard struct{}

func (discard) Write(p []byte) (int, error) { return len(p), nil }

var _ = context.Background
