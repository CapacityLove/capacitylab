package simtarget

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// SSE — цель-поток Server-Sent Events без сокетов ОС: тело — io.Pipe, события пишет горутина через Every.
// После Events событий с выводом сервер шлёт [DONE] и закрывает поток (EOF); с BreakAfter > 0 поток рвётся
// после стольких событий (ошибка чтения, как сброс соединения); Status ≠ 0 — код ответа без потока.
type SSE struct {
	Every      time.Duration
	Events     int
	BreakAfter int
	Status     int
	// Error — после первого события сервер шлёт `event: error`; Fail — соединение не открывается (до заголовков).
	Error bool
	Fail  bool
}

// ErrReset — так поток «рвётся».
var ErrReset = errors.New("read: connection reset by peer")

// RoundTrip открывает поток.
func (s *SSE) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Body != nil {
		_, _ = io.Copy(io.Discard, req.Body)
		req.Body.Close()
	}
	if s.Fail {
		return nil, &net.OpError{Op: "dial", Net: "tcp", Err: ErrRefused}
	}
	if s.Status != 0 {
		return response(req, s.Status, `{"error":"overloaded"}`), nil
	}
	ctx := req.Context()
	pr, pw := io.Pipe()
	go func() {
		wait := func() bool {
			t := time.NewTimer(s.Every)
			defer t.Stop()
			select {
			case <-t.C:
				return true
			case <-ctx.Done():
				pw.CloseWithError(ctx.Err())
				return false
			}
		}
		if _, err := io.WriteString(pw, ": keepalive\n\nevent: ping\ndata: {}\n\n"); err != nil {
			return
		}
		for i := 1; i <= s.Events; i++ {
			if !wait() {
				return
			}
			event := fmt.Sprintf(`data: {"choices":[{"delta":{"content":"t%d"}}],"usage":{"completion_tokens":%d}}`+"\n\n", i, i)
			if _, err := io.WriteString(pw, event); err != nil {
				return
			}
			if s.Error && i == 1 {
				_, _ = io.WriteString(pw, "event: error\ndata: {\"type\":\"error\"}\n\n")
			}
			if s.BreakAfter > 0 && i >= s.BreakAfter {
				pw.CloseWithError(ErrReset)
				return
			}
		}
		_, _ = io.WriteString(pw, "data: [DONE]\n\n")
		pw.Close()
	}()
	return &http.Response{
		StatusCode: http.StatusOK, Status: "200 OK", Proto: "HTTP/1.1", ProtoMajor: 1, ProtoMinor: 1,
		Header: http.Header{"Content-Type": {"text/event-stream"}}, Body: pr, ContentLength: -1, Request: req,
	}, nil
}

// WS — сервер WebSocket поверх net.Pipe(): Dial — подмена TCP (httpc.Options.DialSession). На каждое текстовое
// сообщение, кроме Heartbeat, отвечает эхом через ReplyDelay; через Push шлёт сам `{"type":"ping"}`; с
// CloseAfter > 0 закрывает сессию сам (closed_early); Refuse ≠ 0 — апгрейда нет, ответ с этим кодом.
type WS struct {
	ReplyDelay time.Duration
	Push       time.Duration
	CloseAfter time.Duration
	Refuse     int
	Heartbeat  string
	// StopReading — после апгрейда сервер ничего не читает и не пишет, пока клиент не уйдёт; Oversize — сразу шлёт сообщение 2 MiB.
	StopReading bool
	Oversize    bool
	// Delay — задержка эха по числу открытых сессий (вместо ReplyDelay); Drop — эхо на каждое второе сообщение не идёт.
	Delay func(open int) time.Duration
	Drop  bool

	mu         sync.Mutex
	open, peak int
	sessions   int
	heartbeats int64
	echoes     int64
	pongs      int64
}

// Dial открывает сессию: клиенту — один конец трубы, серверная горутина — на другом.
func (w *WS) Dial(ctx context.Context, _, _ string) (net.Conn, error) {
	client, server := net.Pipe()
	c := &clientConn{Conn: client, gone: make(chan struct{})}
	go w.serve(server, c.gone)
	return c, nil
}

// clientConn — конец клиента: Close сообщает серверу, что клиент ушёл (сервер, который не читает, иначе не узнал бы).
type clientConn struct {
	net.Conn
	once sync.Once
	gone chan struct{}
}

