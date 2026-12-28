package jsonpath

import (
	"regexp"
	"strings"
	"sync"
	"unicode/utf8"

	"capacitylab.dev/engine/internal/jsonv"
)

type evaluator struct {
	root  any
	nodes int
	err   error
}

// Select — значения узлов, которые выбирает запрос, в порядке RFC 9535.
func (q *Query) Select(doc any) ([]any, error) {
	ev := &evaluator{root: doc}
	out := ev.query(q.q, doc)
	if ev.err != nil {
		return nil, ev.err
	}
	if len(out) > MaxResults {
		return nil, ErrBudget
	}
	return out, nil
}

func (ev *evaluator) count(n int) bool {
	ev.nodes += n
	if ev.nodes > MaxNodes {
		ev.err = ErrBudget
		return false
	}
	return true
}

func (ev *evaluator) query(q *query, cur any) []any {
	start := cur
	if q.absolute {
		start = ev.root
	}
	nodes := []any{start}
	for _, seg := range q.segs {
		var next []any
		for _, n := range nodes {
			if seg.descendant {
				ev.descend(n, seg.sels, &next, 0)
			} else {
				for _, s := range seg.sels {
					ev.apply(s, n, &next)
				}
			}
			if ev.err != nil {
				return nil
			}
		}
		nodes = next
	}
	return nodes
}

func (ev *evaluator) descend(n any, sels []selector, out *[]any, depth int) {
	if depth > MaxDepth {
		ev.err = ErrBudget
		return
	}
	for _, s := range sels {
		ev.apply(s, n, out)
	}
	switch t := n.(type) {
	case []any:
		for _, c := range t {
			ev.descend(c, sels, out, depth+1)
		}
	case *jsonv.Object:
		for _, c := range t.Vals {
			ev.descend(c, sels, out, depth+1)
		}
	}
}

func (ev *evaluator) apply(s selector, n any, out *[]any) {
	if ev.err != nil {
		return
	}
	switch s.kind {
	case selName:
		if o, ok := n.(*jsonv.Object); ok {
			if v, ok := o.Get(s.name); ok {
				*out = append(*out, v)
			}
		}
	case selWildcard:
		switch t := n.(type) {
		case []any:
			if ev.count(len(t)) {
				*out = append(*out, t...)
			}
		case *jsonv.Object:
			if ev.count(len(t.Vals)) {
				*out = append(*out, t.Vals...)
			}
		}
	case selIndex:
		if a, ok := n.([]any); ok {
			i := s.index
			if i < 0 {
				i += int64(len(a))
			}
			if i >= 0 && i < int64(len(a)) {
				*out = append(*out, a[i])
			}
		}
	case selSlice:
		a, ok := n.([]any)
		if !ok {
			return
		}
		step := int64(1)
		if s.hasStep {
			step = s.step
		}
		if step == 0 {
			return
		}
		l := int64(len(a))
		norm := func(i int64) int64 {
			if i < 0 {
				return i + l
			}
			return i
		}
		var lower, upper int64
		if step > 0 {
			st, en := int64(0), l
			if s.hasStart {
				st = norm(s.start)
			}
			if s.hasEnd {
				en = norm(s.end)
			}
			lower, upper = min(max(st, 0), l), min(max(en, 0), l)
			for i := lower; i < upper; i += step {
				*out = append(*out, a[i])
			}
		} else {
			st, en := l-1, -l-1
			if s.hasStart {
				st = norm(s.start)
			}
			if s.hasEnd {
				en = norm(s.end)
			}
			upper, lower = min(max(st, -1), l-1), min(max(en, -1), l-1)
			for i := upper; lower < i; i += step {
				*out = append(*out, a[i])
			}
		}
	case selFilter:
		switch t := n.(type) {
		case []any:
			ev.count(len(t))
			for _, c := range t {
				if ev.test(s.filter, c) {
					*out = append(*out, c)
				}
			}
		case *jsonv.Object:
			ev.count(len(t.Vals))
			for _, c := range t.Vals {
				if ev.test(s.filter, c) {
					*out = append(*out, c)
				}
			}
		}
	}
}

func (ev *evaluator) test(e expr, cur any) bool {
	switch e.kind {
	case exOr:
		for _, s := range e.subs {
			if ev.test(s, cur) {
				return true
			}
		}
		return false
	case exAnd:
		for _, s := range e.subs {
			if !ev.test(s, cur) {
				return false
			}
		}
		return true
	case exNot:
		return !ev.test(e.subs[0], cur)
	case exTestQuery:
		return len(ev.query(e.query, cur)) > 0
	case exTestFunc:
		v, _ := ev.call(e.fn, cur)
		b, _ := v.(bool)
		return b
	case exCompare:
		l, lok := ev.comparable(e.left, cur)
		r, rok := ev.comparable(e.right, cur)
		switch e.op {
		case "==":
			return equal(l, lok, r, rok)
		case "!=":
			return !equal(l, lok, r, rok)
		case "<":
			return less(l, lok, r, rok)
		case ">":
			return less(r, rok, l, lok)
		case "<=":
			return less(l, lok, r, rok) || equal(l, lok, r, rok)
		case ">=":
			return less(r, rok, l, lok) || equal(l, lok, r, rok)
		}
	}
	return false
}

