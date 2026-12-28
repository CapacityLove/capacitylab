// Package workflow — интерпретатор программы workflow плана `capacitylab.load-plan/1`: одна
// итерация против подменяемого Sender (настоящий HTTP — internal/httpc, в корпусе — заготовленные
// ответы). Семантика сверяется общим корпусом testdata/golden.
//
// При загрузке плана все входы, выходы шагов и выходы вызванных workflow раскладываются по слотам
// (openspec/changes/archive/2026-12-13-own-generator, «Программа workflow»): состояние итерации — массив из
// sync.Pool, выражение — уже номер слота, опечатка в имени отклоняет план до первого запроса.
package workflow

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"math/rand/v2"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
	"capacitylab.dev/engine/internal/media"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/session"
)

// Header — заголовок или cookie: имя и значение, порядок сохраняется.
type Header struct{ Name, Value string }

// Request — запрос шага к цели.
type Request struct {
	Method    string
	URL       string
	Header    []Header
	Cookies   []Header
	Body      []byte
	HasBody   bool
	Timeout   time.Duration // 0 — шаг таймаута не задаёт
	ReadBody  bool          // интерпретатор читает тело ответа
	Operation string
	Step      string
	// Stream — шаг-поток (SSE или NDJSON); StreamHold — hold ленты (поток закрывается тогда, это не провал).
	Stream           bool
	StreamHold       time.Duration
	StreamSpec       *session.StreamSpec
	StreamEnv        session.Env
	ExpectedStatuses map[int]bool
	BaseURL          string
	OnHeaders        func(http.Header)
	CookiesFor       func(*url.URL) []*http.Cookie
	// Websocket — сессия WebSocket шага; тело — JSON-массив её сообщений; WebsocketEnv — значения итерации и место.
	Websocket    *session.Spec
	WebsocketEnv session.Env
}

// Response — ответ цели. Status 0 — ответа нет (TimedOut — по таймауту).
type Response struct {
	Status   int
	Header   []Header
	Body     []byte
	TimedOut bool
	Duration time.Duration
	// BytesIn — прочитано байт тела ответа (до лимита).
	BytesIn int64
	// Stream и Websocket — итог потока или сессии у таких шагов.
	Stream    *session.StreamResult
	Websocket *session.WSResult
	// Voice — итог голосового шага (voice-agents): реплики и медиа.
	Voice *media.VoiceResult
	// NonRetryable — транспортный отказ класса CertError/запрещённого адреса: повтор уткнётся в тот же отказ.
	NonRetryable bool
}

// End — как закончился поток или сессия; "" — обычный запрос.
func (r *Response) End() string {
	switch {
	case r.Stream != nil:
		return r.Stream.End
	case r.Websocket != nil:
		return r.Websocket.End
	}
	return ""
}

// Sender отправляет запрос; ошибка — запрос не состоялся вовсе (шаг провален без учёта).
type Sender interface {
	Send(ctx context.Context, req *Request) (*Response, error)
}

// Record — учёт одного запроса: провал с классом или объявленный отказ.
type Record struct {
	Operation string
	Step      string
	Failed    bool
	Reason    string
	Refused   bool
	Response  *Response
	// OutputLimit — шаг провален, потому что его output больше предела; nil — не из-за этого.
	OutputLimit *OutputLimit
}

// OutputLimit — output шага больше предела: сколько байт вышло и сколько можно.
type OutputLimit struct {
	Step   string
	Output string
	Bytes  int
	Limit  int
}

// Recorder принимает учёт запросов итерации.
type Recorder interface {
	Record(Record)
}