func (c *clientConn) Close() error {
	c.once.Do(func() { close(c.gone) })
	return c.Conn.Close()
}

// Stats — сессий всего, одновременно в пике, сейчас открыто, принятых heartbeat и ответов на ping.
func (w *WS) Stats() (sessions, peak, open int, heartbeats, pongs int64) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.sessions, w.peak, w.open, w.heartbeats, w.pongs
}

// hijacker — http.ResponseWriter с Hijack для websocket.Upgrader поверх трубы.
type hijacker struct {
	conn net.Conn
	brw  *bufio.ReadWriter
	h    http.Header
}

func (h *hijacker) Header() http.Header         { return h.h }
func (h *hijacker) Write(b []byte) (int, error) { return h.conn.Write(b) }
func (h *hijacker) WriteHeader(code int) {
	fmt.Fprintf(h.conn, "HTTP/1.1 %d %s\r\nContent-Length: 0\r\n\r\n", code, http.StatusText(code))
}
func (h *hijacker) Hijack() (net.Conn, *bufio.ReadWriter, error) { return h.conn, h.brw, nil }

func (w *WS) serve(conn net.Conn, gone <-chan struct{}) {
	defer conn.Close()
	br := bufio.NewReader(conn)
	req, err := http.ReadRequest(br)
	if err != nil {
		return
	}
	if w.Refuse != 0 {
		fmt.Fprintf(conn, "HTTP/1.1 %d %s\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", w.Refuse, http.StatusText(w.Refuse))
		return
	}
	up := websocket.Upgrader{ReadBufferSize: 512, WriteBufferSize: 512, Subprotocols: websocket.Subprotocols(req)}
	ws, err := up.Upgrade(&hijacker{conn: conn, brw: bufio.NewReadWriter(br, bufio.NewWriter(conn)), h: http.Header{}}, req, nil)
	if err != nil {
		return
	}
	if w.StopReading {
		<-gone
		return
	}
	w.mu.Lock()
	w.sessions++
	w.open++
	w.peak = max(w.peak, w.open)
	w.mu.Unlock()
	defer func() {
		w.mu.Lock()
		w.open--
		w.mu.Unlock()
	}()
	if w.Oversize {
		if ws.WriteMessage(websocket.TextMessage, make([]byte, 2<<20)) != nil {
			return
		}
	}
	in := make(chan string, 16)
	done := make(chan struct{})
	defer close(done)
	go func() {
		defer close(in)
		for {
			kind, data, err := ws.ReadMessage()
			if err != nil {
				return
			}
			if kind == websocket.TextMessage {
				select {
				case in <- string(data):
				case <-done:
					return
				}
			}
		}
	}()
	var push, closeAt <-chan time.Time
	if w.Push > 0 {
		t := time.NewTicker(w.Push)
		defer t.Stop()
		push = t.C
	}
	if w.CloseAfter > 0 {
		t := time.NewTimer(w.CloseAfter)
		defer t.Stop()
		closeAt = t.C
	}
	type reply struct {
		at   time.Time
		text string
	}
	var queue []reply
	timer := time.NewTimer(time.Hour)
	timer.Stop()
	defer timer.Stop()
	arm := func() {
		if len(queue) > 0 {
			timer.Reset(max(time.Until(queue[0].at), 0))
		}
	}
	for {
		select {
		case <-closeAt:
			return
		case <-push:
			if ws.WriteMessage(websocket.TextMessage, []byte(`{"type":"ping"}`)) != nil {
				return
			}
		case <-timer.C:
			if len(queue) > 0 {
				if ws.WriteMessage(websocket.TextMessage, []byte(queue[0].text)) != nil {
					return
				}
				queue = queue[1:]
				arm()
			}
		case text, ok := <-in:
			if !ok {
				return
			}
			w.mu.Lock()
			switch {
			case w.Heartbeat != "" && text == w.Heartbeat:
				w.heartbeats++
				w.mu.Unlock()
				continue
			case strings.Contains(text, "pong"):
				w.pongs++
				w.mu.Unlock()
				continue
			}
			delay, open := w.ReplyDelay, w.open
			w.echoes++
			drop := w.Drop && w.echoes%2 == 0
			w.mu.Unlock()
			if w.Delay != nil {
				delay = w.Delay(open)
			}
			if drop {
				continue
			}
			queue = append(queue, reply{at: time.Now().Add(delay), text: text})
			if len(queue) == 1 {
				arm()
			}
		}
	}
}
