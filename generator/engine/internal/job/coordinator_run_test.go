package job

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type msg = map[string]any

// coordStub — заглушка RunCoordinator: ответы на сообщения части (POST /bucket) задаёт reply, сообщения и сводка
// запоминаются. Команда {"type": "lose"} теряет ответ: сообщение обработано, а часть получает 502.
type coordStub struct {
	srv   *httptest.Server
	reply func(kind string, m msg) []msg
	// first — команды после второго sync; nil — сразу start.
	first []msg
	// resultStatus — ответ на PUT /result; 0 — 204.
	resultStatus int
	maxSeconds   int           // 0 — 60
	skew         time.Duration // на сколько часы координатора впереди
	silence      time.Duration // Client.silence
	mute         bool          // после старта координатор не отвечает ничем
	// dropOn — на этом по счёту сообщении такого вида обмен рвётся один раз: до обработки или вместо ответа.
	dropOn   string
	dropAt   int
	beforeIt bool
	// failHTTP — на это сообщение ответ теряется (502); до обработки — processed=false.
	failHTTP    func(kind string) (fail, processed bool)
	unprocessed []msg // команды потерянного ответа: их отдаёт poll.again

	mu     sync.Mutex
	syncs  int
	turn   sync.Mutex
	seen   []msg
	kinds  []string
	result msg
	header http.Header
}

func newCoordStub(t *testing.T, reply func(kind string, m msg) []msg) *coordStub {
	t.Helper()
	s := &coordStub{reply: reply}
	s.srv = httptest.NewServer(s)
	t.Cleanup(s.srv.Close)
	return s
}

func (s *coordStub) handle(m msg) []msg {
	s.turn.Lock() // как serial() координатора: сообщения по одному
	defer s.turn.Unlock()
	kind, _ := m["type"].(string)
	if kind == "" {
		kind = "bucket"
	}
	if kind == s.dropOn {
		if s.dropAt--; s.dropAt == 0 {
			if !s.beforeIt {
				s.unprocessed = s.answer(kind, m)
			}
			return []msg{{"type": "lose"}}
		}
	}
	if m["again"] == true {
		missed := s.unprocessed
		s.unprocessed = nil
		return append(missed, s.answer(kind, m)...)
	}
	return s.answer(kind, m)
}

func (s *coordStub) answer(kind string, m msg) []msg {
	if kind == "sync" {
		ack := []msg{{"type": "sync_ack", "server_ms": time.Now().Add(s.skew).UnixMilli()}}
		if s.syncs++; s.syncs != 2 {
			return ack
		}
		if s.first == nil {
			return append(ack, msg{"type": "start", "t0_ms": 0})
		}
		return append(ack, s.first...)
	}
	if kind != "poll" {
		s.mu.Lock()
		s.seen, s.kinds = append(s.seen, m), append(s.kinds, kind)
		s.mu.Unlock()
	}
	return s.reply(kind, m)
}

func (s *coordStub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/runs/1/bucket":
		var m msg
		_ = json.NewDecoder(r.Body).Decode(&m)
		if s.failHTTP != nil {
			kind, _ := m["type"].(string)
			if fail, processed := s.failHTTP(kind); fail {
				if processed {
					s.handle(m)
				}
				w.WriteHeader(http.StatusBadGateway)
				return
			}
		}
		commands := s.handle(m)
		if s.mute && m["type"] != "sync" {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if slices.ContainsFunc(commands, func(c msg) bool { return c["type"] == "lose" }) {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		if commands == nil {
			commands = []msg{}
		}
		_ = json.NewEncoder(w).Encode(commands)
	case "/runs/1/result":
		body, _ := io.ReadAll(r.Body)
		s.mu.Lock()
		_ = json.Unmarshal(body, &s.result)
		s.header = r.Header.Clone()
		s.mu.Unlock()
		w.WriteHeader(max(s.resultStatus, http.StatusNoContent))
	default:
		http.NotFound(w, r)
	}
}

// run ведёт часть 0 до конца; прогон не дольше limit.
func (s *coordStub) run(t *testing.T, limit time.Duration, load Load) int {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), limit)
	defer cancel()
	c := New(Config{ResultURL: s.srv.URL + "/runs/1/result", RunToken: "t", MaxSeconds: cmp.Or(s.maxSeconds, 60)})
	c.silence = s.silence
	return c.runCoordinated(ctx, []byte(`{}`), 0, load, func(line string) { t.Log(line) })
}

