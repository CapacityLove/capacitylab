package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	runHeader = "X-Capacitylab-Load-Run-Id"
	// Оформление обслуживается по одному: 12,5 в секунду, поэтому 12/с проходят, а 15/с копят очередь.
	checkoutEvery = 80 * time.Millisecond
	// Дольше в очереди не ждут: 503, как у настоящей перегруженной кассы.
	checkoutWait = 5 * time.Second
	stateLives   = time.Hour
	maxRuns      = 500
	maxSessions  = 5000
	maxCart      = 50
	maxStreams   = 2000
	bodyLimit    = 16 << 10
	// Таймер проснулся позже на столько — машине стенда не хватает процессора, и её задержки попадут в замер.
	noisyLag = 50 * time.Millisecond
)

var runID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

type product struct {
	ID    int    `json:"id"`
	Name  string `json:"name"`
	Price int    `json:"price"`
}

type session struct {
	csrf   string
	user   string
	cart   []int
	orders int
}

// run — состояние одного прогона.
type run struct {
	mu       sync.Mutex
	seen     time.Time
	sessions map[string]*session
	// Когда касса освободится.
	free  time.Time
	noisy bool
}

type shop struct {
	now     func() time.Time
	mu      sync.Mutex
	runs    map[string]*run
	noisy   time.Time
	streams chan struct{}
}

func newShop(now func() time.Time) *shop {
	return &shop{now: now, runs: map[string]*run{}, streams: make(chan struct{}, maxStreams)}
}

// watch следит, успевает ли сама машина: опоздание помечает все идущие прогоны.
func (s *shop) watch() {
	const every = 100 * time.Millisecond
	for {
		before := time.Now()
		time.Sleep(every)
		if time.Since(before)-every > noisyLag {
			s.markNoisy()
		}
	}
}

func (s *shop) markNoisy() {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	s.noisy = now
	for _, r := range s.runs {
		r.mu.Lock()
		if now.Sub(r.seen) < 10*time.Second {
			r.noisy = true
		}
		r.mu.Unlock()
	}
}

