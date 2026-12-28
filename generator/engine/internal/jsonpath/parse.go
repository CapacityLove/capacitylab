// Package jsonpath — JSONPath по RFC 9535 над значениями jsonv: разбор с проверкой типов функций,
// вычисление и функции length, count, match, search, value (I-Regexp, RFC 9485, через regexp Go).
// Проходит официальный набор тестов целиком (testdata/rfc9535-cts). Пределы — как у
// shared/program/json-selection.ts: запрос до 8192 символов и глубины скобок 64, до 65 536 узлов
// обхода, глубины 64 и 4096 результатов.
package jsonpath

import (
	"errors"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"capacitylab.dev/engine/internal/jsonv"
)

// Пределы запроса и вычисления.
const (
	MaxQueryChars = 8192
	MaxQueryDepth = 64
	MaxNodes      = 65536
	MaxDepth      = 64
	MaxResults    = 4096
)

var errSyntax = errors.New("jsonpath: invalid query")

// ErrBudget — вычисление вышло за пределы.
var ErrBudget = errors.New("jsonpath: over budget")

type selKind int

const (
	selName selKind = iota
	selWildcard
	selIndex
	selSlice
	selFilter
)

type selector struct {
	kind             selKind
	name             string
	index            int64
	start, end, step int64
	hasStart, hasEnd bool
	hasStep          bool
	filter           expr
}

type segment struct {
	descendant bool
	spaced     bool // пробелы внутри скобок: такой сегмент не одиночный (RFC 9535, name-segment)
	sels       []selector
}

type query struct {
	absolute bool
	segs     []segment
}

// singular — запрос из одних сегментов-детей с одним именем или индексом.
func (q *query) singular() bool {
	for _, s := range q.segs {
		if s.descendant || s.spaced || len(s.sels) != 1 || (s.sels[0].kind != selName && s.sels[0].kind != selIndex) {
			return false
		}
	}
	return true
}

type exprKind int

const (
	exOr exprKind = iota
	exAnd
	exNot
	exCompare
	exTestQuery
	exTestFunc
)

type expr struct {
	kind  exprKind
	subs  []expr
	op    string
	left  *comparable
	right *comparable
	query *query
	fn    *funcCall
}

type cmpKind int

const (
	cmpLiteral cmpKind = iota
	cmpQuery
	cmpFunc
)

type comparable struct {
	kind  cmpKind
	value any
	query *query
	fn    *funcCall
}

type argKind int

const (
	argLiteral argKind = iota
	argQuery
	argLogical
	argFunc
)

type argument struct {
	kind  argKind
	value any
	query *query
	logic expr
	fn    *funcCall
}

type funcCall struct {
	name string
	args []argument
	re   *regexp.Regexp // match()/search() с литералом-шаблоном: разобран один раз
}

type ftype int

const (
	tValue ftype = iota
	tLogical
	tNodes
)

var functions = map[string]struct {
	result ftype
	params []ftype
}{
	"length": {tValue, []ftype{tValue}},
	"count":  {tValue, []ftype{tNodes}},
	"match":  {tLogical, []ftype{tValue, tValue}},
	"search": {tLogical, []ftype{tValue, tValue}},
	"value":  {tValue, []ftype{tNodes}},
}

type parser struct {
	s   string
	i   int
	bad []string
}

// Query — разобранный запрос.
type Query struct {
	q *query
	// InvalidRegexps — литералы-шаблоны match()/search(), которые не I-Regexp (например,
	// синтаксис только JS: просмотр вперёд, обратные ссылки). Запрос по RFC при этом верен, а
	// функция всегда ложна — план с таким шаблоном движок отклоняет при загрузке.
	InvalidRegexps []string
	// Singular — запрос выбирает не больше одного узла (только имена и индексы): selectJson
	// харнесса тогда отдаёт сам узел, а не список.
	Singular bool
}

// Compile разбирает запрос; ошибка — запрос не по RFC 9535 или за пределами.
func Compile(text string) (*Query, error) {
	if err := bounded(text); err != nil {
		return nil, err
	}
	p := &parser{s: text}
	if !p.eat('$') {
		return nil, errSyntax
	}
	segs, err := p.segments()
	if err != nil {
		return nil, err
	}
	if p.i != len(p.s) {
		return nil, errSyntax
	}
	q := &query{absolute: true, segs: segs}
	return &Query{q: q, Singular: q.singular(), InvalidRegexps: p.bad}, nil
}