// После stop зависший teardown лидера обрывается по budget_ms: submit_result читается, сводка уходит с итогом teardown.
func TestCoordinatedTeardownStopsAtItsBudget(t *testing.T) {
	t.Parallel()
	s := newCoordStub(t, func(kind string, _ msg) []msg {
		if kind == "drained" {
			return []msg{{"type": "run_teardown", "budget_ms": 300}, {"type": "submit_result", "deadline_ms": 5000}}
		}
		return nil
	})
	begin := time.Now()
	code := s.run(t, 5*time.Second, func(ctx context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
		if ctl.TeardownOnly {
			<-ctx.Done() // цель teardown не отвечает
			return []byte(`{"teardown":{"ok":false}}`), Completed, ""
		}
		return []byte(`{"requests":7}`), Completed, ""
	})
	if code != ExitOK || time.Since(begin) > 3*time.Second {
		t.Fatalf("exit code %d after %v", code, time.Since(begin))
	}
	if s.result["requests"] != 7.0 || s.result["teardown"] == nil {
		t.Fatalf("summary: %v", s.result)
	}
}

// Срок teardown — budget_ms команды; без него или с 0 своего срока нет (остаётся минута в runner.runOnce).
func TestCoordinatedTeardownDeadline(t *testing.T) {
	t.Parallel()
	for name, c := range map[string]struct {
		command msg
		budget  time.Duration
	}{
		"stop":    {msg{"type": "run_teardown", "budget_ms": 3000}, 3 * time.Second},
		"zero":    {msg{"type": "run_teardown", "budget_ms": 0}, 0},
		"missing": {msg{"type": "run_teardown"}, 0},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newCoordStub(t, func(kind string, _ msg) []msg {
				switch kind {
				case "drained":
					return []msg{c.command}
				case "teardown_done":
					return []msg{{"type": "submit_result"}}
				}
				return nil
			})
			var left time.Duration
			code := s.run(t, time.Hour, func(ctx context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
				if ctl.TeardownOnly {
					at, _ := ctx.Deadline()
					left = time.Until(at)
				}
				return []byte(`{}`), Completed, ""
			})
			if c.budget == 0 {
				c.budget = time.Hour // срок только самого прогона (run)
			}
			if code != ExitOK || left > c.budget || left < c.budget-2*time.Second {
				t.Fatalf("exit code %d, teardown had %v, want %v", code, left, c.budget)
			}
		})
	}
}

// По HTTP команда run_teardown приходит в ответе на drained (или на кадр после срока drain): она выполняется, а не
// теряется, и сводка уходит с блоком teardown.
func TestCoordinatedTeardownInAnHTTPAnswer(t *testing.T) {
	t.Parallel()
	for _, on := range []string{"bucket", "drained"} {
		t.Run(on, func(t *testing.T) {
			t.Parallel()
			sent := false
			s := newCoordStub(t, func(kind string, _ msg) []msg {
				if kind == on && !sent {
					sent = true
					return []msg{{"type": "run_teardown", "budget_ms": 3000}}
				}
				if kind == "teardown_done" {
					return []msg{{"type": "submit_result"}}
				}
				return nil
			})
			code := s.run(t, 5*time.Second, func(_ context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
				if ctl.TeardownOnly {
					return []byte(`{"teardown":{"ok":true}}`), Completed, ""
				}
				ctl.Publish(Snapshot{ElapsedS: 1})
				return []byte(`{"requests":7}`), Completed, ""
			})
			if code != ExitOK || s.result["teardown"] == nil || s.result["requests"] != 7.0 {
				t.Fatalf("exit code %d, messages %v, summary %v", code, s.kinds, s.result)
			}
		})
	}
}

// То же на кадре посреди нагрузки: срок drain у координатора вышел раньше, чем часть ответила drained.
func TestCoordinatedTeardownInATickAnswer(t *testing.T) {
	t.Parallel()
	s := newCoordStub(t, func(kind string, m msg) []msg {
		switch {
		case kind == "bucket" && m["seq"] == 1.0:
			return []msg{{"type": "drain", "deadline_ms": 5000}, {"type": "run_teardown", "budget_ms": 3000}}
		case kind == "drained":
			return []msg{{"type": "submit_result"}}
		}
		return nil
	})
	code := s.run(t, 10*time.Second, func(_ context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
		if ctl.TeardownOnly {
			return []byte(`{"teardown":{"ok":true}}`), Completed, ""
		}
		ctl.Publish(Snapshot{ElapsedS: 1})
		<-ctl.Stop
		time.Sleep(300 * time.Millisecond)
		return []byte(`{"requests":7}`), Completed, ""
	})
	if code != ExitOK || s.result["teardown"] == nil {
		t.Fatalf("exit code %d, messages %v, summary %v", code, s.kinds, s.result)
	}
}

