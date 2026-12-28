package stop

import (
	"sort"
	"testing"
	"time"
)

const addr = "203.0.113.7:443"

var t0 = time.Unix(1_700_000_000, 0)

// run отправляет запросы с частотой rate (в секунду) в течение span; result решает исход и задержку каждого.
// Возвращает момент остановки от начала (если была) и её причину.
func run(rate float64, span time.Duration, result func(sent time.Time) (Result, time.Duration)) (time.Duration, Reason) {
	d := New()
	step := time.Duration(float64(time.Second) / rate)
	for at := time.Duration(0); at < span; at += step {
		sent := t0.Add(at)
		r, lat := result(sent)
		if reason := d.Observe(addr, r, sent, sent.Add(lat)); reason != None {
			return at + lat, reason
		}
	}
	return 0, None
}

func refused(time.Time) (Result, time.Duration) { return NoAnswer, time.Millisecond }

func TestDeadAddressStopsAtHighRate(t *testing.T) {
	at, reason := run(300, 30*time.Second, refused)
	if reason != NoResponse || at < NoResponseSpan || at > NoResponseSpan+10*time.Millisecond {
		t.Fatalf("stop at %v reason %q", at, reason)
	}
}

func TestDeadAddressStopsAtLowRate(t *testing.T) {
	at, reason := run(0.5, 60*time.Second, refused)
	// Десятый запрос уходит на 18-й секунде: 10 штук и ≥ 10 s.
	if reason != NoResponse || at < 18*time.Second || at > 19*time.Second {
		t.Fatalf("stop at %v reason %q", at, reason)
	}
}

func TestShortBlipDoesNotStop(t *testing.T) {
	blip := func(sent time.Time) (Result, time.Duration) {
		if at := sent.Sub(t0); at >= 5*time.Second && at < 5*time.Second+30*time.Millisecond {
			return NoAnswer, time.Millisecond
		}
		return Answered, 20 * time.Millisecond
	}
	if _, reason := run(300, 30*time.Second, blip); reason != None {
		t.Fatalf("blip stopped run: %q", reason)
	}
}

func TestSlowTargetDoesNotStop(t *testing.T) {
	slow := func(time.Time) (Result, time.Duration) { return Answered, 20 * time.Second }
	if _, reason := run(300, 60*time.Second, slow); reason != None {
		t.Fatalf("slow target stopped: %q", reason)
	}
}

func TestTimeoutsCountAndOutOfOrderCompletion(t *testing.T) {
	d := New()
	// Таймауты по 30 s завершаются позже следующих отправок; первый по отправке задаёт начало серии.
	for i := 0; i < NoResponseStreak-1; i++ {
		sent := t0.Add(time.Duration(i) * 100 * time.Millisecond)
		if d.Observe(addr, NoAnswer, sent, sent.Add(30*time.Second)) != None {
			t.Fatalf("stopped after %d", i+1)
		}
	}
	if d.Observe(addr, NoAnswer, t0.Add(time.Second), t0.Add(31*time.Second)) != NoResponse {
		t.Fatal("ten timeouts over 31 s must stop")
	}
}

func TestStreakIsPerAddress(t *testing.T) {
	d := New()
	dead, live := "198.51.100.1:443", "198.51.100.2:443"
	for i := 0; i < 40; i++ {
		sent := t0.Add(time.Duration(i) * time.Second)
		a, r := dead, NoAnswer
		if i%2 == 1 {
			a, r = live, Answered
		}
		if d.Observe(a, r, sent, sent.Add(time.Millisecond)) == NoResponse {
			if i < 18 {
				t.Fatalf("stopped too early at %d", i)
			}
			return
		}
	}
	t.Fatal("dead address among live ones must stop")
}

type event struct {
	r           Result
	sent, ended time.Time
}

// byEnded подаёт события в порядке завершения, как их видит движок.
func byEnded(events []event) Reason {
	sort.SliceStable(events, func(i, j int) bool { return events[i].ended.Before(events[j].ended) })
	d := New()
	for _, e := range events {
		if reason := d.Observe(addr, e.r, e.sent, e.ended); reason != None {
			return reason
		}
	}
	return None
}

