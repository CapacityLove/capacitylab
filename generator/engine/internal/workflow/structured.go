package workflow

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"maps"
	"math"
	"slices"
	"strconv"
	"sync"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
	"capacitylab.dev/engine/internal/plan"
)

// Структурная программа: вызовы workflow, retry/goto/end, foreach, wait, параллельные шаги и общие
// бюджеты одной корневой итерации (workflow-engine.js).

const (
	leafIDPartChars = 20
	maxProgramDepth = 32
)

// leafID — id шага в тегах и пределах: короткие id и sha256 обоих.
func leafID(workflow, step string) string {
	sum := sha256.Sum256([]byte(jsonv.MustStringify([]any{workflow, step})))
	return jsonv.UTF16Prefix(workflow, leafIDPartChars) + "_" + jsonv.UTF16Prefix(step, leafIDPartChars) + "_" + hex.EncodeToString(sum[:])
}

type namedExpr struct {
	name string
	e    *expr
}

type ctoken struct {
	kind, op string
	value    any
	ref      *expr
}

type criterion struct {
	kind, op  string
	left      *expr
	right     any
	ctx       *expr
	condition string
	inner     map[string]*expr
	tokens    []ctoken
}

type caction struct {
	a        *plan.Action
	criteria []*criterion
	args     []namedExpr
}

type cnode struct {
	n         *plan.Node
	id        string
	leaf      string
	req       *stepRequest
	criteria  []*criterion
	args      []namedExpr
	outputs   []namedExpr
	from      *expr
	onSuccess []*caction
	onFailure []*caction
}

type cwf struct {
	id          string
	def         *plan.StructuredWorkflow
	l           *layout
	in, out     *slots
	defs        *inputDefs
	checkInputs func() error
	nodes       []*cnode
	byID        map[string]int
	outputs     []namedExpr
	controlled  bool
	deferred    map[string]bool // входы, которым нужны выходы шагов: при вызове не создаются и не проверяются
}

type structuredProgram struct {
	id         string
	limits     plan.Limits
	entry      string
	wfs        map[string]*cwf
	leafLimits map[string]int
	// readsBody — тело ответа читает хоть одно выражение программы. Один признак на все workflow: ответ шага виден
	// и следующим шагам, и вызвавшему workflow.
	readsBody bool
}

func objKeys(r jsonv.Raw) []string {
	if o := r.Object(); o != nil {
		return o.Keys
	}
	return nil
}

func (e *Engine) compileStructured(where string, pr *plan.Program, setupOutputs map[string]map[string]bool) (*structuredProgram, error) {
	sp := &structuredProgram{id: pr.ID, limits: pr.Program.Limits, entry: pr.Program.Entry,
		wfs: map[string]*cwf{}, leafLimits: map[string]int{}}
	for _, s := range pr.Steps {
		sp.leafLimits[s.StepID] = s.MaxExecutions
	}
	// Глубина вызовов и восстановлений (recover → executeNode) ограничена maxDepth; компилятор
	// держит его в 1..32 (shared/program/workflow-model.ts, по умолчанию 16), движок — так же.
	if l := pr.Program.Limits; l.MaxDepth < 1 || l.MaxDepth > maxProgramDepth || l.MaxConcurrency < 1 {
		return nil, fmt.Errorf("%s: limits maxDepth %d (1..%d) and maxConcurrency %d (>= 1)", where, l.MaxDepth, maxProgramDepth, l.MaxConcurrency)
	}
	src := pr.Program.Workflows
	if _, ok := src[sp.entry]; !ok {
		return nil, fmt.Errorf("%s: no entry workflow %q", where, sp.entry)
	}
	// Аргументы, с которыми workflow вызывают, — тоже его входы.
	args := map[string]map[string]bool{}
	addArgs := func(target string, raw jsonv.Raw) error {
		if _, ok := src[target]; !ok {
			return fmt.Errorf("%s: call of unknown workflow %q", where, target)
		}
		if args[target] == nil {
			args[target] = map[string]bool{}
		}
		for _, k := range objKeys(raw) {
			args[target][k] = true
		}
		return nil
	}
	for _, id := range sortedKeys(src) {
		w := src[id]
		for _, n := range w.Steps {
			if n.Kind == "call" {
				if err := addArgs(n.WorkflowID, n.Arguments); err != nil {
					return nil, err
				}
			}
			for _, a := range append(append([]plan.Action(nil), n.Controls.OnSuccess...), n.Controls.OnFailure...) {
				if a.Target.Kind == "workflow" {
					if err := addArgs(a.Target.WorkflowID, a.Target.Arguments); err != nil {
						return nil, err
					}
				}
			}
		}
	}
	// Раскладки всех workflow — до разбора выражений: ссылки идут и вперёд, и в другие workflow.
	for _, id := range sortedKeys(src) {
		def := src[id]
		w := &cwf{id: id, def: &def, l: newLayout(), byID: map[string]int{}}
		w.defs, w.checkInputs = parseInputs(where+" workflow "+id, def.Inputs.Object(), def.InputSchema.Object(), w.l, setupOutputs, true)
		if schema := def.InputSchema.Object(); schema != nil {
			props, _ := schema.Get("properties")
			if po, ok := props.(*jsonv.Object); ok {
				for _, k := range po.Keys {
					w.l.addInput(k)
				}
			}
		}
		for _, k := range sortedKeys(args[id]) {
			w.l.addInput(k)
		}
		for i := range def.Steps {
			n := &def.Steps[i]
			nid := n.ID()
			w.byID[nid] = i
			if n.Controls.Repetition.Kind == "foreach" {
				w.l.addInput(n.Controls.Repetition.Input)
				w.l.addOutput(nid, "items")
			}
			switch n.Kind {
			case "request":
				if n.Request == nil {
					return nil, fmt.Errorf("%s workflow %s: request step without request", where, id)
				}
				for _, k := range objKeys(n.Request.Outputs) {
					w.l.addOutput(nid, k)
				}
			case "call":
				for _, k := range objKeys(n.Outputs) {
					w.l.addOutput(nid, k)
				}
			}
		}
		for _, n := range def.Steps {
			if n.Kind == "call" {
				for _, k := range objKeys(src[n.WorkflowID].Outputs) {
					w.l.addWorkflowOutput(n.WorkflowID, k)
				}
			}
			for _, a := range append(append([]plan.Action(nil), n.Controls.OnSuccess...), n.Controls.OnFailure...) {
				if a.Target.Kind == "workflow" {
					for _, k := range objKeys(src[a.Target.WorkflowID].Outputs) {
						w.l.addWorkflowOutput(a.Target.WorkflowID, k)
					}
				}
			}
		}
		sp.wfs[id] = w
	}
	for _, id := range sortedKeys(src) {
		w := sp.wfs[id]
		if err := e.compileWorkflow(where, sp, w, src); err != nil {
			return nil, err
		}
		w.in, w.out = newSlots(w.l.inSize), newSlots(w.l.outSize)
		sp.readsBody = sp.readsBody || w.l.readsBody
	}
	return sp, nil
}