// bounded — boundedQuery из json-selection.ts.
func bounded(text string) error {
	if len(text) == 0 || jsonv.UTF16Len(text) > MaxQueryChars {
		return errSyntax
	}
	depth := 0
	var quote byte
	for i := 0; i < len(text); i++ {
		c := text[i]
		if quote != 0 {
			if c == '\\' {
				i++
			} else if c == quote {
				quote = 0
			}
		} else if c == '"' || c == '\'' {
			quote = c
		} else if c == '[' || c == '(' {
			depth++
			if depth > MaxQueryDepth {
				return errSyntax
			}
		} else if c == ']' || c == ')' {
			depth--
		}
	}
	return nil
}

func (p *parser) peek() byte {
	if p.i < len(p.s) {
		return p.s[p.i]
	}
	return 0
}

func (p *parser) eat(c byte) bool {
	if p.peek() == c && p.i < len(p.s) {
		p.i++
		return true
	}
	return false
}

func (p *parser) blanks() {
	for p.i < len(p.s) {
		switch p.s[p.i] {
		case ' ', '\t', '\n', '\r':
			p.i++
		default:
			return
		}
	}
}

// segments — *(S segment): пробелы перед сегментом съедаются, только если за ними сегмент.
func (p *parser) segments() ([]segment, error) {
	var segs []segment
	for {
		save := p.i
		p.blanks()
		c := p.peek()
		if c != '.' && c != '[' {
			p.i = save
			return segs, nil
		}
		seg, err := p.segment()
		if err != nil {
			return nil, err
		}
		segs = append(segs, seg)
	}
}

func (p *parser) segment() (segment, error) {
	if p.eat('[') {
		at := p.i
		sels, err := p.bracketed()
		return segment{sels: sels, spaced: !quotedOnly(p.s[at:p.i])}, err
	}
	p.i++ // '.'
	if p.eat('.') {
		if p.eat('[') {
			sels, err := p.bracketed()
			return segment{descendant: true, sels: sels}, err
		}
		if p.eat('*') {
			return segment{descendant: true, sels: []selector{{kind: selWildcard}}}, nil
		}
		name, ok := p.memberName()
		if !ok {
			return segment{}, errSyntax
		}
		return segment{descendant: true, sels: []selector{{kind: selName, name: name}}}, nil
	}
	if p.eat('*') {
		return segment{sels: []selector{{kind: selWildcard}}}, nil
	}
	name, ok := p.memberName()
	if !ok {
		return segment{}, errSyntax
	}
	return segment{sels: []selector{{kind: selName, name: name}}}, nil
}

func nameFirst(r rune) bool {
	return r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z' || r == '_' ||
		(r >= 0x80 && r <= 0xD7FF) || (r >= 0xE000 && r <= 0x10FFFF)
}

func (p *parser) memberName() (string, bool) {
	start := p.i
	for p.i < len(p.s) {
		r, w := utf8.DecodeRuneInString(p.s[p.i:])
		if r == utf8.RuneError && w <= 1 {
			return "", false
		}
		if !(nameFirst(r) || (p.i > start && r >= '0' && r <= '9')) {
			break
		}
		p.i += w
	}
	return p.s[start:p.i], p.i > start
}

func (p *parser) bracketed() ([]selector, error) {
	var sels []selector
	for {
		p.blanks()
		sel, err := p.selector()
		if err != nil {
			return nil, err
		}
		sels = append(sels, sel)
		p.blanks()
		if p.eat(']') {
			return sels, nil
		}
		if !p.eat(',') {
			return nil, errSyntax
		}
	}
}

func (p *parser) selector() (selector, error) {
	c := p.peek()
	switch {
	case c == '\'' || c == '"':
		s, err := p.stringLiteral()
		return selector{kind: selName, name: s}, err
	case c == '*':
		p.i++
		return selector{kind: selWildcard}, nil
	case c == '?':
		p.i++
		p.blanks()
		e, err := p.logicalOr()
		if err != nil {
			return selector{}, err
		}
		return selector{kind: selFilter, filter: e}, nil
	case c == ':' || c == '-' || (c >= '0' && c <= '9'):
		return p.indexOrSlice()
	}
	return selector{}, errSyntax
}

// integer — int по RFC: 0 или [-]DIGIT1 *DIGIT в пределах I-JSON.
func (p *parser) integer() (int64, bool) {
	start := p.i
	p.eat('-')
	if p.eat('0') {
		if p.i-start == 2 { // -0
			return 0, false
		}
		if c := p.peek(); c >= '0' && c <= '9' {
			return 0, false
		}
		return 0, true
	}
	digits := p.i
	for c := p.peek(); c >= '0' && c <= '9'; c = p.peek() {
		p.i++
	}
	if p.i == digits {
		return 0, false
	}
	n, err := strconv.ParseInt(p.s[start:p.i], 10, 64)
	const limit = 1<<53 - 1
	if err != nil || n > limit || n < -limit {
		return 0, false
	}
	return n, true
}

