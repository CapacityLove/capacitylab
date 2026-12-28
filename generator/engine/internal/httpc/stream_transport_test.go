package httpc

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func allowLoopback(netip.Addr) error { return nil }

func tlsConfigFor(srv *httptest.Server) *tls.Config {
	pool := x509.NewCertPool()
	pool.AddCert(srv.Certificate())
	return &tls.Config{RootCAs: pool}
}

func TestStreamTransportModes(t *testing.T) {
	var accepted atomic.Int64
	release := make(chan struct{})

	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		fmt.Fprint(w, "data: hi\n\n")
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	srv.EnableHTTP2 = true
	srv.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			accepted.Add(1)
		}
	}
	srv.StartTLS()
	defer srv.Close()

	// 1. h2-multiplex: 20 одновременных потоков делят общие H2-соединения (< 20 TCP-соединений), все по HTTP/2.
	pool := NewPool(Options{
		Connections: Shared,
		Policy:      allowLoopback,
		TLSConfig:   tlsConfigFor(srv),
	})
	defer pool.Close()

	const nH2 = 20
	var wg sync.WaitGroup
	var opened atomic.Int64
	allOpen := make(chan struct{})
	protos := make([]int, nH2)
	errs := make([]error, nH2)

	firstReady := make(chan struct{})
	for i := 0; i < nH2; i++ {
		if i == 1 {
			<-firstReady // let the shared HTTP/2 connection finish its TLS handshake while stream 0 stays open
		}
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			lease := pool.Acquire()
			defer lease.Release()
			req, _ := http.NewRequestWithContext(context.Background(), "GET", srv.URL+"/sse", nil)
			resp, err := lease.StreamWithMode(req, "h2-multiplex")
			if err != nil {
				errs[idx] = err
				if idx == 0 {
					close(firstReady)
				}
				return
			}
			protos[idx] = resp.ProtoMajor
			if idx == 0 {
				close(firstReady)
			}
			if opened.Add(1) == nH2 {
				close(allOpen)
			}
			_, _ = io.ReadAll(resp.Body)
			_ = resp.Body.Close()
		}(i)
	}
	select {
	case <-allOpen:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for 20 h2-multiplex streams to open")
	}
	h2Conns := accepted.Load()
	close(release)
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("h2 stream %d failed: %v", i, err)
		}
		if protos[i] != 2 {
			t.Fatalf("h2 stream %d negotiated HTTP/%d, want HTTP/2", i, protos[i])
		}
	}
	if h2Conns >= nH2 {
		t.Fatalf("h2-multiplex opened %d TCP connections for %d concurrent streams; expected multiplexing (< %d)", h2Conns, nH2, nH2)
	}

	// 2. http1: против того же H2-сервера 10 одновременных потоков принудительно идут по HTTP/1.1 на отдельных сокетах.
	release = make(chan struct{})
	accepted.Store(0)
	opened.Store(0)
	allOpen = make(chan struct{})
	const nH1 = 10
	protosH1 := make([]int, nH1)
	errsH1 := make([]error, nH1)
	for i := 0; i < nH1; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			lease := pool.Acquire()
			defer lease.Release()
			req, _ := http.NewRequestWithContext(context.Background(), "GET", srv.URL+"/sse", nil)
			resp, err := lease.StreamWithMode(req, "http1")
			if err != nil {
				errsH1[idx] = err
				return
			}
			protosH1[idx] = resp.ProtoMajor
			if opened.Add(1) == nH1 {
				close(allOpen)
			}
			_, _ = io.ReadAll(resp.Body)
			_ = resp.Body.Close()
		}(i)
	}
	select {
	case <-allOpen:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for 10 http1 streams to open")
	}
	h1Conns := accepted.Load()
	close(release)
	wg.Wait()

	for i, err := range errsH1 {
		if err != nil {
			t.Fatalf("http1 stream %d failed: %v", i, err)
		}
		if protosH1[i] != 1 {
			t.Fatalf("http1 stream %d negotiated HTTP/%d, want HTTP/1", i, protosH1[i])
		}
	}
	if h1Conns < nH1 {
		t.Fatalf("http1 opened %d connections for %d concurrent streams; want >= %d", h1Conns, nH1, nH1)
	}

	// 3. h2-multiplex против plain http:// прозрачно откатывается на HTTP/1.1.
	plainSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: ok\n\n")
	}))
	defer plainSrv.Close()
	lease := pool.Acquire()
	defer lease.Release()
	req, _ := http.NewRequestWithContext(context.Background(), "GET", plainSrv.URL+"/sse", nil)
	resp, err := lease.StreamWithMode(req, "h2-multiplex")
	if err != nil {
		t.Fatalf("plain http fallback: %v", err)
	}
	_, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.ProtoMajor != 1 {
		t.Fatalf("plain http fallback negotiated HTTP/%d, want 1", resp.ProtoMajor)
	}
}
