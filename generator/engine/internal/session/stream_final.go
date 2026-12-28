package session

import (
	"math"
	"strconv"
	"strings"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
)

// FinalStreamLimit — предел нормализованного итога стрима (ai-agent-sse).
const FinalStreamLimit = 65536

// StreamAssert — финальное условие по нормализованному итогу стрима.
type StreamAssert struct {
	Pointer  string
	Kind     string // equals, in, present, contains
	Value    any
	Values   []any
	Present  bool
	Contains string
}

// AccumulateRule — правило извлечения строки из события по JSON Pointer.
type AccumulateRule struct {
	When    Match
	Pointer string
}

// StreamAccumulate — переопределение извлечения text/reasoning (для Dograh и своих форматов).
type StreamAccumulate struct {
	Text      []AccumulateRule
	Reasoning []AccumulateRule
}

type toolAccumulator struct {
	key        string
	id         string
	name       strings.Builder
	args       strings.Builder
	argsObject any
	hasObject  bool
}

type streamFinal struct {
	spec          *StreamSpec
	format        string
	text          strings.Builder
	reasoning     strings.Builder
	tools         map[string]*toolAccumulator
	toolOrder     []string
	inputTokens   int64
	hasInput      bool
	outputTokens  int64
	hasOutput     bool
	finish        string
	providerSeen  bool
	limitExceeded bool
	outputRev     uint64
}

func newStreamFinal(format string, spec *StreamSpec) *streamFinal {
	return &streamFinal{spec: spec, format: format, tools: map[string]*toolAccumulator{}}
}

func (f *streamFinal) tool(key, id, name string) *toolAccumulator {
	if t := f.tools[key]; t != nil {
		if id != "" {
			t.id = id
		}
		if name != "" {
			t.name.WriteString(name)
		}
		return t
	}
	t := &toolAccumulator{key: key, id: id}
	if name != "" {
		t.name.WriteString(name)
	}
	f.tools[key] = t
	f.toolOrder = append(f.toolOrder, key)
	return t
}

func (f *streamFinal) appendText(s string) bool {
	if s == "" {
		return false
	}
	f.text.WriteString(s)
	f.outputRev++
	return true
}

func (f *streamFinal) appendReasoning(s string) bool {
	if s == "" {
		return false
	}
	f.reasoning.WriteString(s)
	f.outputRev++
	return true
}

func (f *streamFinal) appendToolArgs(part toolPart) {
	t := f.tool(part.key, part.id, part.name)
	if part.args == "" {
		return
	}
	if part.replace {
		t.args.Reset()
	}
	t.args.WriteString(part.args)
}

// absorb складывает событие в итог. visibleText — событие добавило текст ответа, toolCall — вызов инструмента или его
// часть. Правила accumulate заменяют автоматическое извлечение своего поля.
func (f *streamFinal) absorb(rs *streamRunState, ev streamEvent, raw string, isObject bool, frame *Frame) (visibleText, toolCall bool) {
	var acc StreamAccumulate
	if f.spec != nil && f.spec.Accumulate != nil {
		acc = *f.spec.Accumulate
	}
	text, reasoning := ev.text, ev.reasoning
	// Неузнанное событие — вывод целиком; строка не в JSON посреди потока провайдера — нет.
	if ev.generic && (isObject || !f.providerSeen) {
		text = raw
	}
	f.providerSeen = f.providerSeen || ev.provider
	if len(acc.Text) > 0 {
		visibleText = f.applyAccumulate(rs, acc.Text, frame, &f.text)
	} else {
		visibleText = f.appendText(text)
	}
	if len(acc.Reasoning) > 0 {
		f.applyAccumulate(rs, acc.Reasoning, frame, &f.reasoning)
	} else {
		f.appendReasoning(reasoning)
	}
	for _, part := range ev.tools {
		if part.numbered {
			part.key += strconv.Itoa(len(f.toolOrder))
		}
		f.appendToolArgs(part)
	}
	if ev.input >= 0 {
		f.inputTokens, f.hasInput = ev.input, true
	}
	if ev.output >= 0 {
		f.outputTokens, f.hasOutput = ev.output, true
	}
	if ev.finish != "" {
		f.finish = ev.finish
	}
	return visibleText, len(ev.tools) > 0
}