func (e *Engine) compileWorkflow(where string, sp *structuredProgram, w *cwf, src map[string]plan.StructuredWorkflow) error {
	base := where + " workflow " + w.id
	c := &compiler{l: w.l, workflow: true, where: base}
	if err := checkSchemaPatterns(base, w.def.InputSchema.V); err != nil {
		return err
	}
	// Ссылки генераторов входов, включая setup-выходы.
	if w.checkInputs != nil {
		if err := w.checkInputs(); err != nil {
			return err
		}
	}
	w.deferred = deferredInputs(w.defs.list)
	criteria := func(list []plan.Criterion, current map[string]bool) ([]*criterion, error) {
		cc := &compiler{l: w.l, workflow: true, where: c.where, current: current}
		var out []*criterion
		for _, cr := range list {
			k := &criterion{kind: cr.Kind, op: cr.Op, right: cr.Right.Value(), condition: cr.Condition}
			var err error
			switch cr.Kind {
			case "jsonpath":
				if k.ctx, err = cc.value(cr.Context); err != nil {
					return nil, err
				}
				if err := conditionRegexError(c.where, cr.Condition); err != nil {
					return nil, err
				}
				k.inner = map[string]*expr{}
				for _, m := range interpolationRe.FindAllStringSubmatch(cr.Condition, -1) {
					if k.inner[m[1]], err = cc.value(m[1]); err != nil {
						return nil, err
					}
				}
			case "expression":
				for _, t := range cr.Tokens {
					tok := ctoken{kind: t.Kind, op: t.Op, value: t.Value.Value()}
					if t.Kind == "reference" {
						if tok.ref, err = cc.value(t.Expression); err != nil {
							return nil, err
						}
					}
					k.tokens = append(k.tokens, tok)
				}
			default:
				if k.left, err = cc.value(cr.Left); err != nil {
					return nil, err
				}
			}
			out = append(out, k)
		}
		return out, nil
	}
	named := func(raw jsonv.Raw, current map[string]bool) ([]namedExpr, error) {
		cc := &compiler{l: w.l, workflow: true, where: c.where, current: current}
		var out []namedExpr
		if o := raw.Object(); o != nil {
			for i, k := range o.Keys {
				ex, err := cc.value(o.Vals[i])
				if err != nil {
					return nil, err
				}
				out = append(out, namedExpr{k, ex})
			}
		}
		return out, nil
	}
	actions := func(list []plan.Action) ([]*caction, error) {
		var out []*caction
		for i := range list {
			a := &list[i]
			ca := &caction{a: a}
			var err error
			if ca.criteria, err = criteria(a.Criteria, nil); err != nil {
				return nil, err
			}
			switch a.Target.Kind {
			case "workflow":
				if ca.args, err = named(a.Target.Arguments, nil); err != nil {
					return nil, err
				}
			case "step":
				if _, ok := w.byID[a.Target.StepID]; !ok {
					return nil, fmt.Errorf("%s: %s leads to unknown step %q", c.where, a.Name, a.Target.StepID)
				}
			}
			out = append(out, ca)
		}
		return out, nil
	}
	for i := range w.def.Steps {
		n := &w.def.Steps[i]
		cn := &cnode{n: n, id: n.ID()}
		c.where = base + " step " + cn.id
		var current map[string]bool
		var err error
		switch n.Kind {
		case "request":
			cn.leaf = leafID(w.id, cn.id)
			if cn.req, err = e.compileStep(c.where, n.Request, c, true); err != nil {
				return err
			}
		case "call":
			current = map[string]bool{}
			for _, k := range objKeys(src[n.WorkflowID].Outputs) {
				current[k] = true
			}
			if cn.args, err = named(n.Arguments, nil); err != nil {
				return err
			}
			if cn.outputs, err = named(n.Outputs, current); err != nil {
				return err
			}
		}
		if cn.criteria, err = criteria(n.SuccessCriteria, current); err != nil {
			return err
		}
		if cn.onSuccess, err = actions(n.Controls.OnSuccess); err != nil {
			return err
		}
		if cn.onFailure, err = actions(n.Controls.OnFailure); err != nil {
			return err
		}
		if n.Controls.Repetition.Kind == "foreach" {
			if cn.from, err = c.value(n.Controls.Repetition.From.Value()); err != nil {
				return err
			}
		}
		if n.Controls.Schedule.Kind == "dependencies" {
			for _, d := range n.Controls.Schedule.Steps {
				if _, ok := w.byID[d]; !ok {
					return fmt.Errorf("%s: depends on unknown step %q", c.where, d)
				}
			}
		}
		w.controlled = w.controlled || len(n.Controls.OnSuccess) > 0 || len(n.Controls.OnFailure) > 0
		w.nodes = append(w.nodes, cn)
	}
	c.where = base + " outputs"
	var err error
	w.outputs, err = named(w.def.Outputs, nil)
	return err
}