func (p *parser) indexOrSlice() (selector, error) {
	sel := selector{kind: selSlice}
	if p.peek() != ':' {
		n, ok := p.integer()
		if !ok {
			return sel, errSyntax
		}
		save := p.i
		p.blanks()
		if p.peek() != ':' {
			p.i = save
			return selector{kind: selIndex, index: n}, nil
		}
		sel.start, sel.hasStart = n, true
	}
	p.i++ // ':'
	p.blanks()
	if c := p.peek(); c == '-' || (c >= '0' && c <= '9') {
		n, ok := p.integer()
		if !ok {
			return sel, errSyntax
		}
		sel.end, sel.hasEnd = n, true
		p.blanks()
	}
	if p.eat(':') {
		p.blanks()
		if c := p.peek(); c == '-' || (c >= '0' && c <= '9') {
			n, ok := p.integer()
			if !ok {
				return sel, errSyntax
			}
			sel.step, sel.hasStep = n, true
		}
	}
	return sel, nil
}

func (p *parser) hex4() (rune, bool) {
	if p.i+4 > len(p.s) {
		return 0, false
	}
	v, err := strconv.ParseUint(p.s[p.i:p.i+4], 16, 32)
	if err != nil {
		return 0, false
	}
	p.i += 4
	return rune(v), true
}

func (p *parser) stringLiteral() (string, error) {
	quote := p.s[p.i]
	p.i++
	var b strings.Builder
	for {
		if p.i >= len(p.s) {
			return "", errSyntax
		}
		c := p.s[p.i]
		switch {
		case c == quote:
			p.i++
			return b.String(), nil
		case c == '\\':
			p.i++
			e := p.peek()
			p.i++
			switch e {
			case 'b':
				b.WriteByte('\b')
			case 'f':
				b.WriteByte('\f')
			case 'n':
				b.WriteByte('\n')
			case 'r':
				b.WriteByte('\r')
			case 't':
				b.WriteByte('\t')
			case '/', '\\':
				b.WriteByte(e)
			case 'u':
				r, ok := p.hex4()
				if !ok {
					return "", errSyntax
				}
				if r >= 0xDC00 && r <= 0xDFFF {
					return "", errSyntax
				}
				if r >= 0xD800 && r <= 0xDBFF {
					if !strings.HasPrefix(p.s[p.i:], `\u`) {
						return "", errSyntax
					}
					p.i += 2
					lo, ok := p.hex4()
					if !ok || lo < 0xDC00 || lo > 0xDFFF {
						return "", errSyntax
					}
					r = utf16.DecodeRune(r, lo)
				}
				b.WriteRune(r)
			default:
				if e != quote {
					return "", errSyntax
				}
				b.WriteByte(e)
			}
		case c < 0x20:
			return "", errSyntax
		default:
			r, w := utf8.DecodeRuneInString(p.s[p.i:])
			if r == utf8.RuneError && w <= 1 {
				return "", errSyntax
			}
			b.WriteString(p.s[p.i : p.i+w])
			p.i += w
		}
	}
}

func (p *parser) logicalOr() (expr, error) {
	var subs []expr
	for {
		e, err := p.logicalAnd()
		if err != nil {
			return expr{}, err
		}
		subs = append(subs, e)
		save := p.i
		p.blanks()
		if !strings.HasPrefix(p.s[p.i:], "||") {
			p.i = save
			break
		}
		p.i += 2
		p.blanks()
	}
	if len(subs) == 1 {
		return subs[0], nil
	}
	return expr{kind: exOr, subs: subs}, nil
}

func (p *parser) logicalAnd() (expr, error) {
	var subs []expr
	for {
		e, err := p.basic()
		if err != nil {
			return expr{}, err
		}
		subs = append(subs, e)
		save := p.i
		p.blanks()
		if !strings.HasPrefix(p.s[p.i:], "&&") {
			p.i = save
			break
		}
		p.i += 2
		p.blanks()
	}
	if len(subs) == 1 {
		return subs[0], nil
	}
	return expr{kind: exAnd, subs: subs}, nil
}

