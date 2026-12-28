package workflow

import (
	"crypto/rand"
	"encoding/hex"
	"math"
	"regexp"
	"strings"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
)

// htmlTextMaxBytes — HTML, который читает XPath, когда шаг не задаёт maxResponseBytes.
const htmlTextMaxBytes = 1 << 20

// requestView — что шаг отправил, как его видят выражения $request.*, $url, $method.
type requestView struct {
	url, method string
	path        *jsonv.Object
	query       *jsonv.Object
	header      *jsonv.Object
	body        any
}

// respView — ответ шага с кешем разбора тела.
type respView struct {
	resp     *Response
	body     string
	null     bool // тело не читалось (null)
	maxBytes int
	req      *requestView
	parsed   bool
	doc      any
	invalid  bool
	// tooLarge — output шага, который не влез в предел.
	tooLarge *OutputLimit
}

func (v *respView) json() (any, error) {
	if v.null || v.body == "" {
		return nil, errReadFailed
	}
	if v.maxBytes > 0 && len(v.body) > v.maxBytes {
		return nil, errReadFailed
	}
	if !v.parsed {
		v.parsed = true
		doc, err := jsonv.Parse([]byte(v.body))
		v.doc, v.invalid = doc, err != nil
	}
	if v.invalid {
		return nil, errReadFailed
	}
	return v.doc, nil
}

func (v *respView) header(name string) any {
	lower := strings.ToLower(name)
	for _, h := range v.resp.Header {
		if strings.ToLower(h.Name) == lower {
			return h.Value
		}
	}
	return jsonv.Undefined
}

var requestPartRe = regexp.MustCompile(`(?s)^\$request\.(path|query|header)\.(.+)$`)

// selectorValue — значение выражения над ответом и отправленным запросом.
func (v *respView) selectorValue(r *respSel) (any, error) {
	if r.sel != nil {
		if r.sel.kind == selXPath {
			if v.null {
				return nil, errReadFailed
			}
			limit := v.maxBytes
			if limit == 0 {
				limit = htmlTextMaxBytes
			}
			if len(v.body) > limit {
				return nil, errReadFailed
			}
			return r.sel.selectJSON(v.body)
		}
		ctx, err := v.selectorValue(&respSel{text: r.sel.ctxText})
		if err != nil {
			return nil, err
		}
		return r.sel.selectJSON(ctx)
	}
	s := r.text
	switch {
	case s == "$statusCode":
		return float64(v.resp.Status), nil
	case s == "$url":
		if v.req == nil {
			return jsonv.Undefined, nil
		}
		return v.req.url, nil
	case s == "$method":
		if v.req == nil {
			return jsonv.Undefined, nil
		}
		return v.req.method, nil
	case strings.HasPrefix(s, "$request."):
		req := v.req
		if req == nil {
			return jsonv.Undefined, nil
		}
		if s == "$request.body" || strings.HasPrefix(s, "$request.body#") {
			p := ""
			if s != "$request.body" {
				p = s[len("$request.body#"):]
			}
			if val, ok := jsonv.ResolvePointer(req.body, p); ok && !jsonv.IsUndefined(val) {
				return val, nil
			}
			return jsonv.Undefined, nil
		}
		m := requestPartRe.FindStringSubmatch(s)
		if m == nil {
			return jsonv.Undefined, nil
		}
		var o *jsonv.Object
		key := m[2]
		switch m[1] {
		case "path":
			o = req.path
		case "query":
			o = req.query
		default:
			o, key = req.header, strings.ToLower(key)
		}
		if o == nil {
			return jsonv.Undefined, nil
		}
		if val, ok := o.Get(key); ok {
			return val, nil
		}
		return jsonv.Undefined, nil
	case strings.HasPrefix(s, "$session."):
		if v.resp.Stream == nil || len(v.resp.Stream.Captured) == 0 {
			return jsonv.Undefined, nil
		}
		rest := s[len("$session."):]
		name, ptr, hasPtr := strings.Cut(rest, "#")
		val, ok := v.resp.Stream.Captured[name]
		if !ok {
			return jsonv.Undefined, nil
		}
		if hasPtr && ptr != "" {
			resolved, ok := jsonv.ResolvePointer(val, ptr)
			if !ok {
				return jsonv.Undefined, nil
			}
			return resolved, nil
		}
		return val, nil
	case strings.HasPrefix(s, "$stream."):
		return streamSelectorValue(v.resp.Stream, s)
	case strings.HasPrefix(s, "$response.header."):
		return v.header(s[len("$response.header."):]), nil
	}
	doc, err := v.json()
	if err != nil {
		return nil, err
	}
	p := ""
	if s != "$response.body" {
		const prefix = len("$response.body#")
		if len(s) > prefix {
			p = s[prefix:]
		}
	}
	if val, ok := jsonv.ResolvePointer(doc, p); ok {
		return val, nil
	}
	return jsonv.Undefined, nil
}