// Iteration — одна итерация: номер, ступень, трасса и зависимости.
type Iteration struct {
	Iteration           int64 // номер во всём прогоне (вход iteration)
	IterationInInstance int64 // номер по всему прогону, части не пересекаются (row sequential)
	Phase               string
	Role                string // "", "setup" или "teardown"
	TraceID             string
	TraceSeed           string
	// Unsampled — флаг sampled в traceparent снят (доля propagateSampled телеметрии); по умолчанию стоит.
	Unsampled    bool
	SetupOutputs map[string]map[string]any
	Sender       Sender
	Recorder     Recorder
	Now          func() time.Time
	Sleep        func(ctx context.Context, d time.Duration) error
	Rand         *rand.Rand
	// Deadline — срок setup и teardown; нулевой — одна минута от начала.
	Deadline time.Time
	// Room — комната участника (rooms LOAD/); nil — итерация без комнаты.
	Room Room
	// IterationKey — ключ итерации для детерминированной выборки пауз/джиттера (тик, пользователь/итерация, once).
	IterationKey string
	// ShiftIntended сдвигает intended первого plain-list запроса на pause.before ; beforeSeconds структурного шага его не меняет.
	ShiftIntended func(time.Duration)
	// Voice открывает голосовую сессию шага (voice-agents) и выполняет сценарий реплик.
	Voice func(ctx context.Context, step string, call *media.VoiceCall) media.VoiceResult
}

// Room — комната итерации (load-rooms): общий id, место участника, выходы шагов одного места и барьеры.
type Room interface {
	ID() string
	Seat() int
	// Output ждёт выход шага step, опубликованный его местом (до 60 s); false — не дождался или комната отменена.
	Output(ctx context.Context, step, name string) (any, bool)
	Publish(step string, outputs *jsonv.Object)
	Barrier(name string) <-chan struct{}
}

func (it *Iteration) runOnce() bool { return it.Role != "" }

// Outcome — исход итерации; Outputs — выходы шагов: setup отдаёт их нагрузке.
type Outcome struct {
	Outcome      string
	BreakingStep string
	FailureScope string
	Outputs      *jsonv.Object
}

// Options — то, что известно о прогоне при загрузке.
type Options struct {
	LoadRunID string
	Secrets   map[string]string // CAPACITYLAB_SECRET_n → значение
}

// Engine — загруженный план.
type Engine struct {
	plan     *plan.Plan
	opts     Options
	data     map[string][]any
	ops      map[string]*opTemplate
	targets  map[string]*url.URL // разобранные origin целей
	programs map[string]*Program
	setup    *Program
	teardown *Program
	// partKey — идентичность части/машины плана в засеве детерминированной выборки (executionSegment).
	partKey string
}

// Program — скомпилированная бизнес-операция одного сценария.
type Program struct {
	e            *Engine
	id           string
	deploymentID string
	defaultPhase string
	secretInputs bool
	simple       *simpleProgram
	structured   *structuredProgram
}

// Load компилирует план: раскладка слотов, разбор выражений и селекторов, шаблоны запросов.
// В тексте ошибки значения секретов заменены на [redacted].
func Load(p *plan.Plan, opts Options) (*Engine, error) {
	e, err := load(p, opts)
	return e, redact(err, opts.Secrets)
}

// redact убирает значения секретов из текста ошибки.
func redact(err error, secrets map[string]string) error {
	if err == nil {
		return nil
	}
	text := err.Error()
	for _, s := range secrets {
		if s != "" && strings.Contains(text, s) {
			text = strings.ReplaceAll(text, s, "[redacted]")
		}
	}
	if text == err.Error() {
		return err
	}
	return errors.New(text)
}