// ---- исполнение ----

type result struct {
	ok, refused  bool
	outputs      *jsonv.Object
	resp         *respView
	breakingStep string
	failureScope string
	tail         bool
}

type move struct {
	kind   string
	stepID string
	action *caction
}

type frame struct {
	w       *cwf
	in, out []any
	resp    *respView
	current *jsonv.Object
}

type executor struct {
	r           *run
	sp          *structuredProgram
	deadline    time.Time
	runOnce     time.Time // срок setup и teardown; ноль — итерация нагрузки
	transitions int
	requests    int
	outputBytes int
	active      int
	waiting     []chan struct{}
	fatal       error
	leaves      map[string]int
	paced       map[string]int // заходы в шаги с настройками клиента
	outputs     *jsonv.Object  // выходы шагов корневого workflow: setup отдаёт их нагрузке
}

func (x *executor) scope(f *frame) *scope {
	return &scope{r: x.r, defs: f.w.defs, l: f.w.l, in: f.in, out: f.out, resp: f.resp, current: f.current,
		maxBytes: x.sp.limits.MaxValueBytes}
}

func (x *executor) setFatal(err error) error {
	if x.fatal == nil {
		x.fatal = err
	}
	return err
}

func (x *executor) check() error {
	if x.fatal != nil {
		return x.fatal
	}
	if !x.r.now().Before(x.deadline) {
		x.fatal = budgetErr("workflow_duration_exhausted")
		return x.fatal
	}
	return nil
}

func (x *executor) spendTransition() error {
	if err := x.check(); err != nil {
		return err
	}
	x.transitions++
	if x.transitions > x.sp.limits.MaxTransitions {
		x.fatal = budgetErr("workflow_transitions_exhausted")
		return x.fatal
	}
	return nil
}

func (x *executor) chargeOutputs(o *jsonv.Object) error {
	if o == nil {
		return nil
	}
	for _, v := range o.Vals {
		n, ok := jsonv.ByteLen(v)
		if !ok {
			return plainErr("bytes_of_undefined")
		}
		x.outputBytes += n
		if n > x.sp.limits.MaxValueBytes || x.outputBytes > x.sp.limits.MaxDataBytes {
			x.fatal = budgetErr("workflow_data_exhausted")
			return x.fatal
		}
	}
	return nil
}

func (x *executor) pause(seconds float64) error {
	if err := x.check(); err != nil {
		return err
	}
	d := time.Duration(seconds * float64(time.Second))
	if d >= x.deadline.Sub(x.r.now()) {
		x.fatal = budgetErr("workflow_duration_exhausted")
		return x.fatal
	}
	if seconds > 0 {
		if err := x.r.sleep(d); err != nil {
			return err
		}
	}
	return x.check()
}

// read — host.value: бюджет остаётся бюджетом, остальное — значение недоступно.
func (x *executor) read(e *expr, f *frame) (any, error) {
	v, err := x.scope(f).eval(e)
	if err != nil {
		if isBudget(err) {
			return nil, x.setFatal(err)
		}
		return nil, execErr("workflow_value_unavailable")
	}
	return v, nil
}

func (x *executor) criteriaHold(list []*criterion, f *frame) (bool, error) {
	for _, c := range list {
		ok, err := x.criterionHolds(c, f)
		if err != nil {
			if isBudget(err) || !isExec(err) {
				return false, err
			}
			return false, nil
		}
		if !ok {
			return false, nil
		}
	}
	return true, nil
}