func equal(l any, lok bool, r any, rok bool) bool {
	if !lok || !rok {
		return !lok && !rok
	}
	return jsonv.Equal(l, r)
}

func less(l any, lok bool, r any, rok bool) bool {
	if !lok || !rok {
		return false
	}
	switch a := l.(type) {
	case float64:
		b, ok := r.(float64)
		return ok && a < b
	case string:
		b, ok := r.(string)
		return ok && a < b // UTF-8 по байтам — порядок кодовых точек
	}
	return false
}

func (ev *evaluator) comparable(c *comparable, cur any) (any, bool) {
	switch c.kind {
	case cmpLiteral:
		return c.value, true
	case cmpQuery:
		nodes := ev.query(c.query, cur)
		if len(nodes) == 1 {
			return nodes[0], true
		}
		return nil, false
	}
	return ev.call(c.fn, cur)
}

func (ev *evaluator) valueArg(a argument, cur any) (any, bool) {
	switch a.kind {
	case argLiteral:
		return a.value, true
	case argQuery:
		nodes := ev.query(a.query, cur)
		if len(nodes) == 1 {
			return nodes[0], true
		}
		return nil, false
	case argFunc:
		return ev.call(a.fn, cur)
	}
	return nil, false
}

// call — значение функции; false — Nothing.
func (ev *evaluator) call(fn *funcCall, cur any) (any, bool) {
	switch fn.name {
	case "length":
		v, ok := ev.valueArg(fn.args[0], cur)
		if !ok {
			return nil, false
		}
		switch t := v.(type) {
		case string:
			return float64(utf8.RuneCountInString(t)), true
		case []any:
			return float64(len(t)), true
		case *jsonv.Object:
			return float64(t.Len()), true
		}
		return nil, false
	case "count":
		return float64(len(ev.query(fn.args[0].query, cur))), true
	case "value":
		nodes := ev.query(fn.args[0].query, cur)
		if len(nodes) == 1 {
			return nodes[0], true
		}
		return nil, false
	case "match", "search":
		s, sok := ev.valueArg(fn.args[0], cur)
		pat, pok := ev.valueArg(fn.args[1], cur)
		str, ok1 := s.(string)
		ps, ok2 := pat.(string)
		if !sok || !pok || !ok1 || !ok2 {
			return false, true
		}
		re := fn.re
		if re == nil {
			re = cachedIRegexp(ps, fn.name == "match")
		}
		return re != nil && re.MatchString(str), true
	}
	return nil, false
}

// regexCache — шаблоны, пришедшие из документа: разбираются один раз, не больше 128 в кеше.
var regexCache = struct {
	sync.Mutex
	m map[[2]string]*regexp.Regexp
}{m: map[[2]string]*regexp.Regexp{}}

func cachedIRegexp(pattern string, whole bool) *regexp.Regexp {
	key := [2]string{pattern, "s"}
	if whole {
		key[1] = "m"
	}
	regexCache.Lock()
	defer regexCache.Unlock()
	if re, ok := regexCache.m[key]; ok {
		return re
	}
	re := compileIRegexp(pattern, whole)
	if len(regexCache.m) >= 128 {
		regexCache.m = map[[2]string]*regexp.Regexp{}
	}
	regexCache.m[key] = re
	return re
}

// compileIRegexp переводит I-Regexp (RFC 9485) в RE2; nil — выражение не I-Regexp.
func compileIRegexp(pattern string, whole bool) *regexp.Regexp {
	translated, ok := translateIRegexp(pattern)
	if !ok {
		return nil
	}
	if whole {
		translated = `^(?:` + translated + `)$`
	}
	re, err := regexp.Compile(translated)
	if err != nil {
		return nil
	}
	return re
}

var categories = map[string]bool{
	"L": true, "Lu": true, "Ll": true, "Lt": true, "Lm": true, "Lo": true,
	"M": true, "Mn": true, "Mc": true, "Me": true,
	"N": true, "Nd": true, "Nl": true, "No": true,
	"P": true, "Pc": true, "Pd": true, "Ps": true, "Pe": true, "Pi": true, "Pf": true, "Po": true,
	"Z": true, "Zs": true, "Zl": true, "Zp": true,
	"S": true, "Sm": true, "Sc": true, "Sk": true, "So": true,
	"C": true, "Cc": true, "Cf": true, "Co": true, "Cn": true,
}

type irx struct {
	s   []rune
	i   int
	out strings.Builder
}

func translateIRegexp(pattern string) (string, bool) {
	if !utf8.ValidString(pattern) {
		return "", false
	}
	x := &irx{s: []rune(pattern)}
	if !x.alternation() || x.i != len(x.s) {
		return "", false
	}
	return x.out.String(), true
}

