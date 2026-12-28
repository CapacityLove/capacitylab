package workflow

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"slices"
	"strings"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
	"capacitylab.dev/engine/internal/media"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/session"
)

// Пределы простой программы (business-run.js).
const (
	inputValueMaxBytes  = 65536
	stepOutputMaxBytes  = 4096
	stepOutputsMaxBytes = 65536
	runOnceMinStep      = time.Second
	runOnceMargin       = 500 * time.Millisecond
	runOnceStepTimeout  = 15 * time.Second
	runOnceDeadline     = 45 * time.Second
)

// simpleProgram — шаги по порядку до первого провала или отказа.
type simpleProgram struct {
	id    string
	l     *layout
	in    *slots
	out   *slots
	defs  *inputDefs
	steps []*stepRequest
}

func (e *Engine) compileStep(where string, s *plan.Step, c *compiler, structured bool) (*stepRequest, error) {
	tpl := e.ops[s.OperationID]
	if tpl == nil {
		return nil, fmt.Errorf("%s: unknown operation %q", where, s.OperationID)
	}
	sr := &stepRequest{step: s, op: tpl}
	ws, err := session.ParseSpec(s.Websocket)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", where, err)
	}
	if ws != nil {
		ws.Step = s.StepID
	}
	sr.websocket = ws
	c.where = where
	if ws != nil {
		for _, ref := range ws.References() {
			ex, err := c.value(ref)
			if err != nil {
				return nil, err
			}
			sr.wsRefs, sr.wsExprs = append(sr.wsRefs, ref), append(sr.wsExprs, ex)
		}
	}
	if s.Stream != "" {
		ss, err := session.ParseStreamSpec(s.Stream, s.StreamConfig)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", where, err)
		}
		ss.Step = s.StepID
		if ss.Reconnect != nil {
			if !strings.EqualFold(tpl.op.Method, "GET") {
				return nil, fmt.Errorf("%s: reconnect is only allowed on GET SSE steps", where)
			}
			if ss.Reconnect.OnEOF && s.StreamHoldMs == 0 {
				return nil, fmt.Errorf("%s: reconnect.on cannot include eof without hold", where)
			}
		}
		if len(ss.Commands) > 0 {
			if s.StreamHoldMs > 0 {
				return nil, fmt.Errorf("%s: commands cannot be combined with top-level hold", where)
			}
			if !strings.EqualFold(tpl.op.Method, "GET") && !strings.EqualFold(tpl.op.Method, "POST") {
				return nil, fmt.Errorf("%s: commands is only allowed on GET or POST streaming steps", where)
			}
		}
		sr.streamSpec = ss
		for _, ref := range ss.References() {
			ex, err := c.value(ref)
			if err != nil {
				return nil, err
			}
			sr.streamRefs, sr.streamExprs = append(sr.streamRefs, ref), append(sr.streamExprs, ex)
		}
	}
	if s.Voice.Set && s.Voice.V != nil {
		vs, err := media.ParseVoiceSpec(s.Voice)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", where, err)
		}
		sr.voice = vs
		sr.voiceClips = map[string][][]byte{}
		for _, turn := range vs.Turns {
			if turn.Kind != "say" || turn.Clip == "" {
				continue
			}
			if turn.Clip == media.PublishSpeech || turn.Clip == media.PublishTone {
				sr.voiceClips[turn.Clip] = media.BuiltinClipFrames(turn.Clip)
				continue
			}
			file, ok := e.plan.Files[turn.Clip]
			if !ok {
				return nil, fmt.Errorf("%s: voice clip %q is not in plan.files", where, turn.Clip)
			}
			frames, err := media.LoadClipFrames(file.ContentType, file.Content)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", where, err)
			}
			sr.voiceClips[turn.Clip] = frames
		}
	}
	if s.Client != nil {
		if p := s.Client.Pause; p != nil {
			for _, side := range []struct {
				name string
				min  int64
				max  int64
			}{{"before", p.BeforeMinMs, p.BeforeMaxMs}, {"after", p.AfterMinMs, p.AfterMaxMs}} {
				if side.min < 0 || side.max < 0 || side.min > side.max || side.max > 600000 {
					return nil, fmt.Errorf("%s: plan: client.pause.%s must have 0 <= min <= max <= 600000 ms", where, side.name)
				}
			}
		}
		if rt := s.Client.Retry; rt != nil {
			if ws != nil || s.Stream != "" {
				return nil, fmt.Errorf("%s: engine_feature: client behavior is not supported on stream/WebSocket steps", where)
			}
			if err := validateRetryPolicy(rt); err != nil {
				return nil, fmt.Errorf("%s: %w", where, err)
			}
		}
	}
	for i := range s.Parameters {
		p := &s.Parameters[i]
		ex, err := c.value(p.Value.Value())
		if err != nil {
			return nil, err
		}
		sr.params = append(sr.params, p)
		sr.paramExprs = append(sr.paramExprs, ex)
	}
	for _, rep := range s.Replacements {
		ex, err := c.value(rep.Value.Value())
		if err != nil {
			return nil, err
		}
		sr.replacements = append(sr.replacements, ex)
	}
	for _, cr := range s.SuccessCriteria {
		sel := compileRespSel(cr.Left)
		if err := selectionRegexError(where, sel.sel); err != nil {
			return nil, err
		}
		sr.criteria = append(sr.criteria, sel)
		sr.readsBody = sr.readsBody || sel.readsBody()
	}
	if o := s.Outputs.Object(); o != nil {
		for i, name := range o.Keys {
			sr.outputs = append(sr.outputs, name)
			if structured {
				ex, err := c.value(o.Vals[i])
				if err != nil {
					return nil, err
				}
				sr.outputExprs = append(sr.outputExprs, ex)
				continue
			}
			sel := compileRespSel(o.Vals[i])
			if err := selectionRegexError(where+" output "+name, sel.sel); err != nil {
				return nil, err
			}
			if sel.sel != nil && sel.sel.kind != selXPath && !isResponseExpression(sel.sel.ctxText) {
				return nil, fmt.Errorf("%s: output %s reads %q, not the response", where, name, sel.sel.ctxText)
			}
			sr.outputSels = append(sr.outputSels, sel)
			sr.readsBody = sr.readsBody || sel.readsBody()
		}
	}
	return sr, nil
}