func (x *executor) criterionHolds(c *criterion, f *frame) (bool, error) {
	switch c.kind {
	case "jsonpath":
		var failed error
		condition := interpolationRe.ReplaceAllStringFunc(c.condition, func(whole string) string {
			v, err := x.read(c.inner[whole[1:len(whole)-1]], f)
			if err == nil && jsonv.IsUndefined(v) {
				err = execErr("workflow_value_unavailable")
			}
			if err != nil {
				if failed == nil {
					failed = err
				}
				return ""
			}
			if jsonv.IsContainer(v) {
				return jsonv.MustStringify(v)
			}
			return jsonv.JSString(v)
		})
		if failed != nil {
			if isBudget(failed) {
				return false, failed
			}
			return false, nil
		}
		ctx, err := x.read(c.ctx, f)
		if err != nil {
			if isBudget(err) {
				return false, err
			}
			return false, nil
		}
		return jsonPathMatches(condition, ctx), nil
	case "expression":
		return x.conditionValue(c.tokens, f)
	}
	left, err := x.read(c.left, f)
	if err != nil {
		return false, err
	}
	switch c.op {
	case "exists":
		return !jsonv.Absent(left), nil
	case "not_exists":
		return jsonv.Absent(left), nil
	case "==", "!=", "<", "<=", ">", ">=":
		return compareCondition(left, c.op, c.right, true)
	}
	return false, execErr("workflow_invalid_criterion")
}

func (x *executor) conditionValue(tokens []ctoken, f *frame) (bool, error) {
	type thunk func() (any, error)
	invalid := execErr("workflow_invalid_condition")
	var stack []thunk
	pop := func() thunk {
		if len(stack) == 0 {
			return nil
		}
		t := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		return t
	}
	for _, tok := range tokens {
		tok := tok
		switch tok.kind {
		case "literal":
			stack = append(stack, func() (any, error) { return tok.value, nil })
		case "reference":
			stack = append(stack, func() (any, error) {
				v, err := x.read(tok.ref, f)
				if err == nil && jsonv.IsUndefined(v) {
					err = execErr("workflow_value_unavailable")
				}
				return v, err
			})
		case "operator":
			right := pop()
			if right == nil {
				return false, invalid
			}
			if tok.op == "!" {
				stack = append(stack, func() (any, error) {
					v, err := right()
					return !jsonv.Truthy(v), err
				})
				break
			}
			left := pop()
			if left == nil {
				return false, invalid
			}
			switch tok.op {
			case "&&", "||":
				and := tok.op == "&&"
				stack = append(stack, func() (any, error) {
					l, err := left()
					if err != nil {
						return nil, err
					}
					if jsonv.Truthy(l) != and {
						return !and, nil
					}
					r, err := right()
					return jsonv.Truthy(r), err
				})
			default:
				stack = append(stack, func() (any, error) {
					l, err := left()
					if err != nil {
						return nil, err
					}
					r, err := right()
					if err != nil {
						return nil, err
					}
					return compareCondition(l, tok.op, r, true)
				})
			}
		default:
			return false, invalid
		}
	}
	if len(stack) != 1 {
		return false, invalid
	}
	v, err := stack[0]()
	return jsonv.Truthy(v), err
}

func (x *executor) bindArguments(args []namedExpr, f *frame) (*jsonv.Object, error) {
	bound := jsonv.NewObject()
	for _, a := range args {
		v, err := x.read(a.e, f)
		if err != nil {
			return nil, err
		}
		bound.Set(a.name, v)
	}
	for _, v := range bound.Vals {
		if jsonv.IsUndefined(v) {
			return nil, execErr("workflow_argument_unavailable")
		}
	}
	return bound, x.chargeOutputs(bound)
}

func (x *executor) selectOutputs(list []namedExpr, f *frame) (*jsonv.Object, error) {
	out := jsonv.NewObject()
	for _, o := range list {
		v, err := x.read(o.e, f)
		if err != nil {
			return nil, err
		}
		if jsonv.IsUndefined(v) {
			return nil, execErr("workflow_output_unavailable")
		}
		out.Set(o.name, v)
	}
	return out, nil
}

func setSlots(f *frame, slots []int, keys map[[2]string]int, owner string, o *jsonv.Object) {
	for _, s := range slots {
		f.out[s] = jsonv.Undefined
	}
	if o == nil {
		return
	}
	for i, k := range o.Keys {
		if s, ok := keys[[2]string{owner, k}]; ok {
			f.out[s] = o.Vals[i]
		}
	}
}

func (x *executor) call(workflowID string, args []namedExpr, parent *frame, depth int) (*result, error) {
	bound, err := x.bindArguments(args, parent)
	if err != nil {
		return nil, err
	}
	res, err := x.invoke(workflowID, bound, depth+1)
	if err != nil {
		return nil, err
	}
	setSlots(parent, parent.w.l.wfSlots[workflowID], parent.w.l.workflows, workflowID, res.outputs)
	return res, nil
}

// permit — место среди одновременных запросов итерации и её бюджет запросов (gate).
type permit struct {
	x    *executor
	leaf string
}