func (s *coordStub) of(kind string) []msg {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []msg
	for i, k := range s.kinds {
		if k == kind {
			out = append(out, s.seen[i])
		}
	}
	return out
}

func submitOnDrained(kind string, _ msg) []msg {
	if kind == "drained" {
		return []msg{{"type": "submit_result"}}
	}
	return nil
}

func progressAt(second int, rest string) Snapshot {
	var s Snapshot
	if err := json.Unmarshal(fmt.Appendf(nil, `{"schema":"capacitylab.progress/2","elapsed_s":%d%s}`, second, rest), &s); err != nil {
		panic(err)
	}
	return s
}

// План кончился сам: последний кадр, drained, submit_result, сводка и её код. Лидер до старта выполнил setup, его
// итог — в сводке, выходы — у нагрузки.
func TestCoordinatedRunToTheEndOfThePlan(t *testing.T) {
	t.Parallel()
	outputs := msg{"login": msg{"token": "abc"}}
	s := newCoordStub(t, func(kind string, m msg) []msg {
		switch kind {
		case "setup_done":
			return []msg{{"type": "start", "t0_ms": time.Now().Add(300 * time.Millisecond).UnixMilli(), "setup_outputs": m["outputs"]}}
		case "drained":
			return []msg{{"type": "submit_result"}}
		}
		return nil
	})
	s.first = []msg{{"type": "run_setup"}}
	var setupAt time.Time
	code := s.run(t, 10*time.Second, func(_ context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
		if ctl.SetupOnly {
			setupAt = time.Now()
			ctl.OnSetup(map[string]map[string]any{"login": {"token": "abc"}}, []byte(`{"setup":{"ok":true}}`), true)
			return nil, Completed, ""
		}
		if !ctl.Coordinated || !ctl.SkipSetup || !ctl.SkipTeardown || ctl.SetupOutputs["login"]["token"] != "abc" {
			t.Errorf("control: %+v", ctl)
		}
		if wait := time.Since(setupAt); wait < 250*time.Millisecond {
			t.Errorf("the load began %v after setup, before t0", wait)
		}
		ctl.Publish(progressAt(1, `,"sent":5`))
		return []byte(`{"requests":5}`), SelfStop, "slo_stop"
	})
	if code != ExitOK || !slices.Equal(s.kinds, []string{"setup_done", "bucket", "drained"}) {
		t.Fatalf("exit code %d, messages %v", code, s.kinds)
	}
	if done := s.of("setup_done")[0]; done["ok"] != true || !reflect.DeepEqual(done["outputs"], outputs) {
		t.Fatalf("setup_done: %v", done)
	}
	if !reflect.DeepEqual(s.result, msg{"requests": 5.0, "setup": msg{"ok": true}}) {
		t.Fatalf("summary: %v", s.result)
	}
	if s.header.Get("X-Capacitylab-Exit-Code") != "99" || s.header.Get("X-Capacitylab-Error") != "slo_stop" {
		t.Fatalf("headers: %v", s.header)
	}
}

// Остальные части дорабатывают итерации дольше, чем ждут молчащий координатор: часть остаётся на связи (и после
// потерянного ответа) и выполняет teardown, а не сдаёт сводку без него.
func TestCoordinatedPartWaitsForTheOthers(t *testing.T) {
	t.Parallel()
	for name, lose := range map[string]bool{"answered": false, "the answer is lost": true} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			var others time.Time
			asked := false
			s := newCoordStub(t, func(kind string, _ msg) []msg {
				switch {
				case kind == "drained" && others.IsZero():
					others = time.Now().Add(1500 * time.Millisecond)
					if lose {
						return []msg{{"type": "lose"}}
					}
				case kind == "teardown_done":
					return []msg{{"type": "submit_result"}}
				case kind == "poll" && !others.IsZero() && time.Now().After(others) && !asked:
					asked = true
					return []msg{{"type": "run_teardown", "budget_ms": 3000}}
				}
				return nil
			})
			s.silence = 300 * time.Millisecond
			code := s.run(t, 20*time.Second, func(_ context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
				if ctl.TeardownOnly {
					return []byte(`{"teardown":{"ok":true}}`), Completed, ""
				}
				return []byte(`{"requests":7}`), Completed, ""
			})
			if code != ExitOK || s.result["teardown"] == nil {
				t.Fatalf("exit code %d, summary %v, messages %v", code, s.result, s.kinds)
			}
		})
	}
}