func (f *streamFinal) applyAccumulate(rs *streamRunState, rules []AccumulateRule, frame *Frame, into *strings.Builder) bool {
	if frame == nil {
		return false
	}
	matched := false
	for i := range rules {
		r := &rules[i]
		if len(r.When) > 0 && !rs.st.matches(r.When, frame) {
			continue
		}
		v, ok := frame.resolve(r.Pointer)
		if !ok {
			if r.Pointer == "" {
				v, ok = frame.Text, true
			}
		}
		if !ok {
			continue
		}
		s, ok := v.(string)
		if !ok || s == "" {
			continue
		}
		into.WriteString(s)
		f.outputRev++
		matched = true
	}
	return matched
}

func scalarKey(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case float64:
		if math.Trunc(t) == t {
			return strconv.FormatInt(int64(t), 10)
		}
		return strconv.FormatFloat(t, 'g', -1, 64)
	case bool:
		if t {
			return "true"
		}
		return "false"
	case nil:
		return "null"
	}
	return jsonv.MustStringify(v)
}

func firstString(values ...any) string {
	for _, v := range values {
		if s, ok := v.(string); ok && s != "" {
			return s
		}
	}
	return ""
}

func (f *streamFinal) normalized() *jsonv.Object {
	out := jsonv.NewObject()
	out.Set("text", f.text.String())
	out.Set("reasoning", f.reasoning.String())
	calls := make([]any, 0, len(f.toolOrder))
	for _, key := range f.toolOrder {
		t := f.tools[key]
		if t == nil {
			continue
		}
		co := jsonv.NewObject()
		if t.id != "" {
			co.Set("id", t.id)
		}
		name := t.name.String()
		if name != "" {
			co.Set("name", name)
		}
		args := strings.TrimSpace(t.args.String())
		var argVal any = args
		if args != "" {
			if parsed, err := jsonv.Parse([]byte(args)); err == nil {
				argVal = parsed
			}
		}
		co.Set("arguments", argVal)
		calls = append(calls, co)
	}
	out.Set("tool_calls", calls)
	usage := jsonv.NewObject()
	if f.hasInput {
		usage.Set("input_tokens", float64(f.inputTokens))
	}
	if f.hasOutput {
		usage.Set("output_tokens", float64(f.outputTokens))
	}
	if usage.Len() > 0 {
		out.Set("usage", usage)
	}
	if f.finish != "" {
		out.Set("finish", f.finish)
	}
	return out
}

func (f *streamFinal) evaluate(asserts []StreamAssert, final *jsonv.Object) bool {
	for i := range asserts {
		a := &asserts[i]
		v, ok := jsonv.ResolvePointer(final, a.Pointer)
		if a.Pointer != "" && !ok {
			if a.Kind == "present" && !a.Present {
				continue
			}
			return false
		}
		switch a.Kind {
		case "present":
			if ok != a.Present {
				return false
			}
		case "equals":
			if !ok || !jsonv.Equal(v, a.Value) {
				return false
			}
		case "in":
			if !ok {
				return false
			}
			found := false
			for _, x := range a.Values {
				if jsonv.Equal(v, x) {
					found = true
					break
				}
			}
			if !found {
				return false
			}
		case "contains":
			s, isStr := v.(string)
			if !isStr || !strings.Contains(s, a.Contains) {
				return false
			}
		}
	}
	return true
}

