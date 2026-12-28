// Package simtarget — in-memory цель и фейковый Worker для сквозных тестов движка (design.md, «Симуляция
// длинных прогонов в псевдовремени»). Оба — http.RoundTripper без сокетов ОС: внутри пузыря testing/synctest
// ожидание идёт только на таймерах и каналах, и виртуальные часы перематывают часы прогона за доли секунды.
// Случайность — math/rand/v2 PCG с фиксированным seed. Пакет нужен только тестам: бинарь его не импортирует.
package simtarget

import (
	"errors"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Target — цель. Поля задаются до первого запроса.
type Target struct {
	// Start — от этого момента считается elapsed моделей (виртуальное время пузыря).
	Start time.Time
	// Workers — сколько запросов цель обслуживает одновременно; остальные ждут в очереди. 0 — без предела.
	Workers int
	// Latency — время обслуживания запроса; nil — 10 ms.
	Latency func(elapsed time.Duration, inFlight int, rng *rand.Rand) time.Duration
	// Down — соединение отклоняется сразу (нет ответа); nil — цель всегда доступна.
	Down func(elapsed time.Duration) bool
	// Status — код ответа; nil — 200.
	Status func(elapsed time.Duration, rng *rand.Rand) int
	// Body — тело ответа; Header — заголовки ответа сверх Content-Type (например, отметка кеша).
	Body   string
	Header http.Header

	once     sync.Once
	queue    chan struct{}
	mu       sync.Mutex
	rng      *rand.Rand
	inFlight int
	requests int64
	refused  int64
}

// New — цель с seed и телом {"ok":true}; Start — сейчас.
func New(seed uint64) *Target {
	return &Target{Start: time.Now(), Body: `{"ok":true}`, rng: rand.New(rand.NewPCG(seed, seed^0x9e3779b97f4a7c15))}
}

// ErrRefused — так цель «отклоняет соединение».
var ErrRefused = errors.New("connect: connection refused")

// RoundTrip обслуживает запрос: очередь к Workers, задержка модели, ответ. Отмена контекста запроса
// (таймаут шага, http.Client.Timeout, остановка прогона) прерывает и очередь, и обслуживание.
func (t *Target) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Body != nil {
		_, _ = io.Copy(io.Discard, req.Body)
		req.Body.Close()
	}
	t.once.Do(func() {
		if t.Workers > 0 {
			t.queue = make(chan struct{}, t.Workers)
		}
	})
	elapsed := time.Since(t.Start)
	if t.Down != nil && t.Down(elapsed) {
		t.mu.Lock()
		t.refused++
		t.mu.Unlock()
		return nil, &net.OpError{Op: "dial", Net: "tcp", Err: ErrRefused}
	}
	ctx := req.Context()
	if t.queue != nil {
		select {
		case t.queue <- struct{}{}:
			defer func() { <-t.queue }()
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		elapsed = time.Since(t.Start)
	}
	t.mu.Lock()
	t.requests++
	t.inFlight++
	d := 10 * time.Millisecond
	if t.Latency != nil {
		d = t.Latency(elapsed, t.inFlight, t.rng)
	}
	status := http.StatusOK
	if t.Status != nil {
		status = t.Status(elapsed, t.rng)
	}
	t.mu.Unlock()
	defer func() {
		t.mu.Lock()
		t.inFlight--
		t.mu.Unlock()
	}()
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	resp := response(req, status, t.Body)
	for k, vs := range t.Header {
		resp.Header[k] = vs
	}
	return resp, nil
}

// Requests — сколько запросов цель приняла в обслуживание; Refused — сколько отклонила.
func (t *Target) Requests() (requests, refused int64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.requests, t.refused
}

func response(req *http.Request, status int, body string) *http.Response {
	return &http.Response{
		StatusCode: status, Status: strconv.Itoa(status) + " " + http.StatusText(status),
		Proto: "HTTP/1.1", ProtoMajor: 1, ProtoMinor: 1,
		Header:        http.Header{"Content-Type": {"application/json"}},
		Body:          io.NopCloser(strings.NewReader(body)),
		ContentLength: int64(len(body)),
		Request:       req,
	}
}

// Worker — фейковый Worker: GET /job отдаёт задание один раз (дальше 410), PUT /result
// запоминает сводку и заголовки исхода, PUT /progress — последний снимок и, с StopAfter-го снимка, команду
// stop. Токен прогона проверяется, как у настоящего.
type Worker struct {
	Job   []byte
	Token string
	// StopAfter — с этого по счёту снимка ответ несёт {"command":"stop"}; 0 — команды нет.
	StopAfter int

	snapshots int
	snapshot  []byte
	history   [][]byte
	stopT     time.Time

	mu      sync.Mutex
	claimed bool
	result  []byte
	header  http.Header
	resultN int
	resultT time.Time
}

// Base — адрес фейкового Worker.
const Base = "http://worker.test"

// RoundTrip отвечает за Worker.
func (w *Worker) RoundTrip(req *http.Request) (*http.Response, error) {
	var body []byte
	if req.Body != nil {
		body, _ = io.ReadAll(req.Body)
		req.Body.Close()
	}
	if req.Header.Get("Authorization") != "Bearer "+w.Token {
		return response(req, http.StatusUnauthorized, `{}`), nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	switch {
	case req.Method == http.MethodGet && req.URL.Path == "/job":
		if w.claimed {
			return response(req, http.StatusGone, `{}`), nil
		}
		w.claimed = true
		return response(req, http.StatusOK, string(w.Job)), nil
	case req.Method == http.MethodPut && req.URL.Path == "/progress":
		w.snapshots++
		w.snapshot = body
		w.history = append(w.history, body)
		if w.StopAfter > 0 && w.snapshots >= w.StopAfter {
			if w.stopT.IsZero() {
				w.stopT = time.Now()
			}
			return response(req, http.StatusOK, `{"command":"stop"}`), nil
		}
		return response(req, http.StatusOK, `{}`), nil
	case req.Method == http.MethodPut && req.URL.Path == "/result":
		w.result, w.header, w.resultT = body, req.Header.Clone(), time.Now()
		w.resultN++
		return response(req, http.StatusOK, `{}`), nil
	}
	return response(req, http.StatusNotFound, `{}`), nil
}

// Result — последняя принятая сводка, её заголовки, число приёмов и момент последнего.
func (w *Worker) Result() (body []byte, header http.Header, n int, at time.Time) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.result, w.header, w.resultN, w.resultT
}

// Snapshots — все пришедшие снимки по порядку.
func (w *Worker) Snapshots() [][]byte {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([][]byte(nil), w.history...)
}

// Progress — сколько снимков пришло, последний из них и когда впервые ушла команда stop.
func (w *Worker) Progress() (n int, last []byte, stopAt time.Time) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.snapshots, w.snapshot, w.stopT
}