func load(p *plan.Plan, opts Options) (*Engine, error) {
	partKey := p.ExecutionSegment + "@" + p.ExecutionSegmentSequence
	if p.ExecutionSegment == "" && p.ExecutionSegmentSequence == "" {
		partKey = "whole"
	}
	e := &Engine{plan: p, opts: opts, data: map[string][]any{},
		ops: map[string]*opTemplate{}, targets: map[string]*url.URL{}, programs: map[string]*Program{}, partKey: partKey}
	for _, id := range sortedKeys(p.Targets) {
		u, err := parseTarget(id, p.Targets[id])
		if err != nil {
			return nil, err
		}
		e.targets[id] = u
	}
	for name, rows := range p.Data {
		for _, row := range rows {
			e.data[name] = append(e.data[name], row.V)
		}
	}
	for i := range p.Operations {
		op := &p.Operations[i]
		t, err := e.template(op)
		if err != nil {
			return nil, err
		}
		e.ops[op.ID] = t
	}
	var setupOutputs map[string]map[string]bool
	if p.Setup != nil {
		setupOutputs = map[string]map[string]bool{}
		declare := func(step string, names []string) {
			setupOutputs[step] = map[string]bool{}
			for _, k := range names {
				setupOutputs[step][k] = true
			}
		}
		if program := p.Setup.Program.Program; program != nil {
			for _, n := range program.Workflows[program.Entry].Steps {
				declare(n.ID(), nodeOutputs(&n))
			}
		} else {
			for _, s := range p.Setup.Program.Steps {
				declare(s.StepID, objKeys(s.Outputs))
			}
		}
	}
	compile := func(id, deployment, phase string, pr *plan.Program) (*Program, error) {
		prog := &Program{e: e, id: id, deploymentID: deployment, defaultPhase: phase}
		var err error
		if pr.Program != nil {
			prog.structured, err = e.compileStructured(id, pr, setupOutputs)
		} else {
			prog.simple, err = e.compileSimple(id, pr, setupOutputs)
		}
		if err != nil {
			return nil, err
		}
		prog.secretInputs = hasSecretInputs(pr)
		return prog, nil
	}
	for i := range p.Workflows {
		w := &p.Workflows[i]
		phase := ""
		if len(w.Phases) > 0 {
			phase = w.Phases[0].ID
		}
		prog, err := compile("workflow "+w.ID, w.DeploymentID, phase, &w.Program)
		if err != nil {
			return nil, err
		}
		if w.Connections == "per-iteration" {
			for _, sr := range prog.requests() {
				if sr.streamSpec != nil && sr.streamSpec.Transport == "h2-multiplex" {
					return nil, fmt.Errorf("workflow %s step %s: transport h2-multiplex cannot be used with connections: per-iteration", w.ID, sr.step.StepID)
				}
			}
		}
		e.programs[w.ID] = prog
	}
	var err error
	if p.Setup != nil {
		if e.setup, err = compile("setup", p.Setup.DeploymentID, "setup", &p.Setup.Program); err != nil {
			return nil, err
		}
	}
	if p.Teardown != nil {
		if e.teardown, err = compile("teardown", p.Teardown.DeploymentID, "teardown", &p.Teardown.Program); err != nil {
			return nil, err
		}
	}
	return e, nil
}

// Scenario — программа workflow смеси или фона.
func (e *Engine) Scenario(id string) *Program { return e.programs[id] }

// setupReads — какие выходы setup читают входы {kind: setup} этих программ: шаг и имя.
func setupReads(programs ...*Program) [][2]string {
	var out [][2]string
	for _, p := range programs {
		if p == nil {
			continue
		}
		var defs []*inputDefs
		if p.simple != nil {
			defs = append(defs, p.simple.defs)
		} else {
			for _, w := range p.structured.wfs {
				defs = append(defs, w.defs)
			}
		}
		for _, d := range defs {
			for _, g := range d.list {
				if m := setupRefRe.FindStringSubmatch(g.from); g.kind == "setup" && m != nil {
					out = append(out, [2]string{m[1], m[2]})
				}
			}
		}
	}
	return out
}

// MissingSetupOutput — выход setup, который читает нагрузка, а setup не отдал: его шаг пропущен (`end`, `goto`).
func (e *Engine) MissingSetupOutput(o Outcome) string {
	for _, read := range setupReads(slices.Collect(maps.Values(e.programs))...) {
		if o.Outputs != nil {
			step, _ := o.Outputs.Get(read[0])
			if values, ok := step.(*jsonv.Object); ok {
				if _, ok := values.Get(read[1]); ok {
					continue
				}
			}
		}
		return "$steps." + read[0] + ".outputs." + read[1]
	}
	return ""
}

// Setup — программа setup или nil.
func (e *Engine) Setup() *Program { return e.setup }

// Teardown — программа teardown или nil.
func (e *Engine) Teardown() *Program { return e.teardown }

// requests — шаги-запросы простой или структурной программы.
func (p *Program) requests() []*stepRequest {
	if p == nil {
		return nil
	}
	if p.simple != nil {
		return p.simple.steps
	}
	if p.structured == nil {
		return nil
	}
	var out []*stepRequest
	for _, id := range sortedKeys(p.structured.wfs) {
		for _, n := range p.structured.wfs[id].nodes {
			if n.req != nil {
				out = append(out, n.req)
			}
		}
	}
	return out
}