func (rs *streamRunState) absorbEvent(ev streamEvent, raw string, isObject bool, frame *Frame) {
	if rs.final == nil {
		return
	}
	beforeRev := rs.final.outputRev
	visibleText, toolCall := rs.final.absorb(rs, ev, raw, isObject, frame)
	outputDelta := toolCall || rs.final.outputRev != beforeRev
	if outputDelta && !rs.res.SkipTiming {
		now := time.Since(rs.started)
		if !rs.hasFirstOutput {
			rs.firstOutput, rs.hasFirstOutput = now, true
		}
		if rs.hasLastOutput {
			gap := now - rs.lastOutput
			if gap < 0 {
				gap = 0
			}
			rs.res.ITL.Record(float64(gap) / float64(time.Microsecond))
			rs.res.ITLGaps++
		}
		rs.lastOutput, rs.hasLastOutput = now, true
		rs.outputEvents++
	}
	if visibleText && !rs.res.HasFirstText {
		rs.res.FirstText, rs.res.HasFirstText = time.Since(rs.started), true
		if rs.opts.OnFirstText != nil {
			rs.opts.OnFirstText(rs.res.FirstText)
		}
	}
	if toolCall && !rs.res.HasFirstTool {
		rs.res.FirstTool, rs.res.HasFirstTool = time.Since(rs.started), true
		if rs.opts.OnFirstTool != nil {
			rs.opts.OnFirstTool(rs.res.FirstTool)
		}
	}
}

func (rs *streamRunState) finishFinal() {
	if rs.final == nil {
		return
	}
	final := rs.final.normalized()
	rs.res.Final = final
	if rs.final.hasInput {
		rs.res.InputTokens = rs.final.inputTokens
		rs.res.HasInputTokens = true
	}
	rs.res.ToolCalls = int64(len(rs.final.toolOrder))
	if rs.final.hasOutput && rs.res.Tokens < 0 {
		rs.res.Tokens = rs.final.outputTokens
	}
	if rs.final.hasOutput {
		rs.res.HasOutputTokens = true
	}
	if rs.spec != nil && len(rs.spec.Asserts) > 0 {
		rs.res.AssertFailed = !rs.final.evaluate(rs.spec.Asserts, final)
	}
	if rs.final.sizeExceeded(final) {
		rs.res.LimitExceeded = true
	}
	if f := normalizeFinish(rs.final.finish); f != "" {
		rs.res.Finish = f
	}
	if rs.spec != nil && rs.spec.Pricing != nil {
		rs.res.HasPricing = true
		missing := false
		cost := 0.0
		if p := rs.spec.Pricing.InputPerMTok; p != nil {
			if rs.final.hasInput {
				cost += float64(rs.final.inputTokens) * *p
			} else {
				missing = true
			}
		}
		if p := rs.spec.Pricing.OutputPerMTok; p != nil {
			if rs.final.hasOutput {
				cost += float64(rs.final.outputTokens) * *p
			} else {
				missing = true
			}
		}
		if missing {
			rs.res.NoCost = true
		} else {
			c := math.Round(cost)
			if c > 1e15 {
				c = 1e15
			}
			rs.res.HasCost = true
			rs.res.CostMicros = int64(c)
		}
	}
	if !rs.res.SkipTiming && rs.outputEvents >= 2 {
		if (rs.res.End == Done || rs.res.End == Held) && rs.res.Reconnects == 0 &&
			rs.final.hasOutput && rs.final.outputTokens >= 2 && rs.hasFirstOutput && rs.hasLastOutput {
			span := rs.lastOutput - rs.firstOutput
			if span < 0 {
				span = 0
			}
			rs.res.TPOT = time.Duration(float64(span) / float64(rs.final.outputTokens-1))
			rs.res.HasTPOT = true
		} else {
			rs.res.NoTPOT = true
		}
	}
}

// normalizeFinish нормализует причину завершения потока: пустая/отсутствующая не считается, невалидная — other.
func normalizeFinish(v string) string {
	v = strings.TrimSpace(v)
	if v == "" {
		return ""
	}
	v = strings.ToLower(v)
	if len(v) > 32 {
		return "other"
	}
	for i := 0; i < len(v); i++ {
		c := v[i]
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '.' || c == '-' {
			continue
		}
		return "other"
	}
	return v
}