// scope — где вычисляется выражение: слоты итерации или кадра workflow и текущий ответ.
type scope struct {
	r        *run
	defs     *inputDefs
	l        *layout
	in       []any
	out      []any
	resp     *respView
	current  *jsonv.Object
	maxBytes int
}

func pointed(v any, e *expr, code string) (any, error) {
	if !e.hasPointer {
		return v, nil
	}
	at, ok := jsonv.ResolvePointer(v, e.pointer)
	if !ok {
		return nil, plainErr(code)
	}
	return at, nil
}

func (sc *scope) eval(e *expr) (any, error) {
	switch e.kind {
	case eLiteral:
		return e.lit, nil
	case eTemplate:
		return interpolate(e.text, func(inner string) (any, error) { return sc.eval(e.inner[inner]) }, sc.maxBytes)
	case eInput:
		if jsonv.IsUndefined(sc.in[e.slot]) {
			if err := sc.materialize(e.name); err != nil {
				return nil, err
			}
		}
		return pointed(sc.in[e.slot], e, "input_unavailable")
	case eStep, eWorkflowOut:
		v := sc.out[e.slot]
		if !e.workflow {
			if jsonv.IsUndefined(v) {
				return nil, plainErr("output_unavailable")
			}
			return pointed(v, e, "output_unavailable")
		}
		if !e.hasPointer {
			return v, nil
		}
		if at, ok := jsonv.ResolvePointer(v, e.pointer); ok {
			return at, nil
		}
		return jsonv.Undefined, nil
	case eRoom:
		room := sc.r.it.Room
		if room == nil {
			return nil, plainErr("input_unavailable")
		}
		switch e.name {
		case "id":
			return room.ID(), nil
		case "seat":
			return float64(room.Seat()), nil
		}
		// Выход шага другого места: ждём его публикации (до 60 s); провал места отменяет комнату.
		v, ok := room.Output(sc.r.ctx, e.keys[0], e.keys[1])
		if !ok {
			return nil, plainErr("room_wait")
		}
		return pointed(v, e, "output_unavailable")
	case eCurrentOut:
		var v any = jsonv.Undefined
		if sc.current != nil {
			if x, ok := sc.current.Get(e.name); ok {
				v = x
			}
		}
		if !e.hasPointer {
			return v, nil
		}
		if at, ok := jsonv.ResolvePointer(v, e.pointer); ok {
			return at, nil
		}
		return jsonv.Undefined, nil
	case eStream:
		if sc.resp == nil {
			return jsonv.Undefined, nil
		}
		return streamSelectorValue(sc.resp.resp.Stream, e.text)
	case eResponse:
		if sc.resp == nil {
			return jsonv.Undefined, nil
		}
		return sc.resp.selectorValue(&respSel{text: e.text})
	case eSelect:
		if e.ctx == nil {
			if sc.resp == nil {
				return jsonv.Undefined, nil
			}
			return sc.resp.selectorValue(&respSel{sel: e.sel})
		}
		ctx, err := sc.eval(e.ctx)
		if err != nil {
			return nil, err
		}
		return e.sel.selectJSON(ctx)
	case eArray:
		out := make([]any, len(e.items))
		for i, item := range e.items {
			v, err := sc.eval(item)
			if err != nil {
				return nil, err
			}
			out[i] = v
		}
		return out, nil
	case eObject:
		o := jsonv.NewObject()
		for i, item := range e.items {
			v, err := sc.eval(item)
			if err != nil {
				return nil, err
			}
			o.Set(e.keys[i], v)
		}
		return o, nil
	}
	return nil, plainErr("value_rejected")
}

// ---- объявленные входы ----

// inputGen — генератор входа из `inputs` программы.
type inputGen struct {
	name, kind  string
	secret      string
	data, order string
	from        string
	fromExpr    *expr
	pick        bool
	parts       []string
	partExprs   []*expr
	min, max    float64
	pad         int
	hasPad      bool
	dateFrom    float64
	dateTo      float64
	hasTo       bool
	format      string
}

// inputDefs — входы программы или workflow и схема их значений.
type inputDefs struct {
	list   []*inputGen
	byName map[string]*inputGen
	schema *jsonv.Object
}

const templateMaxChars = 256