// runOf — состояние прогона запроса; без заголовка все посетители в одном «guest». nil — стенд полон.
func (s *shop) runOf(id string) *run {
	if !runID.MatchString(id) {
		id = "guest"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	r := s.runs[id]
	if r != nil && now.Sub(r.seen) >= stateLives {
		r = nil
	}
	if r == nil {
		for key, old := range s.runs {
			if now.Sub(old.seen) >= stateLives {
				delete(s.runs, key)
			}
		}
		if len(s.runs) >= maxRuns {
			return nil
		}
		r = &run{sessions: map[string]*session{}}
		s.runs[id] = r
	}
	r.seen = now
	return r
}

func token() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func catalog() []product {
	names := []string{"Mug", "Notebook", "Lamp", "Chair", "Backpack", "Bottle", "Clock", "Poster", "Pen", "Cushion"}
	out := make([]product, 0, 40)
	for i := range 40 {
		out = append(out, product{ID: i + 1, Name: fmt.Sprintf("%s %d", names[i%len(names)], i/len(names)+1), Price: 500 + i*75})
	}
	return out
}

func answer(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func refuse(w http.ResponseWriter, status int, code, message string) {
	answer(w, status, map[string]any{"error": map[string]string{"code": code, "message": message}})
}

type visit struct {
	run     *run
	session *session
}

// Сессия покупателя: по куке; `start` заводит новую.
func (s *shop) visit(w http.ResponseWriter, r *http.Request, start bool) (visit, bool) {
	state := s.runOf(r.Header.Get(runHeader))
	if state == nil {
		refuse(w, http.StatusServiceUnavailable, "stand_full", "The demo shop holds too many runs now; try again in a few minutes.")
		return visit{}, false
	}
	state.mu.Lock()
	defer state.mu.Unlock()
	if cookie, err := r.Cookie("sid"); err == nil {
		if found := state.sessions[cookie.Value]; found != nil {
			return visit{state, found}, true
		}
	}
	if !start {
		refuse(w, http.StatusUnauthorized, "login_required", "Open /login and post its form first.")
		return visit{}, false
	}
	if len(state.sessions) >= maxSessions {
		// Прогон в пределах стенда столько не заводит: выбрасываем любую.
		for key := range state.sessions {
			delete(state.sessions, key)
			break
		}
	}
	id, fresh := token(), &session{csrf: token()}
	state.sessions[id] = fresh
	http.SetCookie(w, &http.Cookie{Name: "sid", Value: id, Path: "/", HttpOnly: true, SameSite: http.SameSiteLaxMode})
	return visit{state, fresh}, true
}

const page = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Demo shop</title>
<body><h1>Demo shop</h1><p>A training target of CapacityLab: no payments, no mail, state lives an hour.</p>%s</body></html>`

func html(w http.ResponseWriter, body string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = io.WriteString(w, fmt.Sprintf(page, body))
}

func (s *shop) handler() http.Handler {
	products := catalog()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, _ *http.Request) {
		html(w, `<ul><li><a href="/catalog">/catalog</a><li><a href="/login">/login</a><li><a href="/slow">/slow</a><li><a href="/events">/events</a><li>/socket</ul>`)
	})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "ok\n") })
	mux.HandleFunc("GET /status", func(w http.ResponseWriter, r *http.Request) {
		answer(w, http.StatusOK, s.status(r.URL.Query().Get("run")))
	})
	mux.HandleFunc("GET /catalog", func(w http.ResponseWriter, _ *http.Request) {
		answer(w, http.StatusOK, map[string]any{"items": products})
	})
	mux.HandleFunc("GET /product/{id}", func(w http.ResponseWriter, r *http.Request) {
		id, err := strconv.Atoi(r.PathValue("id"))
		if err != nil || id < 1 || id > len(products) {
			refuse(w, http.StatusNotFound, "no_product", "No such product.")
			return
		}
		answer(w, http.StatusOK, products[id-1])
	})
	mux.HandleFunc("GET /login", func(w http.ResponseWriter, r *http.Request) {
		if v, ok := s.visit(w, r, true); ok {
			html(w, `<form method="post" action="/login"><input type="hidden" name="csrf" value="`+v.session.csrf+
				`"><input name="user" value="ann"><input name="password" type="password"><button>Log in</button></form>`)
		}
	})
	mux.HandleFunc("POST /login", s.login)
	mux.HandleFunc("GET /cart", func(w http.ResponseWriter, r *http.Request) {
		if v, ok := s.customer(w, r); ok {
			v.run.mu.Lock()
			items := append([]int{}, v.session.cart...)
			v.run.mu.Unlock()
			answer(w, http.StatusOK, map[string]any{"items": items, "count": len(items)})
		}
	})
	mux.HandleFunc("POST /cart", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Product int `json:"product"`
		}
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, bodyLimit)).Decode(&body) != nil || body.Product < 1 || body.Product > len(products) {
			refuse(w, http.StatusUnprocessableEntity, "bad_product", `Send {"product": 1..40}.`)
			return
		}
		v, ok := s.customer(w, r)
		if !ok {
			return
		}
		v.run.mu.Lock()
		if len(v.session.cart) < maxCart {
			v.session.cart = append(v.session.cart, body.Product)
		}
		count := len(v.session.cart)
		v.run.mu.Unlock()
		answer(w, http.StatusCreated, map[string]any{"count": count})
	})
	mux.HandleFunc("POST /checkout", s.checkout)
	mux.HandleFunc("GET /slow", func(w http.ResponseWriter, r *http.Request) {
		if pause(r, 1500*time.Millisecond) {
			answer(w, http.StatusOK, map[string]any{"ok": true})
		}
	})
	mux.HandleFunc("GET /events", s.limited(s.events))
	mux.HandleFunc("GET /socket", s.limited(s.socket))
	return http.MaxBytesHandler(mux, bodyLimit)
}

