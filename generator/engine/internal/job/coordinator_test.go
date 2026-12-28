package job

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

// Координатор не отвечает несколько секунд: кадры ждут и уходят по порядку, каждый со своим seq и один раз.
func TestCoordTransportKeepsTheOrderOfFrames(t *testing.T) {
	const down = 6
	s := newCoordStub(t, func(string, msg) []msg { return nil })
	failures := 0
	s.failHTTP = func(string) (bool, bool) { failures++; return failures <= down, false }
	tr := newCoordTransport(New(Config{ResultURL: s.srv.URL + "/runs/1/result", RunToken: "t", MaxSeconds: 10}), 0)
	for i := range down + 1 {
		tr.Frame(frameOf(&Snapshot{ElapsedS: i}, &Snapshot{ElapsedS: i + 1}))
		if err := tr.Flush(context.Background()); (err != nil) != (i < down) {
			t.Fatalf("frame %d: %v", i+1, err)
		}
	}
	if len(tr.out) != 0 || tr.again {
		t.Fatalf("%d frames are not delivered, again %v", len(tr.out), tr.again)
	}
	frames := s.of("bucket")
	for i, m := range frames {
		if int(m["seq"].(float64)) != i+1 {
			t.Fatalf("frame %d has seq %v", i+1, m["seq"])
		}
	}
	if len(frames) != down+1 {
		t.Fatalf("%d frames of %d", len(frames), down+1)
	}
}

// submit_result после drain завершает часть без повторного drained и без ожидания второго submit_result.
func TestCoordinatedSubmitResultFinishesWithoutDrained(t *testing.T) {
	var mu sync.Mutex
	buckets := 0
	drainSent := false
	var drainedSeen bool
	var submitted []byte
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/runs/1/result":
			body, _ := io.ReadAll(r.Body)
			mu.Lock()
			submitted = body
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		case "/runs/1/bucket":
			var msg map[string]any
			_ = json.NewDecoder(r.Body).Decode(&msg)
			if msg["type"] == "sync" {
				_ = json.NewEncoder(w).Encode([]map[string]any{{"type": "sync_ack", "server_ms": 0}})
				return
			}
			if msg["type"] == "poll" {
				_ = json.NewEncoder(w).Encode([]map[string]any{{"type": "start", "t0_ms": 0}})
				return
			}
			if msg["type"] == "drained" {
				mu.Lock()
				drainedSeen = true
				mu.Unlock()
				_ = json.NewEncoder(w).Encode([]map[string]any{{"type": "submit_result", "deadline_ms": 5000}})
				return
			}
			if msg["schema"] == "capacitylab.bucket/1" {
				mu.Lock()
				buckets++
				first := buckets == 1
				if first && !drainSent {
					drainSent = true
				}
				mu.Unlock()
				if first {
					_ = json.NewEncoder(w).Encode([]map[string]any{
						{"type": "drain", "reason": "test", "deadline_ms": 5000},
						{"type": "submit_result", "deadline_ms": 5000},
					})
					return
				}
				_ = json.NewEncoder(w).Encode([]map[string]any{})
				return
			}
			_ = json.NewEncoder(w).Encode([]map[string]any{})
		default:
			http.NotFound(w, r)
		}
	})
	srv := httptest.NewServer(handler)
	defer srv.Close()
	c := New(Config{ResultURL: srv.URL + "/runs/1/result", RunToken: "t", MaxSeconds: 5})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	load := func(ctx context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
		if ctl.Stop != nil {
			ctl.Publish(Snapshot{ElapsedS: 1})
			select {
			case <-ctl.Stop:
			case <-ctx.Done():
				return []byte(`{}`), Aborted, "cancelled"
			}
			ctl.Publish(Snapshot{ElapsedS: 2})
			return []byte(`{"schema":"capacitylab.summary/2"}`), Completed, ""
		}
		return []byte(`{}`), Completed, ""
	}
	code := c.runCoordinated(ctx, []byte(`{}`), 0, load, func(string) {})
	if code != ExitOK {
		t.Fatalf("exit code %d", code)
	}
	mu.Lock()
	defer mu.Unlock()
	if drainedSeen {
		t.Fatal("drained was sent after submit_result")
	}
	if len(submitted) == 0 {
		t.Fatal("summary was not submitted")
	}
}
