package job

import (
	"crypto/tls"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// Соединение HTTP/2 замолчало без разрыва (пакеты пропадают): следующие запросы должны уйти в новое раньше, чем
// координатор сочтёт часть потерянной (10 с).
func TestServiceTransportLeavesASilentConnection(t *testing.T) {
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.ProtoMajor != 2 {
			t.Errorf("протокол %s", r.Proto)
		}
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()

	// Прокси: первое соединение после silent молча глотает байты обеих сторон.
	proxy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	var silent atomic.Bool
	go func() {
		for n := 0; ; n++ {
			in, err := proxy.Accept()
			if err != nil {
				return
			}
			out, err := net.Dial("tcp", srv.Listener.Addr().String())
			if err != nil {
				return
			}
			first := n == 0
			pipe := func(dst, src net.Conn) {
				defer dst.Close()
				buf := make([]byte, 32<<10)
				for {
					k, err := src.Read(buf)
					if err != nil {
						return
					}
					if first && silent.Load() {
						continue
					}
					if _, err := dst.Write(buf[:k]); err != nil {
						return
					}
				}
			}
			go pipe(out, in)
			go pipe(in, out)
		}
	}()

	transport := serviceTransport()
	transport.TLSClientConfig = &tls.Config{InsecureSkipVerify: true, NextProtos: []string{"h2"}}
	transport.ForceAttemptHTTP2 = true
	client := &http.Client{Transport: transport, Timeout: exchangeTimeout}
	get := func() error {
		res, err := client.Get("https://" + proxy.Addr().String())
		if err != nil {
			return err
		}
		defer res.Body.Close()
		_, err = io.Copy(io.Discard, res.Body)
		return err
	}
	if err := get(); err != nil {
		t.Fatal(err)
	}
	silent.Store(true)
	start := time.Now()
	for get() != nil {
		if time.Since(start) > 9*time.Second {
			t.Fatal("повторы уходят в замолчавшее соединение")
		}
		time.Sleep(pollEvery)
	}
	t.Logf("новое соединение через %v", time.Since(start))
}