func (sc *scope) materialize(name string) error {
	g := sc.defs.byName[name]
	if g == nil {
		return plainErr("input_unavailable")
	}
	v, err := sc.generate(g)
	if err != nil {
		return err
	}
	if jsonv.IsUndefined(v) {
		return plainErr("input_unavailable")
	}
	if sc.defs.schema != nil {
		props, _ := sc.defs.schema.Get("properties")
		prop := any(jsonv.NewObject())
		if po, ok := props.(*jsonv.Object); ok {
			if p, ok := po.Get(name); ok {
				prop = p
			}
		}
		defs, ok := sc.defs.schema.Get("$defs")
		if !ok {
			defs = jsonv.NewObject()
		}
		schema := &jsonv.Object{Keys: []string{"type", "$defs", "properties"},
			Vals: []any{"object", defs, &jsonv.Object{Keys: []string{name}, Vals: []any{prop}}}}
		if !inputValuesValid(schema, &jsonv.Object{Keys: []string{name}, Vals: []any{v}}) {
			return execErr("workflow_input_schema_failed")
		}
	}
	sc.in[sc.l.inputs[name]] = v
	return nil
}

func (sc *scope) generate(g *inputGen) (any, error) {
	r := sc.r
	switch g.kind {
	case "iteration":
		if r.it.runOnce() {
			return float64(0), nil
		}
		return float64(r.it.Iteration), nil
	case "uuid":
		var b [16]byte
		_, _ = rand.Read(b[:])
		b[6] = b[6]&0x0f | 0x40
		b[8] = b[8]&0x3f | 0x80
		h := hex.EncodeToString(b[:])
		return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:], nil
	case "random":
		v := g.min + math.Floor(r.rand()*(g.max-g.min+1))
		if !g.hasPad {
			return v, nil
		}
		s := jsonv.FormatNumber(v)
		for jsonv.UTF16Len(s) < g.pad {
			s = "0" + s
		}
		return s, nil
	case "date":
		to := g.dateFrom
		if g.hasTo {
			to = g.dateTo
		}
		days := g.dateFrom + math.Floor(r.rand()*(to-g.dateFrom+1))
		at := r.now().Add(time.Duration(days*86400) * time.Second).UTC()
		switch g.format {
		case "unix":
			return float64(at.Unix()), nil
		case "unix_ms":
			return float64(at.UnixMilli()), nil
		case "datetime":
			return at.Format("2006-01-02T15:04:05") + "Z", nil
		}
		return at.Format("2006-01-02"), nil
	case "secret":
		env, ok := r.e.plan.InputSecretEnvironment[g.secret]
		if !ok || !secretSlotRe.MatchString(env) {
			return nil, plainErr("input_unavailable")
		}
		v, ok := r.e.opts.Secrets[env]
		if !ok {
			return jsonv.Undefined, nil
		}
		return v, nil
	case "row":
		rows := r.e.data[g.data]
		if len(rows) == 0 {
			return nil, plainErr("input_unavailable")
		}
		var i int64
		if g.order == "sequential" {
			if !r.it.runOnce() {
				i = r.it.IterationInInstance % int64(len(rows))
			}
		} else {
			i = int64(math.Floor(r.rand() * float64(len(rows))))
		}
		return rows[i], nil
	case "setup":
		v := r.setupOutput(g.from)
		if jsonv.IsUndefined(v) {
			return nil, plainErr("input_unavailable")
		}
		if !g.pick {
			return v, nil
		}
		a, ok := v.([]any)
		if !ok || len(a) == 0 {
			return nil, plainErr("pick_empty")
		}
		return a[int(math.Floor(r.rand()*float64(len(a))))], nil
	case "pick":
		v, err := sc.eval(g.fromExpr)
		if err != nil {
			return nil, err
		}
		a, ok := v.([]any)
		if !ok || len(a) == 0 {
			return nil, plainErr("pick_empty")
		}
		return a[int(math.Floor(r.rand()*float64(len(a))))], nil
	case "template":
		var b strings.Builder
		for i, part := range g.parts {
			if g.partExprs[i] == nil {
				b.WriteString(part)
				continue
			}
			v, err := sc.eval(g.partExprs[i])
			if err != nil {
				return nil, err
			}
			b.WriteString(jsonv.JSString(v))
		}
		if jsonv.UTF16Len(b.String()) > templateMaxChars {
			return nil, plainErr("value_rejected")
		}
		return b.String(), nil
	}
	return nil, plainErr("input_unavailable")
}

var secretSlotRe = regexp.MustCompile(`^CAPACITYLAB_SECRET_\d+$`)
