package media

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"
)

type fixedResolver []netip.Addr

func (r fixedResolver) LookupNetIP(context.Context, string, string) ([]netip.Addr, error) {
	return r, nil
}

// mediaDials — все пути, которыми медиаклиенты открывают TCP; nil — сервер ответил.
func mediaDials(policy func(netip.Addr) error, resolver fixedResolver, port string) map[string]func(context.Context) error {
	host := "media.example.com:" + port
	voice := &VoiceClients{Policy: policy, resolver: resolver, Timeout: 5 * time.Second,
		TLSConfig: &tls.Config{InsecureSkipVerify: true}} //nolint:gosec // самоподписанный сертификат теста
	return map[string]func(context.Context) error{
		"livekit signal": func(ctx context.Context) error {
			conn, err := (&LiveKit{Policy: policy, resolver: resolver}).addresses().dial(ctx, "tcp", host)
			if err == nil {
				conn.Close()
			}
			return err
		},
		"smallwebrtc signal": func(ctx context.Context) error {
			_, resp, err := voice.dialVoiceWS(ctx, "wss://"+host+"/", nil)
			if resp != nil {
				return nil // сервер не WebSocket, но он ответил
			}
			return err
		},
		"ice credentials": func(ctx context.Context) error {
			req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "https://"+host+"/ice", nil)
			resp, err := voice.httpClientForVoice().Do(req)
			if err == nil {
				resp.Body.Close()
			}
			return err
		},
	}
}

func mediaServer(t *testing.T) (port string, accepted *atomic.Int64) {
	accepted = new(atomic.Int64)
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	srv.Config.ConnState = func(_ net.Conn, s http.ConnState) {
		if s == http.StateNew {
			accepted.Add(1)
		}
	}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	_, port, _ = net.SplitHostPort(srv.Listener.Addr().String())
	return port, accepted
}

// Первый адрес имени не отвечает (AAAA без маршрута) — соединение идёт ко второму.
func TestMediaDialTriesEveryAddress(t *testing.T) {
	port, _ := mediaServer(t)
	resolver := fixedResolver{netip.MustParseAddr("127.0.0.2"), netip.MustParseAddr("127.0.0.1")}
	for name, dial := range mediaDials(nil, resolver, port) {
		if err := dial(t.Context()); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// Правило проверяется ещё раз у сокета, прямо перед connect, как у целей прогона.
func TestMediaDialChecksThePolicyAtTheSocket(t *testing.T) {
	port, accepted := mediaServer(t)
	for name := range mediaDials(nil, nil, port) {
		var checks atomic.Int64
		policy := func(netip.Addr) error {
			if checks.Add(1) > 1 {
				return errors.New("forbidden")
			}
			return nil
		}
		if err := mediaDials(policy, fixedResolver{netip.MustParseAddr("127.0.0.1")}, port)[name](t.Context()); err == nil || accepted.Load() != 0 {
			t.Errorf("%s: error %v, %d connections", name, err, accepted.Swap(0))
		}
	}
}