// basic — paren-expr, comparison-expr или test-expr.
func (p *parser) basic() (expr, error) {
	if p.eat('!') {
		p.blanks()
		if p.eat('(') {
			e, err := p.paren()
			if err != nil {
				return expr{}, err
			}
			return expr{kind: exNot, subs: []expr{e}}, nil
		}
		t, err := p.test()
		if err != nil {
			return expr{}, err
		}
		return expr{kind: exNot, subs: []expr{t}}, nil
	}
	if p.eat('(') {
		return p.paren()
	}
	start := p.i
	left, err := p.comparable()
	if err == nil {
		save := p.i
		p.blanks()
		if op := p.compareOp(); op != "" {
			p.blanks()
			right, err := p.comparable()
			if err != nil {
				return expr{}, err
			}
			return expr{kind: exCompare, op: op, left: left, right: right}, nil
		}
		p.i = save
	}
	p.i = start
	return p.test()
}

func (p *parser) paren() (expr, error) {
	p.blanks()
	e, err := p.logicalOr()
	if err != nil {
		return expr{}, err
	}
	p.blanks()
	if !p.eat(')') {
		return expr{}, errSyntax
	}
	return e, nil
}

func (p *parser) compareOp() string {
	for _, op := range []string{"==", "!=", "<=", ">=", "<", ">"} {
		if strings.HasPrefix(p.s[p.i:], op) {
			p.i += len(op)
			return op
		}
	}
	return ""
}

// test — filter-query или функция с результатом LogicalType или NodesType.
func (p *parser) test() (expr, error) {
	c := p.peek()
	if c == '@' || c == '$' {
		q, err := p.filterQuery()
		if err != nil {
			return expr{}, err
		}
		return expr{kind: exTestQuery, query: q}, nil
	}
	fn, err := p.function()
	if err != nil {
		return expr{}, err
	}
	if functions[fn.name].result == tValue {
		return expr{}, errSyntax
	}
	return expr{kind: exTestFunc, fn: fn}, nil
}

func (p *parser) filterQuery() (*query, error) {
	absolute := p.peek() == '$'
	p.i++
	segs, err := p.segments()
	if err != nil {
		return nil, err
	}
	return &query{absolute: absolute, segs: segs}, nil
}

// comparable — литерал, одиночный запрос или функция с ValueType.
func (p *parser) comparable() (*comparable, error) {
	c := p.peek()
	switch {
	case c == '@' || c == '$':
		q, err := p.filterQuery()
		if err != nil {
			return nil, err
		}
		if !q.singular() {
			return nil, errSyntax
		}
		return &comparable{kind: cmpQuery, query: q}, nil
	case c >= 'a' && c <= 'z':
		if v, ok := p.keyword(); ok {
			return &comparable{kind: cmpLiteral, value: v}, nil
		}
		fn, err := p.function()
		if err != nil {
			return nil, err
		}
		if functions[fn.name].result != tValue {
			return nil, errSyntax
		}
		return &comparable{kind: cmpFunc, fn: fn}, nil
	}
	v, err := p.literal()
	if err != nil {
		return nil, err
	}
	return &comparable{kind: cmpLiteral, value: v}, nil
}

func (p *parser) keyword() (any, bool) {
	for _, kw := range []struct {
		text  string
		value any
	}{{"true", true}, {"false", false}, {"null", nil}} {
		if strings.HasPrefix(p.s[p.i:], kw.text) {
			after := p.i + len(kw.text)
			if after < len(p.s) {
				c := p.s[after]
				if c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_' || c == '(' {
					continue
				}
			}
			p.i = after
			return kw.value, true
		}
	}
	return nil, false
}