func (e *Engine) compileSimple(where string, pr *plan.Program, setupOutputs map[string]map[string]bool) (*simpleProgram, error) {
	sp := &simpleProgram{id: pr.ID, l: newLayout()}
	if err := checkSchemaPatterns(where, pr.InputSchema.V); err != nil {
		return nil, err
	}
	defs, check := parseInputs(where, pr.Inputs.Object(), pr.InputSchema.Object(), sp.l, setupOutputs, false)
	sp.defs = defs
	for _, s := range pr.Steps {
		if o := s.Outputs.Object(); o != nil {
			for _, name := range o.Keys {
				sp.l.addOutput(s.StepID, name)
			}
		}
	}
	c := &compiler{l: sp.l}
	for i := range pr.Steps {
		sr, err := e.compileStep(fmt.Sprintf("%s step %s", where, pr.Steps[i].StepID), &pr.Steps[i], c, false)
		if err != nil {
			return nil, err
		}
		sp.steps = append(sp.steps, sr)
	}
	if err := check(); err != nil {
		return nil, err
	}
	sp.in, sp.out = newSlots(sp.l.inSize), newSlots(sp.l.outSize)
	return sp, nil
}

// run — обход списка: шаги по порядку до первого провала или отказа.
func (sp *simpleProgram) run(r *run) (Outcome, error) {
	in, out := sp.in.get(), sp.out.get()
	defer sp.in.put(in)
	defer sp.out.put(out)
	sc := &scope{r: r, defs: sp.defs, l: sp.l, in: *in, out: *out, maxBytes: inputValueMaxBytes}
	outcome := Outcome{Outcome: "completed", Outputs: jsonv.NewObject()}
	deadline := r.runOnceDeadline()
	room := r.it.Room
	var sr *stepRequest
	walk := &stepWalk{sc: sc, eval: sc.eval,
		timeout: func() (time.Duration, error) { return stepTimeout(sr, deadline, r.now) },
		wait:    func(d time.Duration) error { return r.waitPause(d, deadline) }}
	for _, sr = range sp.steps {
		if room != nil && len(sr.step.Seats) > 0 && !slices.Contains(sr.step.Seats, room.Seat()) {
			continue // шаг других мест комнаты
		}
		walk.name, walk.seed = sr.step.StepID, sr.step.StepID
		res, err := r.perform(sr, walk)
		walk.outputBytes = res.outputBytes
		if res.refused {
			outcome.Outcome, outcome.BreakingStep = "refused", sr.step.StepID
			break
		}
		if err != nil || res.failed {
			outcome.Outcome, outcome.BreakingStep = "failed", sr.step.StepID
			break
		}
		if res.outputs != nil {
			outcome.Outputs.Set(sr.step.StepID, res.outputs)
		}
		if room != nil && len(sr.step.Seats) == 1 {
			// Шаг одного места: его выходы видны всем местам как $room.steps.
			published := res.outputs
			if published == nil {
				published = jsonv.NewObject()
			}
			room.Publish(sr.step.StepID, published)
		}
	}
	return outcome, nil
}

// runOnceDeadline — срок setup и teardown; у итерации нагрузки его нет.
func (r *run) runOnceDeadline() time.Time {
	switch {
	case !r.it.runOnce():
		return time.Time{}
	case !r.it.Deadline.IsZero():
		return r.it.Deadline
	}
	return r.now().Add(runOnceDeadline)
}

