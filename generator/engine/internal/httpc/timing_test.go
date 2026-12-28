package httpc

import (
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"testing"
	"time"
)

// zeros — тело из n нулевых байт, которое сервер не держит в памяти целиком.
type zeros struct{}

func (zeros) Read(p []byte) (int, error) { clear(p); return len(p), nil }

// Тело, которое шагу не нужно, прочитано и посчитано, но не накоплено: соединение остаётся в пуле, замеры те же.
func TestDoDiscardCountsBytesWithoutKeepingThem(t *testing.T) {
	const size = 8 << 20
	conns := &connCounter{}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		time.Sleep(20 * time.Millisecond)
		_, _ = io.CopyN(w, zeros{}, size)
	}))
	srv.Config.ConnState = conns.hook
	srv.Start()
	defer srv.Close()
	p := NewPool(Options{Policy: allowAll})
	defer p.Close()
	l := p.Acquire()
	defer l.Release()

	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	for i := range 3 {
		req, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
		res, err := l.DoDiscard(req, size)
		if err != nil || res.Response.StatusCode != http.StatusOK {
			t.Fatalf("request %d: %v", i, err)
		}
		if res.Body != nil || res.BytesIn != size || res.Truncated {
			t.Fatalf("request %d: body %d bytes, counted %d, truncated %v", i, len(res.Body), res.BytesIn, res.Truncated)
		}
		if res.Timing.Download < 15*time.Millisecond || res.Timing.Total < res.Timing.Download || res.Timing.Reused != (i > 0) {
			t.Fatalf("request %d: timing %+v", i, res.Timing)
		}
	}
	runtime.ReadMemStats(&after)
	if got := after.TotalAlloc - before.TotalAlloc; got > size {
		t.Fatalf("allocated %d bytes for three discarded bodies of %d", got, size)
	}
	if n := conns.opened.Load(); n != 1 {
		t.Fatalf("%d connections, want 1", n)
	}
}

// Предел тела действует и без накопления: байт учтено не больше предела, как у Do.
func TestDoDiscardStopsAtTheLimit(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.CopyN(w, zeros{}, 1<<20)
	}))
	defer srv.Close()
	p := NewPool(Options{Policy: allowAll})
	defer p.Close()
	l := p.Acquire()
	defer l.Release()
	for name, do := range map[string]func(*http.Request, int64) (*Result, error){"Do": l.Do, "DoDiscard": l.DoDiscard} {
		req, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
		res, err := do(req, 1000)
		if err != nil || !res.Truncated || res.BytesIn != 1000 {
			t.Fatalf("%s: counted %d, truncated %v, %v", name, res.BytesIn, res.Truncated, err)
		}
	}
}
