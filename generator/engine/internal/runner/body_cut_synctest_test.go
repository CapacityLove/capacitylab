//go:build go1.25

package runner

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"testing"
	"testing/synctest"

	"capacitylab.dev/engine/internal/simtarget"
)

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// cutTarget отвечает заголовками и началом тела, а дальше рвёт соединение или молчит до отмены запроса.
func cutTarget(status int, hang bool) roundTrip {
	return func(r *http.Request) (*http.Response, error) {
		pr, pw := io.Pipe()
		go func() {
			_, _ = pw.Write([]byte("partial"))
			if hang {
				<-r.Context().Done()
				_ = pw.CloseWithError(r.Context().Err())
				return
			}
			_ = pw.CloseWithError(errors.New("connection reset by peer"))
		}()
		return &http.Response{StatusCode: status, ProtoMajor: 1, Header: http.Header{}, Body: pr, Request: r}, nil
	}
}

// Заголовки 200 без целого тела — неуспешный запрос, но не «цель не отвечает»: прогон идёт до конца (#773).
func TestCutBodyFailsTheRequest(t *testing.T) {
	for _, c := range []struct {
		name   string
		status int
		hang   bool
		reason string
	}{
		{"reset", 200, false, "no_response"},
		{"hang", 200, true, "timeout"},
		{"error status keeps its code", 503, false, "503"},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				job := buildJob(t, planSpec{timeoutMs: 3000, phases: []phase{{id: "a", duration: 20, from: 10, to: 10}}})
				s := runJob(t, job, cutTarget(c.status, c.hang), 300, Options{}).summary
				if s.TargetStop != nil || s.Requests != 200 || s.FailedRate != 1 {
					t.Fatalf("target_stop %+v, requests %d, failed_rate %v", s.TargetStop, s.Requests, s.FailedRate)
				}
				if len(s.Failures) != 1 || s.Failures[0].Reasons[c.reason] != 200 {
					t.Fatalf("failures %+v, want 200 × %s", s.Failures, c.reason)
				}
			})
		})
	}
}

// Запрос, чьё тело читалось в момент остановки прогона, — не ошибка цели.
func TestStopInTheMiddleOfABodyIsNotAFailure(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		job := buildJob(t, planSpec{timeoutMs: 60_000, phases: []phase{{id: "a", duration: 20, from: 10, to: 10}}})
		s := runJob(t, job, cutTarget(200, true), 25, Options{}).summary
		if s.FailedRate != 0 || len(s.Failures) != 0 {
			t.Fatalf("failed_rate %v, failures %+v", s.FailedRate, s.Failures)
		}
	})
}

// teardown после поиска идёт на своём контексте: контекст нагрузки к этому времени отменён (#777).
func TestTeardownRunsAfterSearch(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var j map[string]any
		if err := json.Unmarshal(searchJob(t, 10, 20, 0.1), &j); err != nil {
			t.Fatal(err)
		}
		p := j["plan"].(map[string]any)
		p["operations"] = append(p["operations"].([]any),
			op("login", "POST", "/login", []any{200}, nil), op("logout", "POST", "/logout", []any{200}, nil))
		role := func(id string) m {
			return m{"id": id, "deploymentId": "target", "program": m{"id": id, "name": id, "steps": []any{step(id, id, nil)}}}
		}
		p["setup"], p["teardown"] = role("login"), role("logout")
		raw, err := json.Marshal(j)
		if err != nil {
			t.Fatal(err)
		}
		target := simtarget.New(1)
		target.Latency = noisy(50)
		s := runJob(t, raw, target, 3600, Options{sample: calm}).summary
		if s.Setup == nil || !s.Setup.OK || s.Teardown == nil || !s.Teardown.OK {
			t.Fatalf("setup %+v, teardown %+v", s.Setup, s.Teardown)
		}
	})
}
