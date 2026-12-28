package main

import (
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

type buyer struct {
	t      *testing.T
	base   string
	run    string
	client *http.Client
}

func newBuyer(t *testing.T, base, run string) buyer {
	jar, _ := cookiejar.New(nil)
	return buyer{t, base, run, &http.Client{Jar: jar, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}

func (b buyer) ask(method, path, kind, body string) (int, string) {
	b.t.Helper()
	req, _ := http.NewRequest(method, b.base+path, strings.NewReader(body))
	req.Header.Set(runHeader, b.run)
	if kind != "" {
		req.Header.Set("Content-Type", kind)
	}
	res, err := b.client.Do(req)
	if err != nil {
		b.t.Fatal(err)
	}
	defer res.Body.Close()
	text, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(text)
}

var csrfField = regexp.MustCompile(`name="csrf" value="([0-9a-f]+)"`)

func (b buyer) login() {
	b.t.Helper()
	_, form := b.ask("GET", "/login", "", "")
	fields := url.Values{"csrf": {csrfField.FindStringSubmatch(form)[1]}, "user": {"ann"}, "password": {"demo"}}
	if status, body := b.ask("POST", "/login", "application/x-www-form-urlencoded", fields.Encode()); status != 303 {
		b.t.Fatalf("login = %d %s", status, body)
	}
}

func serve(t *testing.T, s *shop) string {
	ts := httptest.NewServer(s.handler())
	t.Cleanup(ts.Close)
	return ts.URL
}

func TestLoginNeedsTheTokenOfItsForm(t *testing.T) {
	base := serve(t, newShop(time.Now))
	b := newBuyer(t, base, "r1")
	if status, _ := b.ask("POST", "/cart", "application/json", `{"product":1}`); status != 401 {
		t.Fatalf("cart without login = %d", status)
	}
	b.ask("GET", "/login", "", "")
	if status, _ := b.ask("POST", "/login", "application/x-www-form-urlencoded", "csrf=x&user=ann&password=demo"); status != 403 {
		t.Fatalf("wrong csrf = %d", status)
	}
	b.login()
	if status, body := b.ask("POST", "/cart", "application/json", `{"product":1}`); status != 201 || !strings.Contains(body, `"count":1`) {
		t.Fatalf("cart = %d %s", status, body)
	}
}

func TestRunsDoNotSeeEachOther(t *testing.T) {
	base := serve(t, newShop(time.Now))
	b := newBuyer(t, base, "r1")
	b.login()
	other := b
	other.run = "r2"
	if status, _ := other.ask("GET", "/cart", "", ""); status != 401 {
		t.Fatalf("a session of another run = %d", status)
	}
}

func TestCheckoutQueueIsPerRun(t *testing.T) {
	base := serve(t, newShop(time.Now))
	var wg sync.WaitGroup
	for _, run := range []string{"r1", "r2"} {
		var ok, busy atomic.Int64
		start := time.Now()
		for range 80 {
			b := newBuyer(t, base, run)
			b.login()
			b.ask("POST", "/cart", "application/json", `{"product":2}`)
			wg.Go(func() {
				switch status, _ := b.ask("POST", "/checkout", "", ""); status {
				case 201:
					ok.Add(1)
				case 503:
					busy.Add(1)
				}
			})
		}
		// Второй прогон начинает, пока у первого ещё очередь.
		t.Cleanup(func() {
			if ok.Load()+busy.Load() != 80 || ok.Load() < 62 || busy.Load() == 0 {
				t.Errorf("%s: %d done, %d refused after %s", run, ok.Load(), busy.Load(), time.Since(start))
			}
		})
	}
	wg.Wait()
}

func TestStateLivesAnHourAndNoiseIsRemembered(t *testing.T) {
	now := time.Now()
	s := newShop(func() time.Time { return now })
	base := serve(t, s)
	b := newBuyer(t, base, "r1")
	b.login()
	s.markNoisy()
	if _, body := b.ask("GET", "/status?run=r1", "", ""); !strings.Contains(body, `"noisy":true`) {
		t.Fatal(body)
	}
	now = now.Add(stateLives)
	if status, _ := b.ask("GET", "/cart", "", ""); status != 401 {
		t.Fatalf("after an hour = %d", status)
	}
	if _, body := b.ask("GET", "/status?run=r1", "", ""); !strings.Contains(body, `"noisy":false`) {
		t.Fatal(body)
	}
}

func TestStreamAndSocket(t *testing.T) {
	base := serve(t, newShop(time.Now))
	b := newBuyer(t, base, "r1")
	if status, body := b.ask("GET", "/events", "", ""); status != 200 || strings.Count(body, "event: stock") != 10 || !strings.Contains(body, "event: done") {
		t.Fatalf("events = %d %s", status, body)
	}
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(base, "http")+"/socket", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.WriteJSON(map[string]any{"id": 7, "text": "hi"})
	var got map[string]any
	if conn.ReadJSON(&got) != nil || got["reply"] != "echo: hi" || got["id"] != 7.0 {
		t.Fatal(got)
	}
}