func (p *permit) enter(attempt int) error {
	x := p.x
	if err := x.check(); err != nil {
		return err
	}
	if x.active >= x.sp.limits.MaxConcurrency {
		ch := make(chan struct{})
		x.waiting = append(x.waiting, ch)
		x.r.mu.Unlock()
		<-ch
		x.r.mu.Lock()
	} else {
		x.active++
	}
	err := x.check()
	if err == nil {
		err = x.spendRequest(p.leaf, attempt)
	}
	if err != nil {
		p.leave()
	}
	return err
}

func (p *permit) leave() {
	if x := p.x; len(x.waiting) > 0 {
		close(x.waiting[0])
		x.waiting = x.waiting[1:]
	} else {
		x.active--
	}
}

// spendRequest — предел шага считает его выполнения, предел итерации — все запросы вместе с повторами клиента.
func (x *executor) spendRequest(leaf string, attempt int) error {
	x.requests++
	if attempt == 1 {
		x.leaves[leaf]++
	}
	if x.requests > x.sp.limits.MaxRequests || x.leaves[leaf] > x.sp.leafLimits[leaf] {
		x.fatal = budgetErr("workflow_requests_exhausted")
		return x.fatal
	}
	return nil
}

// request — шаг запроса: срок и пределы одной корневой итерации поверх общего исполнителя.
func (x *executor) request(n *cnode, f *frame) (*result, error) {
	r, limit := x.r, x.sp.limits.MaxValueBytes
	sc := x.scope(f)
	seed := n.leaf
	if n.req.step.Client != nil {
		// Заход считается до паузы: у параллельных заходов засев тоже свой.
		if visit := x.paced[n.leaf]; visit > 0 {
			seed += "#" + strconv.Itoa(visit)
		}
		if x.paced == nil {
			x.paced = map[string]int{}
		}
		x.paced[n.leaf]++
	}
	res, err := r.perform(n.req, &stepWalk{name: n.leaf, seed: seed, sc: sc, readsBody: x.sp.readsBody,
		gate: &permit{x: x, leaf: n.leaf},
		eval: func(e *expr) (any, error) {
			v, err := sc.eval(e)
			if err != nil {
				return nil, err
			}
			size, ok := jsonv.ByteLen(v)
			if !ok {
				return nil, plainErr("bytes_of_undefined")
			}
			if size > limit {
				return nil, plainErr("value_rejected")
			}
			return v, nil
		},
		admit: func(t *target) error {
			_, fullURL, err := r.urlOf(n.req, t)
			if err != nil {
				return err
			}
			if r.jar.bytes(fullURL) > limit {
				return budgetErr("workflow_cookie_budget_exhausted")
			}
			return nil
		},
		timeout: func() (time.Duration, error) {
			own, err := stepTimeout(n.req, x.runOnce, r.now)
			if err != nil {
				return 0, err
			}
			ms := math.Ceil(float64(x.deadline.Sub(r.now())) / float64(time.Millisecond))
			if own > 0 {
				ms = math.Min(ms, float64(own.Milliseconds()))
			}
			return time.Duration(math.Max(1, ms)) * time.Millisecond, nil
		},
		wait: func(d time.Duration) error { return x.pause(d.Seconds()) },
		holds: func(rv *respView) (bool, error) {
			view := *f
			view.resp = rv
			return x.criteriaHold(n.criteria, &view)
		},
	})
	if isBudget(err) {
		return nil, x.setFatal(err)
	} else if err != nil {
		return nil, err
	}
	if res.outputs == nil {
		res.outputs = jsonv.NewObject()
	}
	return &result{ok: !res.failed && !res.refused, refused: res.refused, outputs: res.outputs, resp: res.resp}, nil
}

func (x *executor) perform(n *cnode, f *frame, workflowID string, depth int) (*result, error) {
	switch n.n.Kind {
	case "request":
		return x.request(n, f)
	case "call":
		res, err := x.call(n.n.WorkflowID, n.args, f, depth)
		if err != nil {
			return nil, err
		}
		view := *f
		view.current = res.outputs
		out := *res
		if res.ok {
			holds, err := x.criteriaHold(n.criteria, &view)
			if err != nil {
				return nil, err
			}
			out.ok = holds
			if out.outputs, err = x.selectOutputs(n.outputs, &view); err != nil {
				return nil, err
			}
		} else {
			out.outputs = jsonv.NewObject()
		}
		return &out, nil
	case "wait":
		if err := x.pause(n.n.Seconds); err != nil {
			return nil, err
		}
		return &result{ok: true, outputs: jsonv.NewObject()}, nil
	}
	return nil, execErr("workflow_invalid_node")
}

func (x *executor) attempt(n *cnode, f *frame, workflowID string, depth int, visits map[string]int) (*result, error) {
	if err := x.spendTransition(); err != nil {
		return nil, err
	}
	visits[n.id]++
	items := 1
	if n.n.Controls.Repetition.Kind != "once" {
		items = n.n.Controls.Repetition.MaxItems
	}
	if visits[n.id] > n.n.Controls.MaxVisits*items {
		x.fatal = budgetErr("workflow_visits_exhausted")
		return nil, x.fatal
	}
	if err := x.pause(n.n.Controls.BeforeSeconds); err != nil {
		return nil, err
	}
	res, err := x.perform(n, f, workflowID, depth)
	if err == nil {
		err = x.chargeOutputs(res.outputs)
	}
	if err != nil {
		if isBudget(err) {
			return nil, x.setFatal(err)
		}
		res = &result{outputs: jsonv.NewObject()}
	}
	if !res.ok && n.n.Kind == "request" {
		res.breakingStep = n.leaf
	} else if !res.ok && res.breakingStep == "" {
		res.failureScope = "workflow"
	}
	f.resp = res.resp
	setSlots(f, f.w.l.stepSlots[n.id], f.w.l.outputs, n.id, res.outputs)
	if err := x.pause(n.n.Controls.AfterSeconds); err != nil {
		return nil, err
	}
	return res, nil
}

