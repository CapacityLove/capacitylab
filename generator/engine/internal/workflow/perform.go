package workflow

import (
	"time"

	"capacitylab.dev/engine/internal/jsonv"
	"capacitylab.dev/engine/internal/plan"
)

// Запрос шага исполняет один код (perform); simple.go и structured.go только решают, какой шаг следующий.

// stepWalk — чем обходы отличаются для шага.
type stepWalk struct {
	name string // имя шага в учёте и пределах
	seed string // засев пауз и джиттера: у каждого захода в шаг свой
	sc   *scope
	// eval — значение параметра запроса.
	eval func(*expr) (any, error)
	// timeout — срок попытки (0 — свой срок операции); ошибка — времени не осталось.
	timeout func() (time.Duration, error)
	// wait — пауза клиента и ожидание перед повтором.
	wait func(time.Duration) error
	// gate — место и бюджет запроса итерации на каждую попытку: паузы и ожидания повтора его не занимают (nil — нет).
	gate gate
	// admit судит собранный запрос до отправки (nil — без проверки).
	admit func(*target) error
	// holds — критерии узла поверх критериев запроса (nil — их нет).
	holds func(*respView) (bool, error)
	// readsBody — тело ответа нужно и вне шага.
	readsBody bool
	// outputBytes — сколько байт выходов уже накоплено к шагу.
	outputBytes int
}

type gate interface {
	enter(attempt int) error
	leave()
}

type stepResult struct {
	resp            *respView
	failed, refused bool
	outputs         *jsonv.Object // nil — выходов нет
	outputBytes     int           // накоплено вместе с выходами шага
}

// perform исполняет шаг: пауза, запрос и его ограниченные повторы, проверка, выходы, учёт, пауза. Ошибка — запрос не
// ушёл (не собрался, нет времени): он не учитывается; ошибка бюджета приходит и после отправки.
func (r *run) perform(sr *stepRequest, w *stepWalk) (stepResult, error) {
	var before, after time.Duration
	var retry *plan.ClientRetry
	if c := sr.step.Client; c != nil {
		retry = c.Retry
		if p := c.Pause; p != nil {
			before = r.clientPauseMs(w.seed, true, p.BeforeMinMs, p.BeforeMaxMs)
			after = r.clientPauseMs(w.seed, false, p.AfterMinMs, p.AfterMaxMs)
		}
	}
	if before > 0 {
		if err := w.wait(before); err != nil {
			return stepResult{}, err
		}
		// Плановое начало итерации двигает пауза перед её первым запросом: параллельный шаг мог уйти раньше.
		if !r.sent && r.it.ShiftIntended != nil {
			r.it.ShiftIntended(before)
		}
	}
	res, err := r.attempts(sr, w, retry)
	if after == 0 || isBudget(err) {
		return res, err
	}
	// Пауза после шага — и когда запрос не собрался или не ушёл.
	if waited := w.wait(after); isBudget(waited) {
		return stepResult{}, waited
	} else if waited != nil && !res.refused {
		res.failed = true
	}
	return res, err
}

func (r *run) attempts(sr *stepRequest, w *stepWalk, retry *plan.ClientRetry) (stepResult, error) {
	var t *target // собирается раз: повторы шлют тот же запрос
	for attempt := 1; ; attempt++ {
		res, err := r.try(sr, w, &t, attempt)
		if err != nil {
			return stepResult{}, err
		}
		if !res.failed || retry == nil || attempt >= retry.MaxAttempts || !retryMatches(retry, res.resp.resp) {
			return res, nil
		}
		if err := w.wait(retryDelay(retry, attempt, res.resp.resp, r, w.seed)); isBudget(err) {
			return stepResult{}, err
		} else if err != nil {
			return res, nil
		}
	}
}

// try — одна попытка: запрос, проверка, голос и учёт.
func (r *run) try(sr *stepRequest, w *stepWalk, t **target, attempt int) (stepResult, error) {
	if w.gate != nil {
		if err := w.gate.enter(attempt); err != nil {
			return stepResult{}, err
		}
		defer w.gate.leave()
	}
	if *t == nil {
		built, err := sr.buildTarget(w.eval)
		if err != nil {
			return stepResult{}, err
		}
		if w.admit != nil {
			if err := w.admit(built); err != nil {
				return stepResult{}, err
			}
		}
		*t = built
	}
	timeout, err := w.timeout()
	if err != nil {
		return stepResult{}, err
	}
	r.sent = true
	s, err := r.send(sr, *t, w.name, attempt, timeout, sr.readsBody || sr.voice != nil || w.readsBody)
	if err != nil {
		return stepResult{}, err
	}
	res := stepResult{resp: s.resp, refused: refusalOf(sr.op, s.resp), outputBytes: w.outputBytes}
	reason := ""
	var budget error
	if !res.refused {
		if err := r.judge(sr, w, &res); err != nil {
			res.failed = true
			if isBudget(err) {
				budget = err
			}
		} else if sr.voice != nil {
			voice := r.runVoice(r.ctx, sr, s.resp, w.sc, s.headers, s.cookies)
			s.resp.resp.Voice = &voice
			res.failed, reason = voice.Fail != "", voice.Fail
		}
	}
	if res.failed && reason == "" {
		reason = failureReason(sr.op, s.resp.resp)
	}
	r.record(Record{Operation: sr.op.op.ID, Step: w.name, Response: s.resp.resp, OutputLimit: s.resp.tooLarge,
		Refused: res.refused, Failed: res.failed, Reason: reason})
	return res, budget
}

var errFailed = plainErr("failed")

// judge проверяет ответ и собирает выходы шага; ошибка — шаг провален (или исчерпан бюджет итерации).
func (r *run) judge(sr *stepRequest, w *stepWalk, res *stepResult) error {
	rv := res.resp
	if bad, err := stepFailed(sr, rv); err != nil || bad {
		return errFailed
	}
	if w.holds != nil {
		if ok, err := w.holds(rv); err != nil {
			return err
		} else if !ok {
			return errFailed
		}
	}
	if len(sr.outputs) == 0 {
		return nil
	}
	var sc scope
	if sr.outputExprs != nil {
		sc = *w.sc
		sc.resp = rv
	}
	res.outputs = jsonv.NewObject()
	for i, name := range sr.outputs {
		var v any
		var err error
		if sr.outputExprs != nil {
			v, err = sc.eval(sr.outputExprs[i])
		} else {
			v, err = rv.selectorValue(sr.outputSels[i])
		}
		if err != nil {
			return err
		}
		if jsonv.IsUndefined(v) {
			return plainErr("output_unavailable")
		}
		n, _ := jsonv.ByteLen(v)
		if n > stepOutputMaxBytes {
			rv.tooLarge = &OutputLimit{Step: sr.step.StepID, Output: name, Bytes: n, Limit: stepOutputMaxBytes}
		}
		if n > stepOutputMaxBytes || res.outputBytes+n > stepOutputsMaxBytes {
			if sr.step.Stream != "" && rv.resp.Stream != nil {
				rv.resp.Stream.LimitExceeded = true
			}
			return plainErr("value_rejected")
		}
		res.outputBytes += n
		res.outputs.Set(name, v)
	}
	// В раскладку — после всех: выход шага не видит соседних выходов этого же захода, а голос шага видит.
	for i, name := range res.outputs.Keys {
		w.sc.out[w.sc.l.outputs[[2]string{sr.step.StepID, name}]] = res.outputs.Vals[i]
	}
	return nil
}