// StreamReplyOps — операции двухканальных потоковых шагов программы (с commands[].reply).
func (p *Program) StreamReplyOps() map[string]bool {
	var out map[string]bool
	for _, sr := range p.requests() {
		if sr.streamSpec != nil && sr.streamSpec.HasCommandReply() {
			if out == nil {
				out = map[string]bool{}
			}
			out[sr.step.OperationID] = true
		}
	}
	return out
}

func hasSecretInputs(pr *plan.Program) bool {
	secret := func(inputs *jsonv.Object) bool {
		if inputs == nil {
			return false
		}
		for _, v := range inputs.Vals {
			if o, ok := v.(*jsonv.Object); ok {
				if k, _ := o.Get("kind"); k == "secret" {
					return true
				}
			}
		}
		return false
	}
	if secret(pr.Inputs.Object()) {
		return true
	}
	if pr.Program != nil {
		for _, w := range pr.Program.Workflows {
			if secret(w.Inputs.Object()) {
				return true
			}
		}
	}
	return false
}

// parseInputs разбирает генераторы входов и проверяет их ссылки.
func parseInputs(where string, inputs *jsonv.Object, schema *jsonv.Object, l *layout,
	setupOutputs map[string]map[string]bool, workflowMode bool) (*inputDefs, func() error) {
	defs := &inputDefs{byName: map[string]*inputGen{}, schema: schema}
	if inputs != nil {
		for i, name := range inputs.Keys {
			o, _ := inputs.Vals[i].(*jsonv.Object)
			g := &inputGen{name: name}
			if o != nil {
				str := func(k string) string { v, _ := o.Get(k); s, _ := v.(string); return s }
				num := func(k string) (float64, bool) { v, ok := o.Get(k); f, ok2 := v.(float64); return f, ok && ok2 }
				g.kind, g.secret, g.data, g.order, g.from, g.format = str("kind"), str("name"), str("data"), str("order"), str("from"), str("format")
				if p, _ := o.Get("pick"); p == true {
					g.pick = true
				}
				g.min, _ = num("min")
				g.max, _ = num("max")
				if pad, ok := num("pad"); ok {
					g.pad, g.hasPad = int(pad), true
				}
				if g.kind == "date" {
					g.dateFrom, _ = num("from")
					g.dateTo, g.hasTo = num("to")
				}
				if parts, ok := o.Get("parts"); ok {
					for _, part := range parts.([]any) {
						s, _ := part.(string)
						g.parts = append(g.parts, s)
					}
				}
			}
			defs.list = append(defs.list, g)
			defs.byName[name] = g
			l.addInput(name)
		}
	}
	// Ссылки входов проверяются, когда раскладка уже полная.
	check := func() error {
		c := &compiler{l: l, where: where, workflow: workflowMode}
		for _, g := range defs.list {
			c.where = fmt.Sprintf("%s input %s", where, g.name)
			switch g.kind {
			case "pick":
				e, err := c.value(g.from)
				if err != nil {
					return err
				}
				g.fromExpr = e
			case "template":
				g.partExprs = make([]*expr, len(g.parts))
				for i, part := range g.parts {
					if strings.HasPrefix(part, "$") {
						e, err := c.value(part)
						if err != nil {
							return err
						}
						g.partExprs[i] = e
					}
				}
			case "setup":
				m := setupRefRe.FindStringSubmatch(g.from)
				if m != nil && setupOutputs != nil && !setupOutputs[m[1]][m[2]] {
					return c.fail("%s: setup declares no output %q of step %q", g.from, m[2], m[1])
				}
			}
		}
		return nil
	}
	return defs, check
}

// ---- исполнение ----

// run — состояние одной корневой итерации.
type run struct {
	e     *Engine
	prog  *Program
	it    *Iteration
	ctx   context.Context
	jar   *jar
	mu    sync.Mutex // как однопоточный JS: параллельные шаги идут одновременно только в Send и паузах
	rng   *rand.Rand
	phase string
	sent  bool // запрос итерации уже уходил
}

