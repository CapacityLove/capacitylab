package media

import (
	"context"
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestVoiceIceRejectsForeignRedirectAndSendsHeadersToHost(t *testing.T) {
	var foreignHits atomic.Int32
	foreign := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		foreignHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer foreign.Close()
	var gotOrigin, gotAuth, gotCookie, gotPath string
	hostSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotOrigin = r.Header.Get("Origin")
		gotAuth = r.Header.Get("Authorization")
		if c, err := r.Cookie("sid"); err == nil {
			gotCookie = c.Value
		}
		gotPath = r.URL.Path
		switch r.URL.Path {
		case "/turn":
			http.Redirect(w, r, foreign.URL+"/stolen", http.StatusFound)
		case "/turn503":
			w.WriteHeader(http.StatusServiceUnavailable)
		case "/turncreds":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"uris":["turn:127.0.0.1:3478"],"username":"u","password":"p"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer hostSrv.Close()
	host := strings.TrimPrefix(hostSrv.URL, "https://")
	client := &VoiceClients{
		Policy:    func(netip.Addr) error { return nil },
		TLSConfig: &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // test TLS server with self-signed cert
		Timeout:   time.Second,
	}
	call := func(get string, optional bool) *VoiceCall {
		return &VoiceCall{
			Spec: &VoiceSpec{Transport: "smallwebrtc", Host: host, SmallWebRTC: &VoiceSmallWebRTC{
				Signaling: "wss://" + host + "/signal",
				ICE:       &VoiceICE{Get: get, Optional: optional, URLs: "/uris", Username: "/username", Credential: "/password"},
			}},
			Headers: http.Header{"Origin": {"http://localhost:3010"}, "Authorization": {"Bearer test-header"}},
			Cookies: []*http.Cookie{{Name: "sid", Value: "cookie-1"}},
		}
	}
	_, err := client.voiceIceServers(context.Background(), call("/turn", false))
	if err == nil {
		t.Fatal("foreign redirect must fail the ICE credential fetch")
	}
	if ve, ok := err.(*VoiceError); !ok || ve.Reason != FailICE {
		t.Fatalf("redirect error: %v", err)
	}
	if foreignHits.Load() != 0 {
		t.Fatalf("foreign host was contacted %d times", foreignHits.Load())
	}
	if gotPath != "/turn" || gotOrigin != "http://localhost:3010" || gotAuth != "Bearer test-header" || gotCookie != "cookie-1" {
		t.Fatalf("host request headers/path: path=%q origin=%q auth=%q cookie=%q", gotPath, gotOrigin, gotAuth, gotCookie)
	}

	// optional 503 continues without TURN servers and does not fail the step.
	servers, err := client.voiceIceServers(context.Background(), call("/turn503", true))
	if err != nil || len(servers) != 0 {
		t.Fatalf("optional 503: servers=%v err=%v", servers, err)
	}
	if _, err := client.voiceIceServers(context.Background(), call("/turn503", false)); err == nil {
		t.Fatal("non-optional 503 must fail")
	}

	servers, err = client.voiceIceServers(context.Background(), call("/turncreds", false))
	if err != nil || len(servers) != 1 || len(servers[0].URLs) != 1 || servers[0].URLs[0] != "turn:127.0.0.1:3478" || servers[0].Username != "u" || servers[0].Credential != "p" {
		t.Fatalf("credentials: servers=%+v err=%v", servers, err)
	}
}

func TestVoiceSignalingHandshakeCarriesStepHeadersAndCookies(t *testing.T) {
	got := make(chan http.Header, 1)
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got <- r.Header.Clone()
		up, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer up.Close()
		for {
			if _, _, err := up.ReadMessage(); err != nil {
				return
			}
		}
	}))
	defer srv.Close()
	host := strings.TrimPrefix(srv.URL, "https://")
	client := &VoiceClients{
		Policy:    func(netip.Addr) error { return nil },
		TLSConfig: &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // test server
	}
	header := http.Header{"Origin": {"http://localhost:3010"}, "Authorization": {"Bearer test-header"}, "Cookie": {"sid=cookie-1"}}
	ws, resp, err := client.dialVoiceWS(context.Background(), "wss://"+host+"/api/v1/ws/public/signaling/token", header)
	if resp != nil && resp.Body != nil {
		resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer ws.Close()
	select {
	case h := <-got:
		if h.Get("Origin") != "http://localhost:3010" || h.Get("Authorization") != "Bearer test-header" || h.Get("Cookie") != "sid=cookie-1" {
			t.Fatalf("handshake headers: origin=%q auth=%q cookie=%q", h.Get("Origin"), h.Get("Authorization"), h.Get("Cookie"))
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no handshake received")
	}
}

func TestVoiceHostValidationBeforeTokenOrHeaders(t *testing.T) {
	if CheckURL("wss://other.example.com/rtc", "voice.example.com") == "" {
		t.Fatal("LiveKit URL to another host must be refused")
	}
	if CheckURL("wss://voice.example.com/rtc", "voice.example.com") != "" {
		t.Fatal("matching LiveKit host must be accepted")
	}
	if CheckVoiceSignaling("wss://other.example.com:8443/signal", "voice.example.com:8443") == "" {
		t.Fatal("SmallWebRTC signaling to another host must be refused")
	}
	if CheckVoiceSignaling("wss://voice.example.com:8443/signal", "voice.example.com:8443") != "" {
		t.Fatal("matching SmallWebRTC host must be accepted")
	}
	if CheckVoiceSignaling("ws://voice.example.com:8443/signal", "voice.example.com:8443") == "" {
		t.Fatal("plain ws signaling must be refused")
	}
}