func (x *executor) recover(a *caction, f *frame, workflowID string, depth int, visits map[string]int) (*result, *move, error) {
	switch a.a.Target.Kind {
	case "self":
		return nil, nil, nil
	case "workflow":
		res, err := x.call(a.a.Target.WorkflowID, a.args, f, depth)
		return res, &move{kind: "next"}, err
	case "step":
		i, ok := f.w.byID[a.a.Target.StepID]
		if !ok {
			return nil, nil, execErr("workflow_unknown_recovery_step")
		}
		if depth+1 >= x.sp.limits.MaxDepth {
			x.fatal = budgetErr("workflow_depth_exhausted")
			return nil, nil, x.fatal
		}
		return x.executeNode(f.w.nodes[i], f, workflowID, depth+1, visits)
	}
	return nil, nil, execErr("workflow_invalid_destination")
}

func (x *executor) controlled(n *cnode, f *frame, workflowID string, depth int, visits map[string]int) (*result, *move, error) {
	retries := map[string]int{}
	for {
		res, err := x.attempt(n, f, workflowID, depth, visits)
		if err != nil {
			return nil, nil, err
		}
		// Объявленный отказ завершает итерацию с исходом refused: onFailure не запускается (load-format 3.11).
		if res.refused {
			return res, &move{kind: "next"}, nil
		}
		list := n.onFailure
		if res.ok {
			list = n.onSuccess
		}
		var action *caction
		for _, cand := range list {
			if cand.a.Kind == "retry" && retries[cand.a.Name] >= cand.a.RetryLimit {
				continue
			}
			holds, err := x.criteriaHold(cand.criteria, f)
			if err != nil {
				return nil, nil, err
			}
			if holds {
				action = cand
				break
			}
		}
		if action == nil {
			return res, &move{kind: "next"}, nil
		}
		switch action.a.Kind {
		case "end":
			return res, &move{kind: "end"}, nil
		case "goto":
			return res, &move{kind: action.a.Target.Kind, stepID: action.a.Target.StepID, action: action}, nil
		case "retry":
			used := retries[action.a.Name]
			if used >= action.a.RetryLimit {
				return res, &move{kind: "next"}, nil
			}
			retries[action.a.Name] = used + 1
			if err := x.pause(action.a.RetryAfterSeconds); err != nil {
				return nil, nil, err
			}
			rres, rmove, err := x.recover(action, f, workflowID, depth, visits)
			if err != nil {
				return nil, nil, err
			}
			if rres != nil && (!rres.ok || rmove.kind != "next") {
				return rres, rmove, nil
			}
		default:
			return nil, nil, execErr("workflow_invalid_action")
		}
	}
}

func (x *executor) executeNode(n *cnode, f *frame, workflowID string, depth int, visits map[string]int) (*result, *move, error) {
	rep := n.n.Controls.Repetition
	if rep.Kind == "once" || rep.Kind == "" {
		return x.controlled(n, f, workflowID, depth, visits)
	}
	v, err := x.read(n.from, f)
	if err != nil {
		return nil, nil, err
	}
	items, ok := v.([]any)
	if !ok || len(items) > rep.MaxItems {
		return nil, nil, execErr("workflow_foreach_rejected")
	}
	var collected []any
	for _, item := range items {
		local := *f
		local.in = append([]any(nil), f.in...)
		local.in[f.w.l.inputs[rep.Input]] = item
		res, mv, err := x.controlled(n, &local, workflowID, depth, visits)
		if err != nil {
			return nil, nil, err
		}
		collected = append(collected, res.outputs)
		if !res.ok || mv.kind != "next" {
			return res, mv, nil
		}
	}
	if collected == nil {
		collected = []any{}
	}
	out := &jsonv.Object{Keys: []string{"items"}, Vals: []any{collected}}
	setSlots(f, f.w.l.stepSlots[n.id], f.w.l.outputs, n.id, out)
	if err := x.chargeOutputs(out); err != nil {
		return nil, nil, err
	}
	return &result{ok: true, outputs: out}, &move{kind: "next"}, nil
}

func (x *executor) dependencies(w *cwf, i int) []string {
	s := w.nodes[i].n.Controls.Schedule
	if s.Kind == "dependencies" {
		return s.Steps
	}
	if i == 0 {
		return nil
	}
	return []string{w.nodes[i-1].id}
}