// Ответ на drained потерян (выкладка координатора): часть повторяет его, а не ждёт до MAX_SECONDS.
func TestCoordinatedDrainedSurvivesALostAnswer(t *testing.T) {
	t.Parallel()
	var drains atomic.Int32
	s := newCoordStub(t, func(kind string, _ msg) []msg {
		if kind != "drained" {
			return nil
		}
		if drains.Add(1) == 1 {
			return []msg{{"type": "lose"}}
		}
		return []msg{{"type": "submit_result"}}
	})
	begin := time.Now()
	code := s.run(t, 20*time.Second, func(context.Context, []byte, Control) ([]byte, Outcome, string) {
		return []byte(`{"requests":7}`), Completed, ""
	})
	if code != ExitOK || drains.Load() != 2 || time.Since(begin) > 5*time.Second {
		t.Fatalf("exit code %d after %v, drained %d times", code, time.Since(begin), drains.Load())
	}
}

// Нагрузка заняла весь срок MAX_SECONDS: teardown всё равно выполняется.
func TestCoordinatedTeardownAfterMaxSeconds(t *testing.T) {
	t.Parallel()
	s := newCoordStub(t, func(kind string, _ msg) []msg {
		switch kind {
		case "drained":
			return []msg{{"type": "run_teardown", "budget_ms": 3000}}
		case "teardown_done":
			return []msg{{"type": "submit_result"}}
		}
		return nil
	})
	s.maxSeconds = 1
	code := s.run(t, 20*time.Second, func(ctx context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
		if ctl.TeardownOnly {
			return []byte(`{"teardown":{"ok":true}}`), Completed, ""
		}
		<-ctx.Done()
		return []byte(`{"requests":7}`), Aborted, "max_seconds reached"
	})
	if code != ExitOK || s.result["teardown"] == nil {
		t.Fatalf("exit code %d, summary %v", code, s.result)
	}
}

// Координатор замолчал: часть сдаёт сводку сама, а не ждёт до MAX_SECONDS.
func TestCoordinatedPartGivesUpOnASilentCoordinator(t *testing.T) {
	t.Parallel()
	s := newCoordStub(t, func(string, msg) []msg { return nil })
	s.silence, s.mute = 300*time.Millisecond, true
	begin := time.Now()
	code := s.run(t, 20*time.Second, func(context.Context, []byte, Control) ([]byte, Outcome, string) {
		return []byte(`{"requests":7}`), Completed, ""
	})
	if code != ExitOK || s.result["requests"] != 7.0 || time.Since(begin) > 10*time.Second {
		t.Fatalf("exit code %d after %v, summary %v", code, time.Since(begin), s.result)
	}
}

// drain закрывает Stop; после конца нагрузки уходят хвостовой кадр, drained и сводка.
func TestCoordinatedDrain(t *testing.T) {
	t.Parallel()
	s := newCoordStub(t, func(kind string, m msg) []msg {
		if kind == "bucket" && m["seq"] == 1.0 {
			return []msg{{"type": "drain", "reason": "stop", "deadline_ms": 5000}}
		}
		return submitOnDrained(kind, m)
	})
	code := s.run(t, 10*time.Second, func(ctx context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
		ctl.Publish(progressAt(1, `,"sent":5`))
		<-ctl.Stop
		ctl.Publish(progressAt(2, `,"sent":8`))
		return []byte(`{"requests":8}`), Stopped, "stopped"
	})
	if code != ExitOK || !slices.Equal(s.kinds, []string{"bucket", "bucket", "drained"}) || s.result["requests"] != 8.0 {
		t.Fatalf("exit code %d, messages %v, summary %v", code, s.kinds, s.result)
	}
}

// Нагрузка не встала к сроку drain: часть отвечает drained и сдаёт пустую сводку stopped. submit_result после drain —
// то же, но без drained.
func TestCoordinatedDrainOfAStuckLoad(t *testing.T) {
	t.Parallel()
	for name, c := range map[string]struct {
		commands []msg
		kinds    []string
	}{
		"deadline": {[]msg{{"type": "drain", "deadline_ms": 100}}, []string{"bucket", "drained"}},
		"submit":   {[]msg{{"type": "drain", "deadline_ms": 5000}, {"type": "submit_result"}}, []string{"bucket"}},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newCoordStub(t, func(kind string, m msg) []msg {
				if kind == "bucket" {
					return c.commands
				}
				return submitOnDrained(kind, m)
			})
			stuck := make(chan struct{})
			defer close(stuck)
			code := s.run(t, 15*time.Second, func(_ context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
				ctl.Publish(progressAt(1, ""))
				<-stuck
				return nil, Aborted, ""
			})
			if code != ExitOK || !slices.Equal(s.kinds, c.kinds) || s.result == nil || len(s.result) != 0 {
				t.Fatalf("exit code %d, messages %v, summary %v", code, s.kinds, s.result)
			}
			if s.header.Get("X-Capacitylab-Exit-Code") != "0" || s.header.Get("X-Capacitylab-Error") != "stopped" {
				t.Fatalf("headers: %v", s.header)
			}
		})
	}
}

