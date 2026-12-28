package workflow

import (
	"fmt"
	"regexp"
	"strings"

	"capacitylab.dev/engine/internal/jsonv"
)

type exprKind int

const (
	eLiteral exprKind = iota
	eTemplate
	eInput
	eStep
	eWorkflowOut
	eCurrentOut
	eResponse
	eSelect
	eArray
	eObject
	eReject
	eRoom
	eStream
)

// expr — выражение значения, разобранное при загрузке: ссылка на имя — уже номер слота.
type expr struct {
	kind       exprKind
	workflow   bool // семантика workflowValue (структурная программа), иначе stepValue
	lit        any
	text       string
	name       string
	slot       int
	pointer    string
	hasPointer bool
	sel        *selection
	ctx        *expr
	items      []*expr
	keys       []string
	inner      map[string]*expr
}

var (
	inputRefRe       = regexp.MustCompile(`(?s)^\$inputs\.([A-Za-z0-9_-]{1,64})(?:#(.*))?$`)
	stepRefLimitedRe = regexp.MustCompile(`(?s)^\$steps\.([A-Za-z0-9_-]{1,120})\.outputs\.([A-Za-z0-9_-]{1,64})(?:#(.*))?$`)
	stepRefRe        = regexp.MustCompile(`(?s)^\$steps\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_-]+)(?:#(.*))?$`)
	roomRefRe        = regexp.MustCompile(`^\$room\.(id|seat)$`)
	roomStepRefRe    = regexp.MustCompile(`(?s)^\$room\.steps\.([A-Za-z0-9_-]{1,120})\.outputs\.([A-Za-z0-9_-]{1,64})(?:#(.*))?$`)
	workflowRefRe    = regexp.MustCompile(`(?s)^\$workflows\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_-]+)(?:#(.*))?$`)
	currentRefRe     = regexp.MustCompile(`(?s)^\$outputs\.([A-Za-z0-9_-]+)(?:#(.*))?$`)
)

// layout — раскладка слотов одной программы (простой) или одного workflow (структурной).
type layout struct {
	inputs    map[string]int
	outputs   map[[2]string]int
	workflows map[[2]string]int
	inSize    int              // слоты входов (копируются в foreach)
	outSize   int              // слоты выходов шагов и вызванных workflow (общие для кадра)
	stepSlots map[string][]int // слоты выходов шага: при новом исходе шага они сбрасываются
	wfSlots   map[string][]int // слоты выходов вызванного workflow
	readsBody bool             // выражение структурной программы читает тело ответа
}

func newLayout() *layout {
	return &layout{inputs: map[string]int{}, outputs: map[[2]string]int{}, workflows: map[[2]string]int{},
		stepSlots: map[string][]int{}, wfSlots: map[string][]int{}}
}

func (l *layout) addInput(name string) {
	if _, ok := l.inputs[name]; !ok {
		l.inputs[name] = l.inSize
		l.inSize++
	}
}

func (l *layout) addOutput(step, name string) {
	key := [2]string{step, name}
	if _, ok := l.outputs[key]; !ok {
		l.outputs[key] = l.outSize
		l.stepSlots[step] = append(l.stepSlots[step], l.outSize)
		l.outSize++
	}
}

func (l *layout) addWorkflowOutput(workflow, name string) {
	key := [2]string{workflow, name}
	if _, ok := l.workflows[key]; !ok {
		l.workflows[key] = l.outSize
		l.wfSlots[workflow] = append(l.wfSlots[workflow], l.outSize)
		l.outSize++
	}
}

// compiler разбирает выражения одной раскладки; ошибка — опечатка в имени, план отклоняется.
type compiler struct {
	l        *layout
	where    string
	workflow bool
	current  map[string]bool // выходы вызванного workflow для $outputs, nil — $outputs здесь нет
}

func (c *compiler) fail(format string, args ...any) error {
	return fmt.Errorf("%s: %s", c.where, fmt.Sprintf(format, args...))
}