func (x *executor) runParallel(f *frame, workflowID string, depth int, visits map[string]int) (*result, error) {
	w := f.w
	pending := make([]bool, len(w.nodes))
	left := len(w.nodes)
	for i := range pending {
		pending[i] = true
	}
	complete := map[string]bool{}
	for left > 0 {
		if err := x.check(); err != nil {
			return nil, err
		}
		var ready []int
		for i := range w.nodes {
			if !pending[i] {
				continue
			}
			all := true
			for _, d := range x.dependencies(w, i) {
				all = all && complete[d]
			}
			if all {
				ready = append(ready, i)
			}
		}
		if len(ready) == 0 {
			return nil, execErr("workflow_dependency_deadlock")
		}
		results := make([]*result, len(ready))
		errs := make([]error, len(ready))
		if len(ready) == 1 {
			results[0], _, errs[0] = x.executeNode(w.nodes[ready[0]], f, workflowID, depth, visits)
		} else {
			// Готовые шаги идут вместе; блокировка итерации отпускается только в Send и паузах.
			var wg sync.WaitGroup
			for k, i := range ready {
				wg.Add(1)
				go func(k, i int) {
					defer wg.Done()
					x.r.mu.Lock()
					defer x.r.mu.Unlock()
					results[k], _, errs[k] = x.executeNode(w.nodes[i], f, workflowID, depth, visits)
				}(k, i)
			}
			x.r.mu.Unlock()
			wg.Wait()
			x.r.mu.Lock()
		}
		for _, err := range errs {
			if err != nil {
				return nil, err
			}
		}
		for k, i := range ready {
			id := w.nodes[i].id
			pending[i] = false
			left--
			complete[id] = true
			if res := results[k]; !res.ok {
				out := *res
				if out.breakingStep == "" {
					out.breakingStep = id
				}
				return &out, nil
			}
		}
	}
	return &result{ok: true}, nil
}

func (x *executor) runControlled(f *frame, workflowID string, depth int, visits map[string]int) (*result, error) {
	w := f.w
	complete := map[string]bool{}
	ready := func(i int) bool {
		for _, d := range x.dependencies(w, i) {
			if !complete[d] {
				return false
			}
		}
		return true
	}
	offset := 0
	for offset < len(w.nodes) || len(complete) < len(w.nodes) {
		if offset >= len(w.nodes) {
			offset = -1
			for i, n := range w.nodes {
				if !complete[n.id] {
					offset = i
					break
				}
			}
		}
		n := w.nodes[offset]
		if !ready(offset) {
			next := -1
			for i, cand := range w.nodes {
				if !complete[cand.id] && ready(i) {
					next = i
					break
				}
			}
			if next < 0 {
				return nil, execErr("workflow_dependency_deadlock")
			}
			offset = next
			continue
		}
		res, mv, err := x.executeNode(n, f, workflowID, depth, visits)
		if err != nil {
			return nil, err
		}
		complete[n.id] = true
		switch mv.kind {
		case "workflow":
			called, err := x.call(mv.action.a.Target.WorkflowID, mv.action.args, f, depth)
			if err != nil {
				return nil, err
			}
			out := *called
			out.tail = true
			return &out, nil
		case "step":
			dest, ok := w.byID[mv.stepID]
			if !ok {
				return nil, execErr("workflow_unknown_step")
			}
			for i := offset + 1; i < dest; i++ {
				complete[w.nodes[i].id] = true
			}
			for i := dest; i <= offset; i++ {
				delete(complete, w.nodes[i].id)
			}
			offset = dest
		case "end":
			out := *res
			if out.ok {
				out.breakingStep = ""
			} else if out.breakingStep == "" {
				out.breakingStep = n.id
			}
			return &out, nil
		case "next":
			if !res.ok {
				out := *res
				if out.breakingStep == "" {
					out.breakingStep = n.id
				}
				return &out, nil
			}
			offset++
			for offset < len(w.nodes) && complete[w.nodes[offset].id] {
				offset++
			}
		default:
			return nil, execErr("workflow_invalid_move")
		}
	}
	return &result{ok: true}, nil
}

// deferredInputs — входы, чьи генераторы читают выход шага сами или через другой такой вход.
func deferredInputs(list []*inputGen) map[string]bool {
	deferred := map[string]bool{}
	waits := func(e *expr) bool {
		return e != nil && (e.kind == eStep || e.kind == eInput && deferred[e.name])
	}
	for grown := true; grown; {
		grown = false
		for _, g := range list {
			if !deferred[g.name] && (waits(g.fromExpr) || slices.ContainsFunc(g.partExprs, waits)) {
				deferred[g.name], grown = true, true
			}
		}
	}
	return deferred
}

// validateInputs — входы без отложенных генераторов создаются сразу, затем проверка схемы.
func (x *executor) validateInputs(f *frame) error {
	w := f.w
	sc := x.scope(f)
	for _, g := range w.defs.list {
		if !w.deferred[g.name] && jsonv.IsUndefined(f.in[w.l.inputs[g.name]]) {
			if err := sc.materialize(g.name); err != nil {
				return err
			}
		}
	}
	schema := w.def.InputSchema.Object()
	if schema == nil {
		return execErr("workflow_input_schema_failed")
	}
	if len(w.deferred) > 0 {
		relaxed := &jsonv.Object{Keys: append([]string(nil), schema.Keys...), Vals: append([]any(nil), schema.Vals...)}
		req, _ := relaxed.Get("required")
		var kept []any
		if list, ok := req.([]any); ok {
			for _, name := range list {
				if s, _ := name.(string); !w.deferred[s] {
					kept = append(kept, name)
				}
			}
		}
		if kept == nil {
			kept = []any{}
		}
		relaxed.Set("required", kept)
		schema = relaxed
	}
	values := jsonv.NewObject()
	for name, slot := range w.l.inputs {
		if !jsonv.IsUndefined(f.in[slot]) {
			values.Set(name, f.in[slot])
		}
	}
	if !inputValuesValid(schema, values) {
		return execErr("workflow_input_schema_failed")
	}
	return nil
}

