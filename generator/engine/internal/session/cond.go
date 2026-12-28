package session

import (
	"hash/fnv"
	"math"
	"math/rand/v2"
	"strings"

	"capacitylab.dev/engine/internal/jsonv"
)

// Condition — одно условие на входящее сообщение: событие SSE, текст, значение по указателю (equals, in, present)
// или переменная сессии.
type Condition struct {
	Event             string
	Contains, Exactly *string
	Pointer           string
	HasPointer        bool
	Session           string
	Equals            any
	In                []any
	HasIn             bool
	Present           *bool
}

// Match — условия, которые все должны выполняться; пустой — нет условия.
type Match []Condition

// Frame — входящее сообщение: текст, уже разобранный JSON потока (HasDoc) или кадр protobuf (Decoded).
type Frame struct {
	Event   string
	Text    string
	Doc     any
	HasDoc  bool
	Decoded bool
	records []any
	parsed  bool
}

// docs — JSON сообщения для указателей: раскодированный кадр, заранее разобранный JSON потока или записи текста
// (SignalR кончает каждую \x1e, Centrifugo разделяет JSON переводом строки).
func (f *Frame) docs() []any {
	if f.Decoded || f.HasDoc {
		if f.Doc == nil {
			return nil
		}
		return []any{f.Doc}
	}
	if !f.parsed {
		f.parsed = true
		for _, r := range strings.FieldsFunc(f.Text, func(r rune) bool { return r == '\n' || r == '\x1e' }) {
			if v, err := jsonv.Parse([]byte(strings.TrimSpace(r))); err == nil {
				f.records = append(f.records, v)
			}
		}
	}
	return f.records
}

func (f *Frame) resolve(pointer string) (any, bool) {
	for _, d := range f.docs() {
		if v, ok := jsonv.ResolvePointer(d, pointer); ok {
			return v, true
		}
	}
	return nil, false
}

// state — переменные сессии и значения уровня итерации.
type state struct {
	vars   map[string]any
	values map[string]any
}

// lookupRef — поиск ссылки `$session.<name>` или ссылки уровня итерации; isRef=false означает литерал.
func (st *state) lookupRef(s string) (any, bool, bool) {
	if name, isVar := strings.CutPrefix(s, "$session."); isVar {
		x, found := st.vars[name]
		return x, found, true
	}
	if IterationRef(s) {
		x, found := st.values[s]
		return x, found && !jsonv.IsUndefined(x), true
	}
	return nil, false, false
}

// lookup — значение ссылки: `$session.<name>` из переменных, ссылка уровня итерации — из готовых значений;
// иначе литерал. false — переменной (ещё) нет или значение не вычислилось.
func (st *state) lookup(v any) (any, bool) {
	s, ok := v.(string)
	if !ok {
		return v, true
	}
	if x, found, isRef := st.lookupRef(s); isRef {
		return x, found
	}
	return s, true
}

// equal — равенство значений; 64-битное поле (десятичная строка) равно числу с той же записью.
func equal(found, want any) bool {
	if jsonv.Equal(found, want) {
		return true
	}
	switch f := found.(type) {
	case string:
		if w, ok := want.(float64); ok {
			return f == jsonv.FormatNumber(w)
		}
	case float64:
		if w, ok := want.(string); ok {
			return jsonv.FormatNumber(f) == w
		}
	}
	return false
}

func (st *state) is(found, want any) bool {
	w, ok := st.lookup(want)
	return ok && equal(found, w)
}

func (st *state) holds(c *Condition, f *Frame) bool {
	switch {
	case c.Event != "":
		return f.Event == c.Event
	case c.Contains != nil:
		return !f.Decoded && strings.Contains(f.Text, *c.Contains)
	case c.Exactly != nil:
		if f.Decoded {
			return false
		}
		if f.Text == *c.Exactly {
			return true
		}
		for _, r := range strings.FieldsFunc(f.Text, func(r rune) bool { return r == '\n' || r == '\x1e' }) {
			if r == *c.Exactly {
				return true
			}
		}
		return false
	}
	if c.HasPointer {
		if c.Present != nil {
			_, ok := f.resolve(c.Pointer)
			return ok == *c.Present
		}
		for _, d := range f.docs() {
			if v, present := jsonv.ResolvePointer(d, c.Pointer); present && st.want(v, c) {
				return true
			}
		}
		return false
	}
	found, ok := st.vars[c.Session]
	if !ok {
		return false
	}
	return st.want(found, c)
}