// stepTimeout — срок попытки: свой у шага, а у setup и teardown ещё и остаток их общего срока.
func stepTimeout(sr *stepRequest, deadline time.Time, now func() time.Time) (time.Duration, error) {
	var timeout time.Duration
	if ms := sr.step.TimeoutMilliseconds; ms != nil {
		timeout = time.Duration(*ms) * time.Millisecond
	}
	if deadline.IsZero() {
		return timeout, nil
	}
	left := deadline.Sub(now())
	if left < runOnceMinStep {
		return 0, plainErr("no_time_left")
	}
	if timeout == 0 {
		timeout = runOnceStepTimeout
	}
	return min(timeout, left-runOnceMargin), nil
}

// stepFailed — businessStepFailed: статус, проверки ответа и критерии шага.
func stepFailed(sr *stepRequest, rv *respView) (bool, error) {
	if !sr.op.expected[rv.resp.Status] {
		return true, nil
	}
	// Ожидаемый статус без события с выводом — поток так и не начался; лента может пройти hold с одними
	// комментариями, а двухканальный шаг или явный expect — без output-событий.
	if st := rv.resp.Stream; st != nil {
		if streamFailure(st) != "" || st.ExpectFailed {
			return true, nil
		}
		hasExpectOrCmds := sr.streamSpec != nil && (len(sr.streamSpec.Expects) > 0 || len(sr.streamSpec.Commands) > 0)
		if !hasExpectOrCmds && st.End != session.Held && st.Events == 0 {
			return true, nil
		}
	} else if session.Failure(rv.resp.End()) != "" {
		return true, nil
	}
	if operationResponseFailed(sr.op, rv) {
		return true, nil
	}
	for i, cr := range sr.step.SuccessCriteria {
		left, err := rv.selectorValue(sr.criteria[i])
		if err != nil {
			return false, err
		}
		ok, err := compareValues(left, cr.Op, cr.Right.Value())
		if err != nil {
			return false, err
		}
		if !ok {
			return true, nil
		}
	}
	return false, nil
}

// operationResponseFailed — проверки ответа операции; статус уже сверил stepFailed.
func operationResponseFailed(tpl *opTemplate, rv *respView) bool {
	if len(tpl.op.ResponseChecks) == 0 {
		return false
	}
	if rv.null {
		return true
	}
	for i := range tpl.op.ResponseChecks {
		if checkFailed(&tpl.op.ResponseChecks[i], rv) {
			return true
		}
	}
	return false
}

// refusalOf — ответ — объявленный бизнес-отказ.
func refusalOf(tpl *opTemplate, rv *respView) bool {
	if tpl.op.BusinessRefusals == nil {
		return false
	}
	for _, ref := range *tpl.op.BusinessRefusals {
		hit := false
		for _, s := range ref.Statuses {
			hit = hit || s == rv.resp.Status
		}
		if !hit {
			continue
		}
		if ref.Match == nil {
			return true
		}
		if rv.null {
			continue
		}
		if !checkFailed(ref.Match, rv) {
			return true
		}
	}
	return false
}

func checkFailed(c *plan.Check, rv *respView) bool {
	switch c.Kind {
	case "text_contains":
		s, _ := c.Expected.V.(string)
		return !strings.Contains(rv.body, s)
	case "body_bytes_equals":
		n, _ := c.Expected.V.(float64)
		return float64(len(rv.body)) != n
	case "body_sha256_equals":
		sum := sha256.Sum256([]byte(rv.body))
		return "sha256:"+hex.EncodeToString(sum[:]) != c.Expected.V
	case "json_pointer_equals":
		if !rv.parsed {
			rv.parsed = true
			doc, err := jsonv.Parse([]byte(rv.body))
			rv.doc, rv.invalid = doc, err != nil
		}
		if rv.invalid {
			return true
		}
		v, ok := jsonv.ResolvePointer(rv.doc, c.Pointer)
		return !ok || !jsonv.Equal(v, c.Expected.Value())
	}
	return true
}

// Barriers — сколько мест комнаты размера size доходит до каждого барьера: места шага, пересечённые с местами сообщения.
func (p *Program) Barriers(size int) map[string]int {
	out := map[string]int{}
	if p.simple == nil {
		return out
	}
	seen := map[string]map[int]bool{}
	for _, sr := range p.simple.steps {
		if sr.websocket == nil {
			continue
		}
		for _, m := range sr.websocket.Messages {
			if m.Barrier == "" {
				continue
			}
			for seat := range size {
				if (len(sr.step.Seats) > 0 && !slices.Contains(sr.step.Seats, seat)) ||
					(len(m.Seats) > 0 && !slices.Contains(m.Seats, seat)) {
					continue
				}
				if seen[m.Barrier] == nil {
					seen[m.Barrier] = map[int]bool{}
				}
				seen[m.Barrier][seat] = true
			}
		}
	}
	for name, seats := range seen {
		out[name] = len(seats)
	}
	return out
}