func (s *shop) status(id string) map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	noisy := !s.noisy.IsZero() && s.now().Sub(s.noisy) < time.Minute
	if r := s.runs[id]; r != nil {
		r.mu.Lock()
		noisy = r.noisy
		r.mu.Unlock()
	}
	return map[string]any{"noisy": noisy, "runs": len(s.runs)}
}

func (s *shop) login(w http.ResponseWriter, r *http.Request) {
	v, ok := s.visit(w, r, false)
	if !ok {
		return
	}
	user, password := strings.TrimSpace(r.PostFormValue("user")), r.PostFormValue("password")
	v.run.mu.Lock()
	defer v.run.mu.Unlock()
	if r.PostFormValue("csrf") != v.session.csrf {
		refuse(w, http.StatusForbidden, "csrf", "The csrf field is not the one of this session's form.")
		return
	}
	// Пароль у всех один и написан в шаблоне: это не секрет.
	if user == "" || len(user) > 64 || password != "demo" {
		refuse(w, http.StatusUnauthorized, "bad_login", "The password of every demo user is demo.")
		return
	}
	v.session.user, v.session.csrf = user, token()
	http.Redirect(w, r, "/cart", http.StatusSeeOther)
}

// customer — сессия, которая уже вошла.
func (s *shop) customer(w http.ResponseWriter, r *http.Request) (visit, bool) {
	v, ok := s.visit(w, r, false)
	if !ok {
		return v, false
	}
	v.run.mu.Lock()
	in := v.session.user != ""
	v.run.mu.Unlock()
	if !in {
		refuse(w, http.StatusUnauthorized, "login_required", "Open /login and post its form first.")
	}
	return v, in
}

func (s *shop) checkout(w http.ResponseWriter, r *http.Request) {
	v, ok := s.customer(w, r)
	if !ok {
		return
	}
	v.run.mu.Lock()
	if len(v.session.cart) == 0 {
		v.run.mu.Unlock()
		refuse(w, http.StatusConflict, "empty_cart", "The cart is empty.")
		return
	}
	now := s.now()
	start := v.run.free
	if start.Before(now) {
		start = now
	}
	done := start.Add(checkoutEvery)
	if done.Sub(now) > checkoutWait {
		v.run.mu.Unlock()
		w.Header().Set("Retry-After", "5")
		refuse(w, http.StatusServiceUnavailable, "checkout_busy", "The checkout queue is full.")
		return
	}
	v.run.free = done
	v.session.cart = nil
	v.session.orders++
	order := v.session.orders
	v.run.mu.Unlock()
	if pause(r, done.Sub(now)) {
		answer(w, http.StatusCreated, map[string]any{"order": fmt.Sprintf("demo-%d", order)})
	}
}

func pause(r *http.Request, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-r.Context().Done():
		return false
	}
}

func (s *shop) limited(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		select {
		case s.streams <- struct{}{}:
			defer func() { <-s.streams }()
			next(w, r)
		default:
			refuse(w, http.StatusServiceUnavailable, "stand_full", "Too many open streams.")
		}
	}
}

func (s *shop) events(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	flush := http.NewResponseController(w)
	for i := 1; i <= 10; i++ {
		if _, err := fmt.Fprintf(w, "id: %d\nevent: stock\ndata: {\"product\":%d,\"left\":%d}\n\n", i, i, 100-i); err != nil || flush.Flush() != nil {
			return
		}
		if i < 10 && !pause(r, 500*time.Millisecond) {
			return
		}
	}
	_, _ = io.WriteString(w, "event: done\ndata: {}\n\n")
}

var upgrader = websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}

func (s *shop) socket(w http.ResponseWriter, r *http.Request) {
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	conn.SetReadLimit(bodyLimit)
	for {
		_ = conn.SetReadDeadline(time.Now().Add(time.Minute))
		var ask struct {
			ID   any    `json:"id"`
			Text string `json:"text"`
		}
		if conn.ReadJSON(&ask) != nil {
			return
		}
		_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
		if conn.WriteJSON(map[string]any{"id": ask.ID, "reply": "echo: " + ask.Text}) != nil {
			return
		}
	}
}