// Срок MAX_SECONDS: нагрузке закрывают Stop и контекст, её сводка уходит; не вернулась за 3 s — пустая с исходом aborted.
func TestCoordinatedMaxSeconds(t *testing.T) {
	t.Parallel()
	for name, stuck := range map[string]bool{"stops": false, "stuck": true} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newCoordStub(t, submitOnDrained)
			s.maxSeconds = 1
			release := make(chan struct{})
			defer close(release)
			code := s.run(t, 15*time.Second, func(ctx context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
				<-ctx.Done()
				<-ctl.Stop
				if stuck {
					<-release
				}
				return []byte(`{"requests":1}`), Completed, ""
			})
			want, exit, reason := msg{"requests": 1.0}, "0", ""
			if stuck {
				want, exit, reason = msg{}, "1", "maxseconds reached"
			}
			if code != ExitOK || !slices.Equal(s.kinds, []string{"drained"}) || !reflect.DeepEqual(s.result, want) {
				t.Fatalf("exit code %d, messages %v, summary %v", code, s.kinds, s.result)
			}
			if got := s.header.Get("X-Capacitylab-Error"); s.header.Get("X-Capacitylab-Exit-Code") != exit || strings.ReplaceAll(got, "_", "") != reason {
				t.Fatalf("headers: %v", s.header)
			}
		})
	}
}

// Решение о ступени принято сразу после запроса этой части, а ответ с ним потерян: повтор приносит команду раньше её
// срока (COMMAND_LEAD_MS координатора — 2 с, #729).
func TestCoordinatedStageArrivesInTimeAfterALostAnswer(t *testing.T) {
	t.Parallel()
	const lead = 2 * time.Second
	var at time.Time
	s := newCoordStub(t, func(kind string, m msg) []msg {
		switch {
		case kind == "bucket" && m["seq"] == 1.0:
			at = time.Now().Add(lead).Truncate(time.Millisecond)
		case kind == "bucket" && m["seq"] == 2.0:
			return []msg{{"type": "stage", "stage_id": "s2", "index": 1, "effective_at_ms": at.UnixMilli()}}
		}
		return submitOnDrained(kind, m)
	})
	s.dropOn, s.dropAt = "bucket", 2
	var early time.Duration
	code := s.run(t, 10*time.Second, func(_ context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
		ctl.Publish(progressAt(1, ""))
		time.Sleep(time.Second) // снимок раз в секунду
		ctl.Publish(progressAt(2, ""))
		early = time.Until((<-ctl.CoordCommands).EffectiveAt)
		return []byte(`{}`), Completed, ""
	})
	if code != ExitOK || early < 600*time.Millisecond {
		t.Fatalf("exit code %d, the command came %v before its time, messages %v", code, early, s.kinds)
	}
}

// refused: до старта нагрузки нет, и часть сразу уходит с кодом 0; посреди прогона нагрузка обрывается. Сводки нет ни там, ни там.
func TestCoordinatedRefused(t *testing.T) {
	t.Parallel()
	t.Run("before start", func(t *testing.T) {
		s := newCoordStub(t, submitOnDrained)
		s.first = []msg{{"type": "refused", "reason": "barrier_timeout"}}
		code := s.run(t, 500*time.Millisecond, func(context.Context, []byte, Control) ([]byte, Outcome, string) {
			t.Error("a refused part must not load the target")
			return nil, Completed, ""
		})
		if code != ExitOK || s.result != nil {
			t.Fatalf("exit code %d, summary %v", code, s.result)
		}
	})
	s := newCoordStub(t, func(kind string, _ msg) []msg {
		if kind == "bucket" {
			return []msg{{"type": "refused"}}
		}
		return nil
	})
	cancelled := make(chan struct{})
	code := s.run(t, 10*time.Second, func(ctx context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
		ctl.Publish(progressAt(1, ""))
		<-ctx.Done()
		close(cancelled)
		return nil, Aborted, ""
	})
	<-cancelled
	if code != ExitOK || s.result != nil {
		t.Fatalf("exit code %d, summary %v", code, s.result)
	}
}

// Провал setup уходит координатору как ok: false.
func TestCoordinatedSetupFailure(t *testing.T) {
	t.Parallel()
	s := newCoordStub(t, func(kind string, _ msg) []msg {
		return nil
	})
	s.first = []msg{{"type": "run_setup"}}
	code := s.run(t, 5*time.Second, func(_ context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
		ctl.OnSetup(nil, []byte(`{"setup":{"ok":false}}`), true)
		return nil, Aborted, "setup failed: failed at login"
	})
	if done := s.of("setup_done"); code != ExitFailed || len(done) != 1 || done[0]["ok"] != false || s.result != nil {
		t.Fatalf("exit code %d, setup_done %v, summary %v", code, done, s.result)
	}
}

