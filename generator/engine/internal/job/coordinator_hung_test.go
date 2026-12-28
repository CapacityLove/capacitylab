package job

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

// Один зависший запрос не должен выглядеть потерей части: координатор ждёт её 10 с (HEARTBEAT_TIMEOUT_MS).
func TestCoordinatedHungExchangeIsNotALostPart(t *testing.T) {
	var mu sync.Mutex
	var last time.Time
	var silence time.Duration
	hung, syncs := false, 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/runs/1/bucket" {
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		if body["seq"] == 2.0 && !hung {
			hung = true
			mu.Unlock()
			<-r.Context().Done()
			return
		}
		defer mu.Unlock()
		if !last.IsZero() {
			silence = max(silence, time.Since(last))
		}
		last = time.Now()
		answer := `[]`
		switch body["type"] {
		case "sync":
			answer = `[{"type":"sync_ack","server_ms":1}]`
			if syncs++; syncs == 2 {
				answer = `[{"type":"sync_ack","server_ms":1},{"type":"start","t0_ms":0}]`
			}
		case "drained":
			answer = `[{"type":"submit_result"}]`
		}
		_, _ = w.Write([]byte(answer))
	}))
	defer srv.Close()
	c := New(Config{ResultURL: srv.URL + "/runs/1/result", RunToken: "t", MaxSeconds: 60})
	c.runCoordinated(context.Background(), []byte(`{}`), 0, func(_ context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
		for i := 1; i < 7; i++ {
			ctl.Publish(progressAt(i, ""))
			time.Sleep(time.Second)
		}
		return []byte(`{}`), Completed, ""
	}, func(s string) { t.Log(s) })
	mu.Lock()
	defer mu.Unlock()
	if !hung || silence > 6*time.Second {
		t.Fatalf("зависал %v, координатор не слышал часть %v", hung, silence)
	}
}