func TestSlowAnswersMixedWithLateTimeouts(t *testing.T) {
	// 300 it/s: ответы за 20 s, каждый 50-й запрос — таймаут за 30 s. Завершения перемешаны по отправке.
	var events []event
	for i := 0; i < 300*60; i++ {
		sent := t0.Add(time.Duration(i) * time.Second / 300)
		e := event{Answered, sent, sent.Add(20 * time.Second)}
		if i%50 == 0 {
			e = event{NoAnswer, sent, sent.Add(30 * time.Second)}
		}
		events = append(events, e)
	}
	if reason := byEnded(events); reason != None {
		t.Fatalf("slow target with rare timeouts stopped: %q", reason)
	}
}

func TestStaleTimeoutsAfterRecoveryDoNotStop(t *testing.T) {
	// 0..12 s адрес молчит (таймауты по 30 s, завершаются на 30..42 s); с 12 s отвечает за 10 ms.
	var events []event
	for i := 0; i < 300*60; i++ {
		at := time.Duration(i) * time.Second / 300
		sent := t0.Add(at)
		if at < 12*time.Second {
			events = append(events, event{NoAnswer, sent, sent.Add(30 * time.Second)})
		} else {
			events = append(events, event{Answered, sent, sent.Add(10 * time.Millisecond)})
		}
	}
	if reason := byEnded(events); reason != None {
		t.Fatalf("stale timeouts after recovery stopped: %q", reason)
	}
}

func TestDeadByTimeoutsInEndedOrder(t *testing.T) {
	var events []event
	for i := 0; i < 300*60; i++ {
		sent := t0.Add(time.Duration(i) * time.Second / 300)
		events = append(events, event{NoAnswer, sent, sent.Add(30 * time.Second)})
	}
	if reason := byEnded(events); reason != NoResponse {
		t.Fatalf("dead target not stopped: %q", reason)
	}
}

func TestCertificateErrors(t *testing.T) {
	d := New()
	for i := 1; i <= CertErrors; i++ {
		got := d.Observe(addr, CertError, t0, t0)
		if (i < CertErrors && got != None) || (i == CertErrors && got != Cert) {
			t.Fatalf("after %d cert errors: %q", i, got)
		}
	}
}

// Reset (ступень поиска): сработавшая причина забыта, хвост прежней ступени (отправлен раньше from) не считается.
func TestResetIgnoresEarlierRequests(t *testing.T) {
	d := New()
	for i := 0; i < NoResponseStreak; i++ {
		sent := t0.Add(time.Duration(i) * 2 * time.Second)
		d.Observe(addr, NoAnswer, sent, sent.Add(time.Second))
	}
	if d.Reason() != NoResponse {
		t.Fatal("not stopped")
	}
	from := t0.Add(time.Minute)
	d.Reset(from)
	for i := 0; i < 2*NoResponseStreak; i++ {
		sent := from.Add(-time.Duration(i+1) * 2 * time.Second)
		if got := d.Observe(addr, NoAnswer, sent, from.Add(time.Minute)); got != None {
			t.Fatalf("stale request counted: %q", got)
		}
	}
	for i := 0; i < NoResponseStreak; i++ {
		sent := from.Add(time.Duration(i) * 2 * time.Second)
		d.Observe(addr, NoAnswer, sent, sent.Add(time.Second))
	}
	if d.Reason() != NoResponse {
		t.Fatal("new streak not stopped")
	}
}

// Сработавшую ошибку сертификата сброс ступени поиска не забывает: такой прогон обрывается.
func TestResetKeepsCertificateStop(t *testing.T) {
	d := New()
	for i := 0; i < CertErrors; i++ {
		d.Observe(addr, CertError, t0, t0)
	}
	d.Reset(t0.Add(time.Minute))
	if d.Reason() != Cert || d.Observe(addr, Answered, t0.Add(2*time.Minute), t0.Add(2*time.Minute)) != Cert {
		t.Fatalf("reason after reset: %q", d.Reason())
	}
}