func (c *compiler) value(raw any) (*expr, error) {
	if o, ok := raw.(*jsonv.Object); ok {
		if sel, ok := selectionOf(o); ok {
			if err := selectionRegexError(c.where, sel); err != nil {
				return nil, err
			}
			e := &expr{kind: eSelect, workflow: c.workflow, sel: sel}
			if c.workflow && sel.kind == selXPath {
				c.l.readsBody = true
				return e, nil // XPath читает текущий ответ
			}
			ctxRaw, _ := o.Get("context")
			ctx, err := c.value(ctxRaw)
			if err != nil {
				return nil, err
			}
			e.ctx = ctx
			return e, nil
		}
	}
	if c.workflow {
		switch t := raw.(type) {
		case []any:
			e := &expr{kind: eArray, workflow: true}
			for _, item := range t {
				ie, err := c.value(item)
				if err != nil {
					return nil, err
				}
				e.items = append(e.items, ie)
			}
			return e, nil
		case *jsonv.Object:
			e := &expr{kind: eObject, workflow: true}
			for i, k := range t.Keys {
				ie, err := c.value(t.Vals[i])
				if err != nil {
					return nil, err
				}
				e.keys = append(e.keys, k)
				e.items = append(e.items, ie)
			}
			return e, nil
		}
	}
	text, ok := raw.(string)
	if ok && strings.Contains(text, "{$") {
		e := &expr{kind: eTemplate, workflow: c.workflow, text: text, inner: map[string]*expr{}}
		for _, m := range interpolationRe.FindAllStringSubmatch(text, -1) {
			if _, done := e.inner[m[1]]; done {
				continue
			}
			ie, err := c.value(m[1])
			if err != nil {
				return nil, err
			}
			e.inner[m[1]] = ie
		}
		return e, nil
	}
	if !ok || !strings.HasPrefix(text, "$") {
		return &expr{kind: eLiteral, lit: raw}, nil
	}
	if strings.HasPrefix(text, "$stream.") {
		if !isStreamOutputExpression(text) {
			return nil, c.fail("%s: invalid $stream output expression", text)
		}
		return &expr{kind: eStream, workflow: c.workflow, text: text}, nil
	}
	if c.workflow {
		if isResponseExpression(text) {
			// Всё в $response, кроме заголовков, selectorValue берёт из тела.
			c.l.readsBody = c.l.readsBody ||
				strings.HasPrefix(text, "$response.") && !strings.HasPrefix(text, "$response.header.")
			return &expr{kind: eResponse, workflow: true, text: text}, nil
		}
		if m := stepRefRe.FindStringSubmatch(text); m != nil {
			slot, ok := c.l.outputs[[2]string{m[1], m[2]}]
			if !ok {
				return nil, c.fail("%s: step %q declares no output %q", text, m[1], m[2])
			}
			return withPointer(&expr{kind: eStep, workflow: true, slot: slot, text: text}, m), nil
		}
		if m := workflowRefRe.FindStringSubmatch(text); m != nil {
			slot, ok := c.l.workflows[[2]string{m[1], m[2]}]
			if !ok {
				return nil, c.fail("%s: workflow %q is not called here or declares no output %q", text, m[1], m[2])
			}
			return withPointer(&expr{kind: eWorkflowOut, workflow: true, slot: slot, text: text}, m), nil
		}
		if m := currentRefRe.FindStringSubmatch(text); m != nil {
			if c.current == nil || !c.current[m[1]] {
				return nil, c.fail("%s: the called workflow declares no output %q", text, m[1])
			}
			e := &expr{kind: eCurrentOut, workflow: true, name: m[1], text: text}
			if len(m) > 2 && m[2] != "" {
				e.pointer, e.hasPointer = m[2], true
			}
			return e, nil
		}
	}
	if m := roomRefRe.FindStringSubmatch(text); m != nil {
		return &expr{kind: eRoom, name: m[1], text: text}, nil
	}
	if m := roomStepRefRe.FindStringSubmatch(text); m != nil {
		return withPointer(&expr{kind: eRoom, name: "step", keys: []string{m[1], m[2]}, text: text}, m), nil
	}
	if m := inputRefRe.FindStringSubmatch(text); m != nil {
		slot, ok := c.l.inputs[m[1]]
		if !ok {
			return nil, c.fail("%s: no input %q", text, m[1])
		}
		e := &expr{kind: eInput, workflow: c.workflow, slot: slot, name: m[1], text: text}
		if m[2] != "" {
			e.pointer, e.hasPointer = m[2], true
		}
		return e, nil
	}
	if !c.workflow {
		if m := stepRefLimitedRe.FindStringSubmatch(text); m != nil {
			slot, ok := c.l.outputs[[2]string{m[1], m[2]}]
			if !ok {
				return nil, c.fail("%s: step %q declares no output %q", text, m[1], m[2])
			}
			return withPointer(&expr{kind: eStep, slot: slot, text: text}, m), nil
		}
	}
	return &expr{kind: eReject, text: text}, nil
}

// withPointer — указатель после `#` в ссылке: третья группа её регулярного выражения.
func withPointer(e *expr, m []string) *expr {
	if len(m) > 3 && m[3] != "" {
		e.pointer, e.hasPointer = m[3], true
	}
	return e
}

func isResponseExpression(v string) bool {
	return v == "$statusCode" || v == "$url" || v == "$method" ||
		strings.HasPrefix(v, "$response.") || strings.HasPrefix(v, "$request.")
}

// respSel — выражение над ответом простого шага (selectorValue): строка или селектор.
type respSel struct {
	text string
	sel  *selection
}

func compileRespSel(raw any) *respSel {
	if o, ok := raw.(*jsonv.Object); ok {
		if sel, ok := selectionOf(o); ok {
			return &respSel{sel: sel}
		}
	}
	s, _ := raw.(string)
	return &respSel{text: s}
}

// readsBody — выражение читает тело ответа.
func (r *respSel) readsBody() bool {
	t := r.text
	if r.sel != nil {
		t = r.sel.ctxText
	}
	return strings.HasPrefix(t, "$response.body")
}