func (f *streamFinal) sizeExceeded(final *jsonv.Object) bool {
	if f.limitExceeded {
		return true
	}
	text := jsonv.MustStringify(final)
	return len(text) > FinalStreamLimit
}

func parseStreamAccumulate(raw any) (*StreamAccumulate, error) {
	o, ok := raw.(*jsonv.Object)
	if !ok {
		return nil, errStream("accumulate must be an object")
	}
	for _, key := range o.Keys {
		if key != "text" && key != "reasoning" {
			return nil, errStream("accumulate only supports text and reasoning")
		}
	}
	out := &StreamAccumulate{}
	parseRules := func(v any, field string) ([]AccumulateRule, error) {
		list, ok := v.([]any)
		if !ok || len(list) == 0 || len(list) > 16 {
			return nil, errStream("accumulate." + field + " must have 1..16 rules")
		}
		rules := make([]AccumulateRule, 0, len(list))
		for _, item := range list {
			ro, ok := item.(*jsonv.Object)
			if !ok {
				return nil, errStream("accumulate rule must be an object")
			}
			var r AccumulateRule
			if w, ok := ro.Get("when"); ok {
				m, err := streamMatchOf(w, "sse")
				if err != nil {
					return nil, err
				}
				r.When = m
			}
			pv, ok := ro.Get("pointer")
			ps, isStr := pv.(string)
			if !ok || !isStr || !jsonv.PointerValid(ps) {
				return nil, errStream("accumulate pointer must be a JSON Pointer")
			}
			r.Pointer = ps
			rules = append(rules, r)
		}
		return rules, nil
	}
	if v, ok := o.Get("text"); ok {
		rules, err := parseRules(v, "text")
		if err != nil {
			return nil, err
		}
		out.Text = rules
	}
	if v, ok := o.Get("reasoning"); ok {
		rules, err := parseRules(v, "reasoning")
		if err != nil {
			return nil, err
		}
		out.Reasoning = rules
	}
	if len(out.Text) == 0 && len(out.Reasoning) == 0 {
		return nil, errStream("accumulate must declare text and/or reasoning")
	}
	return out, nil
}

func parseStreamAsserts(raw any) ([]StreamAssert, error) {
	list, ok := raw.([]any)
	if !ok || len(list) == 0 || len(list) > 16 {
		return nil, errStream("assert must have 1..16 conditions")
	}
	out := make([]StreamAssert, 0, len(list))
	for _, item := range list {
		o, ok := item.(*jsonv.Object)
		if !ok {
			return nil, errStream("assert condition must be an object")
		}
		pv, ok := o.Get("pointer")
		ps, isStr := pv.(string)
		if !ok || !isStr || !jsonv.PointerValid(ps) {
			return nil, errStream("assert pointer must be a JSON Pointer")
		}
		a := StreamAssert{Pointer: ps}
		kinds := 0
		if v, ok := o.Get("equals"); ok {
			a.Kind, a.Value = "equals", v
			kinds++
		}
		if v, ok := o.Get("in"); ok {
			arr, isArr := v.([]any)
			if !isArr || len(arr) == 0 || len(arr) > 32 {
				return nil, errStream("assert in must be a non-empty list")
			}
			a.Kind, a.Values = "in", arr
			kinds++
		}
		if v, ok := o.Get("present"); ok {
			b, isBool := v.(bool)
			if !isBool {
				return nil, errStream("assert present must be a boolean")
			}
			a.Kind, a.Present = "present", b
			kinds++
		}
		if v, ok := o.Get("contains"); ok {
			s, isStr := v.(string)
			if !isStr || s == "" {
				return nil, errStream("assert contains must be a non-empty string")
			}
			a.Kind, a.Contains = "contains", s
			kinds++
		}
		if kinds != 1 {
			return nil, errStream("assert condition needs exactly one of equals, in, present, contains")
		}
		out = append(out, a)
	}
	return out, nil
}

type streamErr string

func (e streamErr) Error() string { return string(e) }
func errStream(s string) error    { return streamErr(s) }