func (st *state) want(found any, c *Condition) bool {
	if !c.HasIn {
		return st.is(found, c.Equals)
	}
	for _, w := range c.In {
		if st.is(found, w) {
			return true
		}
	}
	return false
}

func (st *state) matches(m Match, f *Frame) bool {
	if len(m) == 0 {
		return false
	}
	for i := range m {
		if !st.holds(&m[i], f) {
			return false
		}
	}
	return true
}

// capture кладёт значения по указателям (или "$data" для сырого текста события) подходящего сообщения в переменные;
// указатель, которого нет, переменную не трогает. Новых имён — не больше MaxVariables, значение — не больше MaxVariableBytes.
func (st *state) capture(c *Capture, f *Frame) {
	if len(c.When) > 0 && !st.matches(c.When, f) {
		return
	}
	for _, set := range c.Set {
		if c.OnFirst {
			if _, exists := st.vars[set[0]]; exists {
				continue
			}
		}
		var v any
		var ok bool
		if set[1] == "$data" {
			v, ok = f.Text, true
		} else {
			v, ok = f.resolve(set[1])
		}
		if !ok {
			continue
		}
		if size, _ := jsonv.ByteLen(v); size > MaxVariableBytes {
			continue
		}
		if _, known := st.vars[set[0]]; !known && len(st.vars) >= MaxVariables {
			continue
		}
		st.vars[set[0]] = v
	}
}

// render — шаблон ответа в момент совпадения: `$session`, `$message#/<pointer>` и ссылки уровня итерации
// подставляются, узлы {"$random": …} остаются до отправки (их `seed` вычисляется сейчас). false — значение не
// вычислилось (ответ пропускается).
func (st *state) render(t any, f *Frame) (any, bool) {
	switch v := t.(type) {
	case string:
		if pointer, isMsg := strings.CutPrefix(v, "$message#"); isMsg {
			if f == nil {
				return nil, false
			}
			return f.resolve(pointer)
		}
		return st.lookup(v)
	case []any:
		out := make([]any, len(v))
		for i, x := range v {
			r, ok := st.render(x, f)
			if !ok {
				return nil, false
			}
			out[i] = r
		}
		return out, true
	case *jsonv.Object:
		out := jsonv.NewObject()
		for _, k := range v.Keys {
			x, _ := v.Get(k)
			if k == "$random" {
				if ro, ok := x.(*jsonv.Object); ok {
					seed, _ := ro.Get("seed")
					if seed != nil {
						r, ok := st.render(seed, f)
						if !ok {
							return nil, false
						}
						cp := jsonv.NewObject()
						for _, rk := range ro.Keys {
							rv, _ := ro.Get(rk)
							cp.Set(rk, rv)
						}
						cp.Set("seed", r)
						x = cp
					}
				}
				out.Set(k, x)
				continue
			}
			r, ok := st.render(x, f)
			if !ok {
				return nil, false
			}
			out.Set(k, r)
		}
		return out, true
	}
	return t, true
}

// draw заменяет узлы {"$random": {min, max, seed?}} числом в момент отправки: без seed — случайно, с seed —
// детерминированно от его значений (одно число у всех участников комнаты с тем же seed).
func draw(t any) (any, bool) {
	switch v := t.(type) {
	case []any:
		out := make([]any, len(v))
		for i, x := range v {
			r, ok := draw(x)
			if !ok {
				return nil, false
			}
			out[i] = r
		}
		return out, true
	case *jsonv.Object:
		if x, ok := v.Get("$random"); ok && v.Len() == 1 {
			ro, _ := x.(*jsonv.Object)
			if ro == nil {
				return nil, false
			}
			lo, _ := ro.Get("min")
			hi, _ := ro.Get("max")
			minV, okMin := lo.(float64)
			maxV, okMax := hi.(float64)
			if !okMin || !okMax || maxV < minV || minV != math.Trunc(minV) || maxV != math.Trunc(maxV) {
				return nil, false
			}
			span := uint64(maxV-minV) + 1
			if seed, ok := ro.Get("seed"); ok && seed != nil {
				h := fnv.New64a()
				h.Write([]byte(jsonv.MustStringify(seed)))
				return minV + float64(h.Sum64()%span), true
			}
			return minV + float64(rand.Uint64N(span)), true
		}
		out := jsonv.NewObject()
		for _, k := range v.Keys {
			x, _ := v.Get(k)
			r, ok := draw(x)
			if !ok {
				return nil, false
			}
			out.Set(k, r)
		}
		return out, true
	}
	return t, true
}