func (x *executor) invoke(workflowID string, supplied *jsonv.Object, depth int) (*result, error) {
	if err := x.spendTransition(); err != nil {
		return nil, err
	}
	if depth >= x.sp.limits.MaxDepth {
		x.fatal = budgetErr("workflow_depth_exhausted")
		return nil, x.fatal
	}
	w := x.sp.wfs[workflowID]
	if w == nil {
		return nil, execErr("workflow_unknown_call")
	}
	in, out := w.in.get(), w.out.get()
	defer w.in.put(in)
	defer w.out.put(out)
	f := &frame{w: w, in: *in, out: *out}
	if supplied != nil {
		for i, k := range supplied.Keys {
			if slot, ok := w.l.inputs[k]; ok {
				f.in[slot] = supplied.Vals[i]
			}
		}
	}
	if err := x.validateInputs(f); err != nil {
		return nil, err
	}
	visits := map[string]int{}
	var res *result
	var err error
	if w.controlled {
		res, err = x.runControlled(f, workflowID, depth, visits)
	} else {
		res, err = x.runParallel(f, workflowID, depth, visits)
	}
	if err != nil {
		return nil, err
	}
	out2 := *res
	switch {
	case !res.ok:
		out2.outputs = jsonv.NewObject()
	default:
		if err := x.keepOutputs(f, depth); err != nil {
			return nil, err
		}
		if res.tail {
			break
		}
		if out2.outputs, err = x.selectOutputs(w.outputs, f); err != nil {
			return nil, err
		}
	}
	if err := x.chargeOutputs(out2.outputs); err != nil {
		return nil, err
	}
	return &out2, nil
}

// keepOutputs — выходы шагов корня setup, которые читают входы {kind: setup}. Пределы — как у списка шагов: сюда
// попадают и выходы вызовов и foreach, которых предел шага не видит.
func (x *executor) keepOutputs(f *frame, depth int) error {
	if depth > 0 || x.r.it.Role != "setup" {
		return nil
	}
	e, total := x.r.e, 0
	reads := setupReads(append(slices.Collect(maps.Values(e.programs)), e.teardown)...)
	x.outputs = jsonv.NewObject()
	for _, n := range f.w.nodes {
		values := jsonv.NewObject()
		for _, name := range nodeOutputs(n.n) {
			v := f.out[f.w.l.outputs[[2]string{n.id, name}]]
			if jsonv.IsUndefined(v) || !slices.Contains(reads, [2]string{n.id, name}) {
				continue
			}
			size, _ := jsonv.ByteLen(v)
			if total += size; size > stepOutputMaxBytes || total > stepOutputsMaxBytes {
				return fmt.Errorf("output %s of step %s: %d bytes, %d in all; at most %d and %d", name, n.id, size, total,
					stepOutputMaxBytes, stepOutputsMaxBytes)
			}
			values.Set(name, v)
		}
		x.outputs.Set(n.id, values)
	}
	return nil
}

// nodeOutputs — выходы узла, объявленные в плане: у foreach — собранные items.
func nodeOutputs(n *plan.Node) []string {
	switch {
	case n.Controls.Repetition.Kind == "foreach":
		return []string{"items"}
	case n.Kind == "request" && n.Request != nil:
		return objKeys(n.Request.Outputs)
	case n.Kind == "call":
		return objKeys(n.Outputs)
	}
	return nil
}

func (sp *structuredProgram) run(r *run) (Outcome, error) {
	x := &executor{r: r, sp: sp, leaves: map[string]int{}, runOnce: r.runOnceDeadline(),
		deadline: r.now().Add(time.Duration(sp.limits.MaxDurationSeconds * float64(time.Second)))}
	if !x.runOnce.IsZero() && x.runOnce.Before(x.deadline) {
		x.deadline = x.runOnce
	}
	res, err := x.invoke(sp.entry, jsonv.NewObject(), 0)
	if err != nil {
		if !isExec(err) {
			return Outcome{}, err
		}
		res = &result{failureScope: "workflow"}
	}
	o := Outcome{Outputs: x.outputs}
	switch {
	case res.ok:
		o.Outcome = "completed"
	case res.refused:
		o.Outcome = "refused"
	default:
		o.Outcome = "failed"
	}
	if !res.ok && !res.refused && res.failureScope == "workflow" {
		o.FailureScope = "business"
	} else {
		o.BreakingStep = res.breakingStep
	}
	if !res.ok && o.FailureScope == "" {
		if _, ok := sp.leafLimits[o.BreakingStep]; !ok {
			return Outcome{}, plainErr("workflow_failure_step_unbound")
		}
	}
	return o, nil
}
