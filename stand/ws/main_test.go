package main

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func testServer() *Server {
	return &Server{
		profile: defaultProfile(), revision: 1, stateID: newUUID(), start: time.Now(), token: "tok",
		agents: map[string]*agentRun{}, wsRooms: map[string]map[*wsClient]struct{}{}, wsClients: map[*wsClient]struct{}{},
	}
}

func TestControlAndWebSocketChat(t *testing.T) {
	srv := testServer()
	ts := httptest.NewServer(srv)
	defer ts.Close()
	resp, err := ts.Client().Get(ts.URL + "/healthz")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("health: %v", err)
	}
	resp.Body.Close()
	req := httptest.NewRequest("GET", ts.URL+"/__control", nil)
	w := httptest.NewRecorder()
	srv.ServeHTTP(w, req)
	if w.Code != 401 {
		t.Fatalf("control without token = %d", w.Code)
	}
	req = httptest.NewRequest("POST", ts.URL+"/__reset", strings.NewReader(`{"profile":"defaults"}`))
	req.Header.Set("Authorization", "Bearer tok")
	w = httptest.NewRecorder()
	srv.ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("reset = %d %s", w.Code, w.Body.String())
	}
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(ts.URL, "http")+"/ws?room=r1", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer ws.Close()
	readRaw := func() []byte {
		_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, data, err := ws.ReadMessage()
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		return data
	}
	read := func() map[string]any {
		data := readRaw()
		var m map[string]any
		_ = json.Unmarshal(data, &m)
		return m
	}
	if m := read(); m["type"] != "welcome" {
		t.Fatalf("welcome: %v", m)
	}
	_ = ws.WriteMessage(websocket.TextMessage, []byte("ping"))
	if string(readRaw()) != "pong" {
		t.Fatalf("pong mismatch")
	}
	_ = ws.WriteJSON(map[string]any{"type": "join", "room": "r1"})
	if m := read(); m["type"] != "joined" {
		t.Fatalf("joined: %v", m)
	}
	if m := read(); m["type"] != "event" {
		t.Fatalf("event: %v", m)
	}
	_ = ws.WriteJSON(map[string]any{"type": "message", "room": "r1", "text": "hello", "id": 1})
	if m := read(); m["type"] != "message" || m["text"] != "hello" {
		t.Fatalf("message: %v", m)
	}
}