// Команды ступеней доходят до нагрузки во времени этой машины: и пришедшие до start, и посреди прогона.
func TestCoordinatedStagesInLocalTime(t *testing.T) {
	t.Parallel()
	const skew = 40 * time.Second // часы координатора впереди
	at := time.Now().Add(time.Second).Truncate(time.Millisecond)
	stage := func(kind, id string) msg {
		return msg{"type": kind, "stage_id": id, "index": 2, "total_rate_milli": 1500, "cancel_streams": true,
			"end": "pass", "effective_at_ms": at.Add(skew).UnixMilli()}
	}
	s := newCoordStub(t, func(kind string, m msg) []msg {
		if kind == "bucket" {
			return []msg{stage("cut_stage", "s1")}
		}
		return submitOnDrained(kind, m)
	})
	s.skew = skew
	s.first = []msg{stage("stage", "s1"), {"type": "start", "t0_ms": 0}}
	var got []CoordCommand
	code := s.run(t, 10*time.Second, func(_ context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
		ctl.Publish(progressAt(1, ""))
		got = append(got, <-ctl.CoordCommands, <-ctl.CoordCommands)
		return []byte(`{}`), Completed, ""
	})
	if code != ExitOK || len(got) != 2 || got[0].Type != "stage" || got[1].Type != "cut_stage" {
		t.Fatalf("exit code %d, commands %+v", code, got)
	}
	for _, c := range got {
		if d := c.EffectiveAt.Sub(at).Abs(); d > 200*time.Millisecond {
			t.Errorf("%s takes effect %v off", c.Type, d)
		}
		if c.StageID != "s1" || c.Index != 2 || c.TotalRateMilli != 1500 || !c.CancelStreams || c.End != "pass" {
			t.Errorf("command: %+v", c)
		}
	}
}

// Кадр — разница двух снимков; счётчик, пошедший назад, даёт 0, а не отрицательное число.
func TestCoordinatedFrames(t *testing.T) {
	t.Parallel()
	s := newCoordStub(t, submitOnDrained)
	s.run(t, 10*time.Second, func(_ context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
		first := progressAt(3, `,"sent":10,"failed":2,"in_flight":4,
			"operations":[{"operation":"a","sent":10,"failed":2,"reasons":{"5xx":2}},{"operation":"b","sent":4}],
			"transactions":[{"workflow":"w","iterations":6}]`)
		first.Second = &Second{StageID: "s1", Health: &Health{CPUPct: 50}, Evidence: json.RawMessage(`{"k":2}`)}
		ctl.Publish(first)
		time.Sleep(1200 * time.Millisecond)
		ctl.Publish(progressAt(4, `,"sent":15,"failed":3,"media_failed":{"ice":1},
			"operations":[{"operation":"a","sent":15,"failed":3,"reasons":{"5xx":2,"timeout":1}},{"operation":"b","sent":1}],
			"transactions":[{"workflow":"w","iterations":9}]`))
		time.Sleep(1200 * time.Millisecond)
		// Счётчик медиа накопительный: в кадр идёт разница.
		ctl.Publish(progressAt(5, `,"sent":15,"failed":3,"media_failed":{"ice":3}`))
		return []byte(`{}`), Completed, ""
	})
	frames := s.of("bucket")
	if len(frames) != 3 {
		t.Fatalf("frames: %v", frames)
	}
	var want []msg
	for _, text := range []string{
		`{"schema":"capacitylab.bucket/1","part":0,"seq":1,"watermark":2,"health":{"cpu_pct":50,"rss_mb":0,"sched_p99_ms":0},"buckets":[
			{"k":2,"stage_id":"s1","sent":10,"failed":2,"in_flight_avg":4,
			"ops":[{"i":0,"operation":"a","sent":10,"failed":2,"reasons":{"5xx":2}},{"i":1,"operation":"b","sent":4,"failed":0}],"evidence":{"k":2}}]}`,
		`{"schema":"capacitylab.bucket/1","part":0,"seq":2,"watermark":3,"health":{"cpu_pct":0,"rss_mb":0,"sched_p99_ms":0},"buckets":[
			{"k":3,"stage_id":"default","sent":5,"failed":1,"media_failed":{"ice":1},
			"ops":[{"i":0,"operation":"a","sent":5,"failed":1,"reasons":{"timeout":1}},{"i":1,"operation":"b","sent":0,"failed":0}]}]}`,
		`{"schema":"capacitylab.bucket/1","part":0,"seq":3,"watermark":4,"health":{"cpu_pct":0,"rss_mb":0,"sched_p99_ms":0},"buckets":[
			{"k":4,"stage_id":"default","sent":0,"failed":0,"media_failed":{"ice":2}}]}`,
	} {
		var m msg
		if err := json.Unmarshal([]byte(text), &m); err != nil {
			t.Fatal(err)
		}
		want = append(want, m)
	}
	for i := range want {
		// Гистограмм в снимке нет: RawMessage(nil) без omitempty в кадр не попадает.
		if !reflect.DeepEqual(frames[i], want[i]) {
			t.Errorf("frame %d:\n got %v\nwant %v", i, frames[i], want[i])
		}
	}
}

