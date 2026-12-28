package media

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pion/webrtc/v4"
	pmedia "github.com/pion/webrtc/v4/pkg/media"
)

// swAgent — агент SmallWebRTC на loopback: кандидаты уходят раньше answer, затем идёт звук и по hangUp — call-ended.
func swAgent(t *testing.T, refuse bool, hangUp <-chan struct{}) *VoiceCall {
	t.Helper()
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		var mu sync.Mutex
		send := func(kind string, payload any) {
			mu.Lock()
			defer mu.Unlock()
			_ = ws.WriteJSON(map[string]any{"type": kind, "payload": payload})
		}
		pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
		if err != nil {
			t.Error(err)
			return
		}
		defer pc.Close()
		pc.OnICECandidate(func(c *webrtc.ICECandidate) {
			if c != nil {
				j := c.ToJSON()
				send("ice-candidate", map[string]any{"candidate": map[string]any{"candidate": j.Candidate, "sdpMid": j.SDPMid, "sdpMLineIndex": j.SDPMLineIndex}})
			}
		})
		track, err := webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, "audio", "agent")
		if err != nil {
			t.Error(err)
			return
		}
		for {
			var msg struct {
				Type    string `json:"type"`
				Payload struct {
					SDP       string `json:"sdp"`
					Candidate *struct {
						Candidate     string  `json:"candidate"`
						SDPMid        *string `json:"sdpMid"`
						SDPMLineIndex *uint16 `json:"sdpMLineIndex"`
					} `json:"candidate"`
				} `json:"payload"`
			}
			_, data, err := ws.ReadMessage()
			if err != nil {
				return
			}
			if json.Unmarshal(data, &msg) != nil {
				continue
			}
			switch {
			case msg.Type == "offer" && refuse:
				send("error", map[string]any{"message": "no"})
			case msg.Type == "offer":
				_ = pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: msg.Payload.SDP})
				_, _ = pc.AddTrack(track)
				answer, _ := pc.CreateAnswer(nil)
				_ = pc.SetLocalDescription(answer)
				time.Sleep(100 * time.Millisecond)
				send("answer", map[string]any{"sdp": answer.SDP, "type": "answer"})
				go func() {
					for {
						select {
						case <-hangUp:
							send("call-ended", nil)
							return
						case <-r.Context().Done():
							return
						case <-time.After(20 * time.Millisecond):
							if track.WriteSample(pmedia.Sample{Data: []byte{0xf8, 0xff, 0xfe}, Duration: 20 * time.Millisecond}) != nil {
								return
							}
						}
					}
				}()
			case msg.Type == "ice-candidate" && msg.Payload.Candidate != nil && pc.RemoteDescription() != nil:
				c := msg.Payload.Candidate
				_ = pc.AddICECandidate(webrtc.ICECandidateInit{Candidate: c.Candidate, SDPMid: c.SDPMid, SDPMLineIndex: c.SDPMLineIndex})
			}
		}
	}))
	t.Cleanup(srv.Close)
	host := strings.TrimPrefix(srv.URL, "https://")
	return &VoiceCall{Spec: &VoiceSpec{Transport: "smallwebrtc", Host: host, SmallWebRTC: &VoiceSmallWebRTC{Signaling: "wss://" + host + "/signal"}}}
}

func swClient() *VoiceClients {
	return &VoiceClients{
		Policy:    func(netip.Addr) error { return nil },
		TLSConfig: &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // тестовый сервер с самоподписанным сертификатом
		Timeout:   10 * time.Second,
	}
}

func TestSmallWebRTCConnectsHearsTheAgentAndItsHangUp(t *testing.T) {
	hangUp := make(chan struct{})
	audio, ended := make(chan struct{}, 1), make(chan string, 4)
	tr, err := swClient().OpenVoice(context.Background(), swAgent(t, false, hangUp), VoiceSink{
		Audio: func(string, []byte, time.Time) {
			select {
			case audio <- struct{}{}:
			default:
			}
		},
		CallEnded: func(reason string) { ended <- reason },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer tr.Close()
	select {
	case <-audio:
	case <-time.After(10 * time.Second):
		t.Fatal("no audio from the agent")
	}
	close(hangUp)
	select {
	case reason := <-ended:
		if reason != "call-ended" {
			t.Fatalf("ended: %q", reason)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the hang-up was not reported")
	}
}

func TestSmallWebRTCRefusedOfferIsAConnectFailure(t *testing.T) {
	_, err := swClient().OpenVoice(context.Background(), swAgent(t, true, nil), VoiceSink{})
	var refused *VoiceError
	if !errors.As(err, &refused) || refused.Reason != FailConnect {
		t.Fatalf("got %v", err)
	}
}

// Непринятый answer — это отказ ice, даже если конец чтения сигналинга готов в тот же миг. Агент шлёт answer до offer:
// к ожиданию соединения готовы оба события, и случайный выбор виден за несколько повторов.
func TestSmallWebRTCRejectedAnswerIsAnIceFailure(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		_ = ws.WriteJSON(map[string]any{"type": "answer", "payload": map[string]any{"sdp": "not an sdp"}})
		for {
			if _, _, err := ws.ReadMessage(); err != nil {
				return
			}
		}
	}))
	defer srv.Close()
	host := strings.TrimPrefix(srv.URL, "https://")
	call := &VoiceCall{Spec: &VoiceSpec{Transport: "smallwebrtc", Host: host, SmallWebRTC: &VoiceSmallWebRTC{Signaling: "wss://" + host + "/signal"}}}
	for i := range 30 {
		_, err := swClient().OpenVoice(context.Background(), call, VoiceSink{})
		var refused *VoiceError
		if !errors.As(err, &refused) || refused.Reason != FailICE {
			t.Fatalf("attempt %d: got %v", i, err)
		}
	}
}
