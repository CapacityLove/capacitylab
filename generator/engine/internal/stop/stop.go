// Package stop — условие target_stop (design.md, строка про cert_errors и no_response_streaks): движок
// перестаёт нагружать цель, которая не отвечает или предъявляет чужой сертификат.
//
// По адресу цели: не меньше NoResponseStreak завершившихся подряд запросов без ответа (нет соединения или
// таймаут), от отправки первого из них до конца последнего прошло не меньше NoResponseSpan, ответов между
// ними не было. Или CertErrors ошибок сертификата за прогон. Считаются только завершившиеся запросы:
// медленная цель, чьи ответы ещё в пути, сюда не попадает. Время приходит снаружи, детектор часов не читает.
package stop

import (
	"sync"
	"time"
)

const (
	NoResponseStreak = 10
	NoResponseSpan   = 10 * time.Second
	CertErrors       = 20
)

// Reason — причина остановки, как поле target_stop.reason в summary/2.
type Reason string

const (
	None       Reason = ""
	NoResponse Reason = "no_response"
	Cert       Reason = "certificate"
)

// Result — чем закончился запрос с точки зрения детектора.
type Result int

const (
	// Answered — пришёл любой HTTP-ответ (код не важен): адрес жив.
	Answered Result = iota
	// NoAnswer — нет соединения или таймаут.
	NoAnswer
	// CertError — ошибка TLS-сертификата или запрещённый частный адрес.
	CertError
)

// address — состояние адреса: серия без ответа и отправка последнего ответившего запроса.
type address struct {
	count        int
	firstSent    time.Time
	lastAnswered time.Time
}

// Detector безопасен для одновременных вызовов. Сработав, он помнит причину.
type Detector struct {
	mu     sync.Mutex
	addrs  map[string]*address
	certs  int
	reason Reason
	from   time.Time // запросы, отправленные раньше, не считаются (Reset)
}

func New() *Detector { return &Detector{addrs: map[string]*address{}} }

// Observe учитывает завершившийся запрос к адресу addr (IP:порт), отправленный в sent и завершённый в
// ended, и возвращает причину остановки (None — продолжать).
func (d *Detector) Observe(addr string, r Result, sent, ended time.Time) Reason {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.reason != None {
		return d.reason
	}
	if sent.Before(d.from) {
		return None
	}
	a := d.addrs[addr]
	if a == nil && (r == Answered || r == NoAnswer) {
		a = &address{}
		d.addrs[addr] = a
	}
	switch r {
	case Answered:
		// Серия обрывается; запоминаем, когда ушёл ответивший запрос.
		a.count = 0
		if sent.After(a.lastAnswered) {
			a.lastAnswered = sent
		}
	case NoAnswer:
		// Таймаут запроса, отправленного раньше уже ответившего, устарел: после него адрес отвечал.
		if sent.Before(a.lastAnswered) {
			break
		}
		// Запросы завершаются не по порядку отправки: «первый» — самый ранний по отправке.
		if a.count == 0 || sent.Before(a.firstSent) {
			a.firstSent = sent
		}
		a.count++
		if a.count >= NoResponseStreak && ended.Sub(a.firstSent) >= NoResponseSpan {
			d.reason = NoResponse
		}
	case CertError:
		d.certs++
		if d.certs >= CertErrors {
			d.reason = Cert
		}
	}
	return d.reason
}

// Reset начинает счёт заново с запросов, отправленных не раньше from (ступень поиска ёмкости): серии и сработавшая
// причина без ответа забываются; счёт ошибок сертификата и сработавшая по ним причина — нет.
func (d *Detector) Reset(from time.Time) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.reason == Cert {
		return // ошибки сертификата обрывают прогон: причина остаётся
	}
	d.addrs, d.reason, d.from = map[string]*address{}, None, from
}

// Reason — сработавшая причина или None.
func (d *Detector) Reason() Reason {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.reason
}