// Сводку не приняли — код выхода 1.
func TestCoordinatedResultRefused(t *testing.T) {
	t.Parallel()
	s := newCoordStub(t, submitOnDrained)
	s.resultStatus = http.StatusUnprocessableEntity
	code := s.run(t, 5*time.Second, func(context.Context, []byte, Control) ([]byte, Outcome, string) {
		return []byte(`{}`), Completed, ""
	})
	if code != ExitFailed {
		t.Fatalf("exit code %d", code)
	}
}

// Обмен рвётся на каждом шаге — до того, как координатор прочитал сообщение, или вместе с его ответом: прогон доходит
// до конца, setup и teardown выполнены по разу, ни один счётчик не потерян.
func TestCoordinatedExchangeFailsAtEveryStep(t *testing.T) {
	t.Parallel()
	for _, step := range []struct {
		kind string
		at   int
	}{{"sync", 1}, {"sync", 2}, {"setup_done", 1}, {"bucket", 1}, {"bucket", 2}, {"drained", 1}, {"teardown_done", 1}} {
		for _, before := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s %d, before %v", step.kind, step.at, before), func(t *testing.T) {
				t.Parallel()
				s := newCoordStub(t, func(kind string, m msg) []msg {
					switch kind {
					case "setup_done":
						return []msg{{"type": "start", "t0_ms": 0, "setup_outputs": m["outputs"]}}
					case "drained":
						return []msg{{"type": "run_teardown", "budget_ms": 3000}}
					case "teardown_done":
						return []msg{{"type": "submit_result"}}
					}
					return nil
				})
				s.first = []msg{{"type": "run_setup"}}
				s.dropOn, s.dropAt, s.beforeIt = step.kind, step.at, before
				var setups, loads, teardowns atomic.Int32
				code := s.run(t, 20*time.Second, func(_ context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
					switch {
					case ctl.SetupOnly:
						setups.Add(1)
						ctl.OnSetup(map[string]map[string]any{"login": {"token": "abc"}}, []byte(`{"setup":{"ok":true}}`), true)
						return nil, Completed, ""
					case ctl.TeardownOnly:
						teardowns.Add(1)
						return []byte(`{"teardown":{"ok":true}}`), Completed, ""
					}
					loads.Add(1)
					if ctl.SetupOutputs["login"]["token"] != "abc" {
						t.Errorf("setup outputs: %v", ctl.SetupOutputs)
					}
					for i, sent := range []int{5, 12, 20} {
						ctl.Publish(progressAt(i+1, fmt.Sprintf(`,"sent":%d`, sent)))
						time.Sleep(1050 * time.Millisecond)
					}
					return []byte(`{"requests":20}`), Completed, ""
				})
				if code != ExitOK || setups.Load() != 1 || loads.Load() != 1 || teardowns.Load() != 1 {
					t.Fatalf("exit code %d, setup %d, load %d, teardown %d times, messages %v", code, setups.Load(), loads.Load(), teardowns.Load(), s.kinds)
				}
				if s.result["requests"] != 20.0 || s.result["setup"] == nil || s.result["teardown"] == nil {
					t.Fatalf("summary: %v", s.result)
				}
				seen, sent := map[any]bool{}, 0.0
				for _, frame := range s.of("bucket") {
					if seen[frame["seq"]] {
						continue // повтор: координатор считает seq один раз
					}
					seen[frame["seq"]] = true
					for _, bucket := range frame["buckets"].([]any) {
						sent += bucket.(msg)["sent"].(float64)
					}
				}
				if sent != 20 {
					t.Fatalf("the frames carry %v requests of 20: %v", sent, s.of("bucket"))
				}
			})
		}
	}
}