// literal — число, строка, true, false или null.
func (p *parser) literal() (any, error) {
	c := p.peek()
	if c == '\'' || c == '"' {
		return p.stringLiteral()
	}
	if v, ok := p.keyword(); ok {
		return v, nil
	}
	start := p.i
	if c != '-' && (c < '0' || c > '9') {
		return nil, errSyntax
	}
	if strings.HasPrefix(p.s[p.i:], "-0") {
		p.i += 2
		if d := p.peek(); d >= '0' && d <= '9' {
			return nil, errSyntax
		}
	} else if _, ok := p.integer(); !ok {
		// integer() отвергает значения за пределами I-JSON; число с дробью или порядком может быть
		// больше — разбираем цифры заново.
		p.i = start
		p.eat('-')
		if p.peek() == '0' {
			p.i++
		} else {
			d := p.i
			for x := p.peek(); x >= '0' && x <= '9'; x = p.peek() {
				p.i++
			}
			if p.i == d {
				return nil, errSyntax
			}
		}
		if x := p.peek(); x >= '0' && x <= '9' {
			return nil, errSyntax
		}
	}
	if p.eat('.') {
		d := p.i
		for x := p.peek(); x >= '0' && x <= '9'; x = p.peek() {
			p.i++
		}
		if p.i == d {
			return nil, errSyntax
		}
	}
	if p.peek() == 'e' || p.peek() == 'E' {
		p.i++
		if !p.eat('+') {
			p.eat('-')
		}
		d := p.i
		for x := p.peek(); x >= '0' && x <= '9'; x = p.peek() {
			p.i++
		}
		if p.i == d {
			return nil, errSyntax
		}
	}
	f, err := strconv.ParseFloat(p.s[start:p.i], 64)
	if err != nil {
		if ne, ok := err.(*strconv.NumError); !ok || ne.Err != strconv.ErrRange {
			return nil, errSyntax
		}
	}
	return f, nil
}

func (p *parser) function() (*funcCall, error) {
	start := p.i
	if c := p.peek(); c < 'a' || c > 'z' {
		return nil, errSyntax
	}
	for c := p.peek(); c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_'; c = p.peek() {
		p.i++
	}
	name := p.s[start:p.i]
	def, ok := functions[name]
	if !ok || !p.eat('(') {
		return nil, errSyntax
	}
	fn := &funcCall{name: name}
	p.blanks()
	if !p.eat(')') {
		for {
			arg, err := p.argument()
			if err != nil {
				return nil, err
			}
			fn.args = append(fn.args, arg)
			p.blanks()
			if p.eat(')') {
				break
			}
			if !p.eat(',') {
				return nil, errSyntax
			}
			p.blanks()
		}
	}
	if len(fn.args) != len(def.params) {
		return nil, errSyntax
	}
	for i, arg := range fn.args {
		if !argFits(arg, def.params[i]) {
			return nil, errSyntax
		}
	}
	if (name == "match" || name == "search") && fn.args[1].kind == argLiteral {
		if pattern, ok := fn.args[1].value.(string); ok {
			if fn.re = compileIRegexp(pattern, name == "match"); fn.re == nil {
				p.bad = append(p.bad, pattern)
			}
		}
	}
	return fn, nil
}

func argFits(arg argument, want ftype) bool {
	switch want {
	case tValue:
		switch arg.kind {
		case argLiteral:
			return true
		case argQuery:
			return arg.query.singular()
		case argFunc:
			return functions[arg.fn.name].result == tValue
		}
	case tNodes:
		return arg.kind == argQuery
	case tLogical:
		return arg.kind == argLogical || arg.kind == argQuery ||
			(arg.kind == argFunc && functions[arg.fn.name].result != tValue)
	}
	return false
}

// argument — literal / filter-query / logical-expr / function-expr.
func (p *parser) argument() (argument, error) {
	start := p.i
	if c := p.peek(); c != '@' && c != '$' && c != '!' && c != '(' {
		if v, err := p.literal(); err == nil {
			save := p.i
			p.blanks()
			if c := p.peek(); c == ',' || c == ')' {
				p.i = save
				return argument{kind: argLiteral, value: v}, nil
			}
		}
		p.i = start
	}
	if c := p.peek(); c >= 'a' && c <= 'z' {
		if fn, err := p.function(); err == nil {
			save := p.i
			p.blanks()
			if c := p.peek(); c == ',' || c == ')' {
				p.i = save
				return argument{kind: argFunc, fn: fn}, nil
			}
		}
		p.i = start
	}
	bare := p.peek() != '!' && p.peek() != '('
	e, err := p.logicalOr()
	if err != nil {
		return argument{}, err
	}
	if bare {
		switch e.kind {
		case exTestQuery:
			return argument{kind: argQuery, query: e.query}, nil
		case exTestFunc:
			return argument{kind: argFunc, fn: e.fn}, nil
		}
	}
	return argument{kind: argLogical, logic: e}, nil
}

// quotedOnly — все пробелы сегмента внутри строковых литералов.
func quotedOnly(seg string) bool {
	var quote byte
	for i := 0; i < len(seg); i++ {
		c := seg[i]
		switch {
		case quote != 0 && c == '\\':
			i++
		case quote != 0 && c == quote:
			quote = 0
		case quote == 0 && (c == '\'' || c == '"'):
			quote = c
		case quote == 0 && (c == ' ' || c == '\t' || c == '\n' || c == '\r'):
			return false
		}
	}
	return true
}