func (x *irx) peek() rune {
	if x.i < len(x.s) {
		return x.s[x.i]
	}
	return -1
}

func (x *irx) alternation() bool {
	for {
		for x.i < len(x.s) && x.peek() != '|' && x.peek() != ')' {
			if !x.piece() {
				return false
			}
		}
		if x.peek() != '|' {
			return true
		}
		x.i++
		x.out.WriteByte('|')
	}
}

func (x *irx) piece() bool {
	c := x.peek()
	switch c {
	case '(':
		x.i++
		x.out.WriteString("(?:")
		if !x.alternation() || x.peek() != ')' {
			return false
		}
		x.i++
		x.out.WriteByte(')')
	case '.':
		x.i++
		x.out.WriteString(`[^\n\r]`)
	case '[':
		if !x.class() {
			return false
		}
	case '\\':
		s, ok := x.escape(false)
		if !ok {
			return false
		}
		x.out.WriteString(s)
	case '*', '+', '?', '{', '}', ']', ')', '|':
		return false
	default:
		x.i++
		x.out.WriteString(regexp.QuoteMeta(string(c)))
	}
	return x.quantifier()
}

func (x *irx) quantifier() bool {
	switch x.peek() {
	case '*', '+', '?':
		x.out.WriteRune(x.peek())
		x.i++
	case '{':
		start := x.i
		x.i++
		digits := func() bool {
			d := x.i
			for x.peek() >= '0' && x.peek() <= '9' {
				x.i++
			}
			return x.i > d
		}
		if !digits() {
			return false
		}
		if x.peek() == ',' {
			x.i++
			digits()
		}
		if x.peek() != '}' {
			return false
		}
		x.i++
		x.out.WriteString(string(x.s[start:x.i]))
	}
	return true
}

// escape — SingleCharEsc или \p{..}/\P{..}.
func (x *irx) escape(inClass bool) (string, bool) {
	x.i++
	c := x.peek()
	x.i++
	switch c {
	case '(', ')', '*', '+', '-', '.', '?', '[', '\\', ']', '^', '{', '|', '}':
		return `\` + string(c), true
	case 'n':
		return `\n`, true
	case 'r':
		return `\r`, true
	case 't':
		return `\t`, true
	case 'p', 'P':
		if x.peek() != '{' {
			return "", false
		}
		end := x.i + 1
		for end < len(x.s) && x.s[end] != '}' {
			end++
		}
		if end >= len(x.s) {
			return "", false
		}
		name := string(x.s[x.i+1 : end])
		if !categories[name] {
			return "", false
		}
		x.i = end + 1
		if name == "Cn" {
			// В RE2 нет Cn: «не назначено» — всё, что не входит в остальные категории.
			if c == 'p' {
				return `[^\p{L}\p{M}\p{N}\p{P}\p{Z}\p{S}\p{Cc}\p{Cf}\p{Co}\p{Cs}]`, !inClass
			}
			return `[\p{L}\p{M}\p{N}\p{P}\p{Z}\p{S}\p{Cc}\p{Cf}\p{Co}\p{Cs}]`, !inClass
		}
		return `\` + string(c) + `{` + name + `}`, true
	}
	return "", false
}

func (x *irx) class() bool {
	x.i++
	x.out.WriteByte('[')
	if x.peek() == '^' {
		x.i++
		x.out.WriteByte('^')
	}
	first := true
	for {
		c := x.peek()
		switch {
		case c == -1:
			return false
		case c == ']':
			if first {
				return false
			}
			x.i++
			x.out.WriteByte(']')
			return true
		case c == '-':
			// «-» допустим только первым или последним.
			if !first && x.i+1 < len(x.s) && x.s[x.i+1] != ']' {
				return false
			}
			x.i++
			x.out.WriteString(`\-`)
		case c == '[':
			return false
		case c == '\\':
			s, ok := x.escape(true)
			if !ok {
				return false
			}
			x.out.WriteString(s)
			if x.peek() == '-' && x.i+1 < len(x.s) && x.s[x.i+1] != ']' && len(s) == 2 {
				x.i++
				x.out.WriteByte('-')
				if !x.classChar() {
					return false
				}
			}
		default:
			x.i++
			x.out.WriteString(classLiteral(c))
			if x.peek() == '-' && x.i+1 < len(x.s) && x.s[x.i+1] != ']' {
				x.i++
				x.out.WriteByte('-')
				if !x.classChar() {
					return false
				}
			}
		}
		first = false
	}
}

func (x *irx) classChar() bool {
	c := x.peek()
	switch c {
	case -1, '[', ']', '-':
		return false
	case '\\':
		s, ok := x.escape(true)
		if !ok || len(s) != 2 {
			return false
		}
		x.out.WriteString(s)
		return true
	}
	x.i++
	x.out.WriteString(classLiteral(c))
	return true
}

func classLiteral(c rune) string {
	if c < 0x80 && !(c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z') && c > ' ' {
		return `\` + string(c)
	}
	return string(c)
}