// Ответ на первый sync потерян: смещение часов считается от повтора, а не от первой отправки, и нагрузка не начинается
// раньше общего t0.
func TestCoordinatedClockAfterALostSyncAnswer(t *testing.T) {
	t.Parallel()
	s := newCoordStub(t, submitOnDrained)
	t0 := time.Now().Add(4 * time.Second)
	s.first = []msg{{"type": "start", "t0_ms": t0.UnixMilli()}}
	lost := false
	s.failHTTP = func(kind string) (bool, bool) {
		if kind != "sync" || lost {
			return false, false
		}
		lost = true
		time.Sleep(2 * time.Second)
		return true, true
	}
	var early time.Duration
	code := s.run(t, 15*time.Second, func(context.Context, []byte, Control) ([]byte, Outcome, string) {
		early = time.Until(t0)
		return []byte(`{}`), Completed, ""
	})
	if code != ExitOK || early > 300*time.Millisecond {
		t.Fatalf("exit code %d, the load began %v before t0", code, early)
	}
}

// О провале setup координатор узнаёт, даже если первые запросы не прошли.
func TestCoordinatedSetupFailureIsReported(t *testing.T) {
	t.Parallel()
	s := newCoordStub(t, func(string, msg) []msg { return nil })
	s.first = []msg{{"type": "run_setup"}}
	failures := 0
	s.failHTTP = func(kind string) (bool, bool) {
		failures++
		return kind == "setup_done" && failures <= 3, false
	}
	code := s.run(t, 10*time.Second, func(_ context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
		ctl.OnSetup(nil, []byte(`{"setup":{"ok":false}}`), false)
		return nil, Completed, ""
	})
	if done := s.of("setup_done"); code != ExitFailed || len(done) == 0 || done[0]["ok"] != false {
		t.Fatalf("exit code %d, messages %v", code, s.kinds)
	}
}

// Старт потерян, а прогон уже остановлен: лидер выполняет teardown, часть сдаёт пустую сводку и уходит без нагрузки.
func TestCoordinatedStoppedBeforeTheStartArrived(t *testing.T) {
	t.Parallel()
	s := newCoordStub(t, func(kind string, _ msg) []msg {
		if kind == "teardown_done" {
			return []msg{{"type": "submit_result"}}
		}
		return nil
	})
	s.first = []msg{{"type": "run_teardown", "budget_ms": 3000}}
	code := s.run(t, 5*time.Second, func(_ context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
		if !ctl.TeardownOnly {
			t.Error("the load began without a start")
		}
		return []byte(`{"teardown":{"ok":true}}`), Completed, ""
	})
	if code != ExitOK || s.result["teardown"] == nil {
		t.Fatalf("exit code %d, messages %v, summary %v", code, s.kinds, s.result)
	}
}

// Ведущая спрашивает замеры остальных сразу, а не со следующим кадром: от них зависит граница ступени. Повтор секунды
// после обрыва до раннера не доходит, а решение уходит, не дожидаясь снимка.
func TestLeaderFetchesEvidenceAndSendsOrders(t *testing.T) {
	t.Parallel()
	polls := 0
	s := newCoordStub(t, func(kind string, m msg) []msg {
		if kind == "poll" {
			if polls++; polls <= 2 {
				return []msg{{"type": "evidence", "k": 0, "parts": []any{m, m}}}
			}
		}
		return submitOnDrained(kind, m)
	})
	s.first = []msg{{"type": "start", "t0_ms": 0, "leads": true}}
	var waited time.Duration
	s.run(t, 10*time.Second, func(_ context.Context, _ []byte, ctl Control) ([]byte, Outcome, string) {
		if !ctl.Leads {
			t.Error("the part does not know it leads")
		}
		snap := progressAt(1, "")
		snap.Second = &Second{Evidence: json.RawMessage(`{"k":0}`)}
		at := time.Now()
		ctl.Publish(snap)
		cmd := <-ctl.CoordCommands
		waited = time.Since(at)
		if cmd.Type != "evidence" || cmd.K != 0 || len(cmd.Evidence) != 2 {
			t.Errorf("command: %+v", cmd)
		}
		ctl.Order(StageOrder{Cut: "s1", End: "pass", Next: &StageStart{Index: 1, RateMilli: 5}})
		time.Sleep(1200 * time.Millisecond)
		if n := len(ctl.CoordCommands); n != 0 {
			t.Errorf("%d repeated commands", n)
		}
		return []byte(`{}`), Completed, ""
	})
	if waited > 500*time.Millisecond {
		t.Errorf("evidence came in %v", waited)
	}
	frames := s.of("bucket")
	want := msg{"cut": "s1", "end": "pass", "next": msg{"index": 1.0, "rate_milli": 5.0}}
	if len(frames) != 2 || frames[0]["judged"] != -1.0 || !reflect.DeepEqual(frames[1]["order"], want) {
		t.Errorf("frames: %v", frames)
	}
}
