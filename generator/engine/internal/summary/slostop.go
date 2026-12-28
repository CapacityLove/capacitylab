package summary

import (
	"fmt"
	"slices"
	"sort"
	"time"
)

// window — накопление одного условия в текущем окне. sent — отправленных запросов окна (RecordSent; без сессий
// WebSocket и потоков: они учитываются по концу), answered — ответов на них; окно ждёт, пока answered < sent.
// Сессии в requests на ожидание не влияют: конец сессии не заменит недошедший ответ обычного запроса.
type window struct {
	samples                        Samples
	requests, fail, sent, answered int64
}

// winKey — окно k ступени stage по моменту отправки.
type winKey struct {
	stage int
	k     int64
}

// sloEval считает окна от начала каждой ступени по моменту отправки запроса: окно k ступени —
// [начало + k·W, начало + (k+1)·W), последнее обрезано концом ступени. Ответ приходит позже отправки, поэтому
// окна копятся независимо, а проверяется окно, когда оно кончилось и на все его отправленные запросы пришли ответы,
// но не позже, чем с его конца пройдёт таймаут запроса, и в конце прогона. Окна проверяются по порядку: следующее
// ждёт предыдущее, чтобы остановка называла первое нарушенное. Опоздавший ответ уже проверенного окна не
// учитывается (design.md, «Окно SLO ждёт ответы своих запросов»).
type sloEval struct {
	cfg     StopConditions
	stages  []Stage
	timeout time.Duration
	open    map[winKey][]window
	checked map[winKey]bool
	stop    *SloStop
}

func newSloEval(cfg *StopConditions, stages []Stage, timeout time.Duration) *sloEval {
	if cfg == nil || len(cfg.Conditions) == 0 || cfg.WindowSeconds <= 0 || len(stages) == 0 {
		return nil
	}
	return &sloEval{cfg: *cfg, stages: stages, timeout: timeout, open: map[winKey][]window{}, checked: map[winKey]bool{}}
}

func (e *sloEval) width() time.Duration { return time.Duration(e.cfg.WindowSeconds) * time.Second }

// end — конец окна (обрезан концом ступени).
func (e *sloEval) end(key winKey) time.Duration {
	st := e.stages[key.stage]
	return min(st.Start+time.Duration(key.k+1)*e.width(), st.Start+st.Duration)
}

// close — по секунде now (от начала нагрузки): проверяет окна, чьи запросы уже не могут прийти. Порядок —
// по ступени и окну, чтобы остановка называла первое нарушенное.
func (e *sloEval) close(now time.Duration) {
	if e == nil || e.stop != nil {
		return
	}
	e.checkWhere(func(key winKey, wins []window) bool {
		end := e.end(key)
		return now >= end+e.timeout || (now >= end && answered(wins))
	})
}

// answered — на все отправленные запросы окна пришли ответы.
func answered(wins []window) bool {
	for i := range wins {
		if wins[i].answered < wins[i].sent {
			return false
		}
	}
	return true
}

// finish — конец прогона: проверяет все оставшиеся окна.
func (e *sloEval) finish() {
	if e == nil || e.stop != nil {
		return
	}
	e.checkWhere(func(winKey, []window) bool { return true })
}

// checkWhere проверяет готовые окна по порядку до первого неготового.
func (e *sloEval) checkWhere(ready func(winKey, []window) bool) {
	var keys []winKey
	for key := range e.open {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(i, j int) bool {
		return keys[i].stage < keys[j].stage || (keys[i].stage == keys[j].stage && keys[i].k < keys[j].k)
	})
	for _, key := range keys {
		wins := e.open[key]
		if !ready(key, wins) {
			return
		}
		delete(e.open, key)
		e.checked[key] = true
		if e.stop == nil {
			e.check(key, wins)
		}
	}
}

// skipStage — ступень закрыта ранним unstable: её окна больше не проверяются.
func (e *sloEval) skipStage(stage int) {
	if e == nil || stage < 0 || stage >= len(e.stages) {
		return
	}
	e.stages[stage].HoldRamp = true
	for key := range e.open {
		if key.stage == stage {
			delete(e.open, key)
		}
	}
	if e.stop != nil && e.stop.StageID == e.stages[stage].ID {
		e.stop = nil
	}
}

// windows — открытые окна момента at ступени stage; nil — окно уже проверено или учёта нет.
func (e *sloEval) windows(stage int, at time.Duration) []window {
	if e == nil || e.stop != nil || stage < 0 || stage >= len(e.stages) || e.stages[stage].HoldRamp {
		return nil
	}
	key := winKey{stage, max(int64((at-e.stages[stage].Start)/e.width()), 0)}
	if e.checked[key] {
		return nil
	}
	wins := e.open[key]
	if wins == nil {
		wins = make([]window, len(e.cfg.Conditions))
		e.open[key] = wins
	}
	return wins
}

// matches — запрос шага step сценария workflow входит в условие c.
func matches(c *StopCondition, step, workflow string) bool {
	return (len(c.Operations) == 0 || slices.Contains(c.Operations, step)) && (len(c.Workflows) == 0 || slices.Contains(c.Workflows, workflow))
}

// sent — запрос отправлен в момент at (n = 1) или так и не получил ответа из-за остановки (n = −1).
func (e *sloEval) sent(stage int, at time.Duration, step, workflow string, n int64) {
	wins := e.windows(stage, at)
	for i := range wins {
		if matches(&e.cfg.Conditions[i], step, workflow) {
			wins[i].sent += n
		}
	}
}

func (e *sloEval) record(stage int, at time.Duration, step string, r *Request) {
	wins := e.windows(stage, at)
	for i := range wins {
		if !matches(&e.cfg.Conditions[i], step, r.Workflow) {
			continue
		}
		w := &wins[i]
		w.requests++
		if r.Sent {
			w.answered++
		}
		if r.Failed {
			w.fail++
		}
		w.samples.add(r)
	}
}

func (e *sloEval) check(key winKey, wins []window) {
	var breached []string
	for i, c := range e.cfg.Conditions {
		w := &wins[i]
		if w.requests == 0 {
			continue
		}
		broken := ""
		for _, b := range c.Bounds {
			if broken = w.samples[b.Metric].breach(b); broken != "" {
				break
			}
		}
		if ratio := float64(w.fail) / float64(w.requests); broken == "" && c.ErrorRatio > 0 && ratio > c.ErrorRatio {
			broken = fmt.Sprintf("errors %.2f%% > %.2f%%", 100*ratio, 100*c.ErrorRatio)
		}
		if broken != "" {
			breached = append(breached, c.Label+": "+broken)
		}
	}
	if len(breached) > 0 {
		id := e.stages[key.stage].ID
		e.stop = &SloStop{StageID: id, Breached: breached[:min(len(breached), maxBreached)]}
	}
}

// stageAt — ступень, в которую попадает момент at; после последней — последняя.
func stageAt(stages []Stage, at time.Duration) int {
	for i, s := range stages {
		if at < s.Start+s.Duration {
			return i
		}
	}
	return len(stages) - 1
}