func (r *run) now() time.Time {
	if r.it.Now != nil {
		return r.it.Now()
	}
	return time.Now()
}

func (r *run) rand() float64 {
	if r.rng == nil {
		r.rng = rand.New(rand.NewPCG(rand.Uint64(), rand.Uint64()))
	}
	return r.rng.Float64()
}

func (r *run) sleep(d time.Duration) error {
	if d <= 0 {
		return nil
	}
	r.mu.Unlock()
	defer r.mu.Lock()
	if r.it.Sleep != nil {
		return r.it.Sleep(r.ctx, d)
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-r.ctx.Done():
		return r.ctx.Err()
	}
}

func (r *run) setupOutput(from string) any {
	m := setupRefRe.FindStringSubmatch(from)
	if m == nil || r.it.SetupOutputs == nil {
		return jsonv.Undefined
	}
	v, ok := r.it.SetupOutputs[m[1]][m[2]]
	if !ok {
		return jsonv.Undefined
	}
	return v
}

func (r *run) record(rec Record) {
	if r.it.Recorder != nil {
		r.it.Recorder.Record(rec)
	}
}

// Run исполняет одну итерацию программы. Ошибка — итерация оборвалась исключением, как у харнесса
// (исход тогда не засчитывается).
func (p *Program) Run(ctx context.Context, it *Iteration) (Outcome, error) {
	r := &run{e: p.e, prog: p, it: it, ctx: ctx, jar: newJar(), rng: it.Rand, phase: it.Phase}
	if r.phase == "" {
		r.phase = p.defaultPhase
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	var o Outcome
	var err error
	if p.structured != nil {
		o, err = p.structured.run(r)
	} else {
		o, err = p.simple.run(r)
	}
	return o, redact(err, p.e.opts.Secrets)
}

// slots — пул массивов слотов одной раскладки.
type slots struct {
	size int
	pool sync.Pool
}

func newSlots(size int) *slots {
	s := &slots{size: size}
	s.pool.New = func() any { v := make([]any, size); return &v }
	return s
}

func (s *slots) get() *[]any {
	v := s.pool.Get().(*[]any)
	for i := range *v {
		(*v)[i] = jsonv.Undefined
	}
	return v
}

func (s *slots) put(v *[]any) {
	for i := range *v {
		(*v)[i] = nil
	}
	s.pool.Put(v)
}

// jar — cookie итерации поверх net/http/cookiejar: Path, Domain, Max-Age и
// Expires соблюдаются, удалённая cookie больше не уходит. Защищён мьютексом для commands[].send.
type jar struct {
	mu sync.Mutex
	j  *cookiejar.Jar
}

func newJar() *jar {
	j, _ := cookiejar.New(nil)
	return &jar{j: j}
}

func (j *jar) cookiesFor(raw string) []Header {
	u, err := url.Parse(raw)
	if err != nil {
		return nil
	}
	j.mu.Lock()
	cookies := j.j.Cookies(u)
	j.mu.Unlock()
	var out []Header
	for _, c := range cookies {
		out = append(out, Header{c.Name, c.Value})
	}
	return out
}

func (j *jar) cookiesForURL(u *url.URL) []*http.Cookie {
	if u == nil {
		return nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.j.Cookies(u)
}

func (j *jar) keep(raw string, headers []Header) {
	h := http.Header{}
	for _, x := range headers {
		if strings.EqualFold(x.Name, "set-cookie") {
			h.Add("Set-Cookie", x.Value)
		}
	}
	j.keepHeader(raw, h)
}

func (j *jar) keepHeader(raw string, h http.Header) {
	u, err := url.Parse(raw)
	if err != nil {
		return
	}
	if cookies := (&http.Response{Header: h}).Cookies(); len(cookies) > 0 {
		j.mu.Lock()
		j.j.SetCookies(u, cookies)
		j.mu.Unlock()
	}
}

// bytes — байты `name=value; ` cookie, которые уйдут на адрес.
func (j *jar) bytes(raw string) int {
	n := 0
	for _, c := range j.cookiesFor(raw) {
		n += len(c.Name) + len(c.Value) + 3
	}
	return n
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
