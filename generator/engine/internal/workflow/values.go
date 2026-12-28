package workflow

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"

	"capacitylab.dev/engine/internal/jsonpath"
	"capacitylab.dev/engine/internal/jsonv"
)

// Классы ошибок харнесса: обычная (Error), WorkflowExecutionError и WorkflowBudgetError.
type faultKind int

const (
	kindPlain faultKind = iota
	kindExec
	kindBudget
)

type fault struct {
	code string
	kind faultKind
}

func (f *fault) Error() string { return f.code }

func plainErr(code string) error  { return &fault{code: code} }
func execErr(code string) error   { return &fault{code: code, kind: kindExec} }
func budgetErr(code string) error { return &fault{code: code, kind: kindBudget} }

func isBudget(err error) bool {
	f, ok := err.(*fault)
	return ok && f.kind == kindBudget
}

func isExec(err error) bool {
	f, ok := err.(*fault)
	return ok && f.kind != kindPlain
}

var errReadFailed = plainErr("read_failed")

// ---- селекторы JSON и XPath (shared/program/json-selection.ts) ----

type selKind int

const (
	selJSONPath selKind = iota
	selJSONPointer
	selXPath
)

// selection — объект {context, selector, type}.
type selection struct {
	kind     selKind
	text     string
	context  *expr // контекст в выражениях workflow
	ctxText  string
	compiled *jsonpath.Query
	xpath    *xpathQuery
	bad      bool
	badRegex []string // шаблоны match()/search(), которые не I-Regexp
}

func selectionOf(o *jsonv.Object) (*selection, bool) {
	ctx, ok1 := o.Get("context")
	sel, ok2 := o.Get("selector")
	typ, ok3 := o.Get("type")
	if !ok1 || !ok2 || !ok3 {
		return nil, false
	}
	s := &selection{}
	s.text, _ = sel.(string)
	s.ctxText, _ = ctx.(string)
	kind := ""
	switch t := typ.(type) {
	case string:
		kind = t
	case *jsonv.Object:
		k, _ := t.Get("type")
		kind, _ = k.(string)
	}
	switch kind {
	case "jsonpath":
		s.kind = selJSONPath
		q, err := jsonpath.Compile(s.text)
		s.compiled, s.bad = q, err != nil
		if q != nil {
			s.badRegex = q.InvalidRegexps
		}
	case "jsonpointer":
		s.kind = selJSONPointer
		s.bad = !jsonv.PointerValid(s.text)
	case "xpath":
		s.kind = selXPath
		s.xpath = parseXPath(s.text)
		s.bad = s.xpath == nil
	default:
		s.bad = true
	}
	return s, true
}

var errSelection = plainErr("json_selection_failed")

// selectJSON — selectJson: XPath над текстом, указатель или JSONPath над объектом или массивом.
func (s *selection) selectJSON(ctx any) (any, error) {
	if s.kind == selXPath {
		text, ok := ctx.(string)
		if !ok || s.bad {
			return nil, errSelection
		}
		v, ok := htmlAttribute(text, s.xpath)
		if !ok {
			return nil, errSelection
		}
		return v, nil
	}
	if !jsonv.IsContainer(ctx) || s.bad {
		return nil, errSelection
	}
	if s.kind == selJSONPointer {
		v, ok := jsonv.ResolvePointer(ctx, s.text)
		if !ok {
			return jsonv.Undefined, nil
		}
		return v, nil
	}
	nodes, err := s.compiled.Select(ctx)
	if err != nil {
		return nil, errSelection
	}
	if s.compiled.Singular {
		if len(nodes) == 0 {
			return jsonv.Undefined, nil
		}
		return nodes[0], nil
	}
	return nodes, nil
}

// regexError — шаблон, который движок не исполнит так, как JS: план отклоняется при загрузке.
func regexError(where, pattern string) error {
	return fmt.Errorf("%s: regular expression %q is not supported: JSONPath match()/search() take I-Regexp (RFC 9485) and input schemas RE2 syntax; JavaScript-only syntax such as lookahead or back-references is refused", where, pattern)
}

// selectionRegexError — селектор с неподдерживаемым шаблоном.
func selectionRegexError(where string, s *selection) error {
	if s != nil && len(s.badRegex) > 0 {
		return regexError(where, s.badRegex[0])
	}
	return nil
}

// conditionRegexError — условие jsonpath без подстановок разбирается при загрузке.
func conditionRegexError(where, condition string) error {
	if strings.Contains(condition, "{$") {
		return nil
	}
	if q, err := jsonpath.Compile(condition); err == nil && len(q.InvalidRegexps) > 0 {
		return regexError(where, q.InvalidRegexps[0])
	}
	return nil
}

// jsonPathMatches — критерий jsonpath: запрос выбирает хотя бы один узел.
func jsonPathMatches(condition string, ctx any) bool {
	if jsonv.Absent(ctx) {
		return false
	}
	q, err := jsonpath.Compile(condition)
	if err != nil {
		return false
	}
	// padvinder вычисляет запрос и над скаляром: корень без детей.
	nodes, err := q.Select(ctx)
	return err == nil && len(nodes) > 0
}

// ---- узкое XPath: //tag[@a='v']/@attr над сырым HTML ----

type xpathQuery struct {
	tag        string
	predicates [][2]string
	attribute  string
}

var (
	xpathQueryRe     = regexp.MustCompile(`^//([A-Za-z][A-Za-z0-9_-]{0,63})((?:\[@[A-Za-z][A-Za-z0-9_-]{0,63}=(?:'[^']*'|"[^"]*")\])+)/@([A-Za-z][A-Za-z0-9_-]{0,63})$`)
	xpathPredicateRe = regexp.MustCompile(`\[@([A-Za-z][A-Za-z0-9_-]{0,63})=(?:'([^']*)'|"([^"]*)")\]`)
	entityRe         = regexp.MustCompile(`&(?:#([0-9]{1,7})|#[xX]([0-9A-Fa-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));?`)
)

func parseXPath(selector string) *xpathQuery {
	if selector == "" || jsonv.UTF16Len(selector) > 512 {
		return nil
	}
	m := xpathQueryRe.FindStringSubmatch(selector)
	if m == nil {
		return nil
	}
	q := &xpathQuery{tag: strings.ToLower(m[1]), attribute: strings.ToLower(m[3])}
	preds := xpathPredicateRe.FindAllStringSubmatch(m[2], -1)
	if len(preds) > 4 {
		return nil
	}
	for _, p := range preds {
		v := p[2]
		if v == "" {
			v = p[3]
		}
		if jsonv.UTF16Len(v) > 256 {
			return nil
		}
		q.predicates = append(q.predicates, [2]string{strings.ToLower(p[1]), v})
	}
	return q
}

var namedEntities = map[string]string{"amp": "&", "lt": "<", "gt": ">", "quot": `"`, "apos": "'", "nbsp": " "}

func decodeEntities(text string) string {
	if !strings.Contains(text, "&") {
		return text
	}
	return entityRe.ReplaceAllStringFunc(text, func(whole string) string {
		m := entityRe.FindStringSubmatch(whole)
		if m[3] != "" {
			return namedEntities[m[3]]
		}
		var code int64
		if m[1] != "" {
			code, _ = strconv.ParseInt(m[1], 10, 64)
		} else {
			code, _ = strconv.ParseInt(m[2], 16, 64)
		}
		if code > 0 && code <= 0x10FFFF && (code < 0xD800 || code > 0xDFFF) {
			return string(rune(code))
		}
		return "�"
	})
}

var rawTextElements = map[string]bool{"script": true, "style": true, "textarea": true, "title": true,
	"noscript": true, "iframe": true, "xmp": true, "noembed": true, "noframes": true}

func tagSpace(c byte) bool { return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' }
func asciiLetter(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

func rawTextEnd(html, tag string, from int) int {
	for at := indexFrom(html, "</", from); at >= 0; at = indexFrom(html, "</", at+2) {
		end := at + 2 + len(tag)
		if end > len(html) || strings.ToLower(html[at+2:end]) != tag {
			continue
		}
		if end == len(html) || html[end] == '>' || html[end] == '/' || tagSpace(html[end]) {
			return at
		}
	}
	return -1
}

func indexFrom(s, sub string, from int) int {
	if from > len(s) {
		return -1
	}
	i := strings.Index(s[from:], sub)
	if i < 0 {
		return -1
	}
	return from + i
}

// htmlAttribute — значение атрибута первого подходящего тега; false — разбор не удался.
// Undefined — тега нет или атрибут пуст.
func htmlAttribute(html string, q *xpathQuery) (any, bool) {
	n := len(html)
	i := 0
	for i < n {
		open := indexFrom(html, "<", i)
		if open < 0 {
			return jsonv.Undefined, true
		}
		if strings.HasPrefix(html[open:], "<!--") {
			switch {
			case strings.HasPrefix(html[open+4:], ">"):
				i = open + 5
			case strings.HasPrefix(html[open+4:], "->"):
				i = open + 6
			default:
				end := indexFrom(html, "-->", open+4)
				if end < 0 {
					return jsonv.Undefined, true
				}
				i = end + 3
			}
			continue
		}
		if open+1 >= n {
			return jsonv.Undefined, true
		}
		first := html[open+1]
		if first == '!' || first == '?' || first == '/' {
			end := indexFrom(html, ">", open+2)
			if end < 0 {
				return jsonv.Undefined, true
			}
			i = end + 1
			continue
		}
		if !asciiLetter(first) {
			i = open + 1
			continue
		}
		j := open + 1
		for j < n && !tagSpace(html[j]) && html[j] != '/' && html[j] != '>' {
			j++
		}
		tag := strings.ToLower(html[open+1 : j])
		attrs := map[string]string{}
		closed := false
		for j < n {
			for j < n && (tagSpace(html[j]) || html[j] == '/') {
				j++
			}
			if j >= n {
				break
			}
			if html[j] == '>' {
				j++
				closed = true
				break
			}
			nameStart := j
			j++
			for j < n && !tagSpace(html[j]) && html[j] != '/' && html[j] != '>' && html[j] != '=' {
				j++
			}
			name := strings.ToLower(html[nameStart:j])
			for j < n && tagSpace(html[j]) {
				j++
			}
			value := ""
			if j < n && html[j] == '=' {
				j++
				for j < n && tagSpace(html[j]) {
					j++
				}
				if j < n && (html[j] == '"' || html[j] == '\'') {
					end := indexFrom(html, html[j:j+1], j+1)
					if end < 0 {
						return jsonv.Undefined, true
					}
					value = html[j+1 : end]
					j = end + 1
				} else {
					vs := j
					for j < n && !tagSpace(html[j]) && html[j] != '>' {
						j++
					}
					value = html[vs:j]
				}
			}
			if _, seen := attrs[name]; !seen {
				attrs[name] = decodeEntities(value)
			}
		}
		if !closed {
			return jsonv.Undefined, true
		}
		if tag == q.tag {
			if v, ok := attrs[q.attribute]; ok {
				match := true
				for _, p := range q.predicates {
					if attrs[p[0]] != p[1] {
						match = false
					}
					if _, has := attrs[p[0]]; !has {
						match = false
					}
				}
				if match {
					if v == "" {
						return jsonv.Undefined, true
					}
					return v, true
				}
			}
		}
		if tag == "plaintext" {
			return jsonv.Undefined, true
		}
		if rawTextElements[tag] {
			end := rawTextEnd(html, tag, j)
			if end < 0 {
				return jsonv.Undefined, true
			}
			i = end
			continue
		}
		i = j
	}
	return jsonv.Undefined, true
}

// ---- сравнения условий (workflow-engine.js compareConditionValues) ----

var numericRe = regexp.MustCompile(`^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$`)

func numeric(v any) (float64, bool) {
	switch t := v.(type) {
	case float64:
		return t, !math.IsInf(t, 0) && !math.IsNaN(t)
	case string:
		text := strings.Trim(t, " \t\n\r\v\f\u00a0\ufeff\u2028\u2029")
		if !numericRe.MatchString(text) {
			return 0, false
		}
		f, err := strconv.ParseFloat(text, 64)
		return f, err == nil && !math.IsInf(f, 0)
	}
	return 0, false
}

// compareCondition — простое сравнение Arazzo; deep — равенство jsonEquals вместо ===.
func compareCondition(left any, op string, right any, deep bool) (bool, error) {
	switch op {
	case "==", "!=":
		if jsonv.IsUndefined(left) || jsonv.IsUndefined(right) {
			return false, nil
		}
		ls, lok := left.(string)
		rs, rok := right.(string)
		_, lnum := left.(float64)
		_, rnum := right.(float64)
		if lok && rok {
			left, right = strings.ToLower(ls), strings.ToLower(rs)
		} else if lnum || rnum {
			a, aok := numeric(left)
			b, bok := numeric(right)
			if aok && bok {
				left, right = a, b
			}
		}
		same := jsonv.StrictEqual(left, right)
		if deep {
			same = jsonv.Equal(left, right)
		}
		return same == (op == "=="), nil
	case "<", "<=", ">", ">=":
		a, aok := numeric(left)
		b, bok := numeric(right)
		if !aok || !bok {
			return false, nil
		}
		switch op {
		case "<":
			return a < b, nil
		case "<=":
			return a <= b, nil
		case ">":
			return a > b, nil
		}
		return a >= b, nil
	}
	return false, execErr("workflow_invalid_condition")
}

// compareValues — сравнение критерия простого шага (request-values.js).
func compareValues(left any, op string, right any) (bool, error) {
	switch {
	case op == "exists":
		return !jsonv.Absent(left), nil
	case op == "not_exists":
		return jsonv.Absent(left), nil
	case right == nil && op == "==":
		return jsonv.Absent(left), nil
	case right == nil && op == "!=":
		return !jsonv.Absent(left), nil
	}
	return compareCondition(left, op, right, false)
}

// ---- подстановка {$...} ----

var interpolationRe = regexp.MustCompile(`\{(\$[^{}]+)\}`)

// parameterText — значение параметра: только строка, число или булево.
func parameterText(v any) (string, error) {
	switch v.(type) {
	case string, float64, bool:
		return jsonv.JSString(v), nil
	}
	return "", plainErr("value_rejected")
}

// interpolate — interpolateValue: не больше maximum байт.
func interpolate(text string, read func(string) (any, error), maximum int) (string, error) {
	var b strings.Builder
	size := 0
	appendPart := func(s string) error {
		size += len(s)
		if size > maximum {
			return plainErr("value_rejected")
		}
		b.WriteString(s)
		return nil
	}
	offset := 0
	for _, m := range interpolationRe.FindAllStringSubmatchIndex(text, -1) {
		if err := appendPart(text[offset:m[0]]); err != nil {
			return "", err
		}
		v, err := read(text[m[2]:m[3]])
		if err != nil {
			return "", err
		}
		s, err := parameterText(v)
		if err != nil {
			return "", err
		}
		if err := appendPart(s); err != nil {
			return "", err
		}
		offset = m[1]
	}
	if offset == 0 || strings.Contains(text[offset:], "{$") {
		return "", plainErr("value_rejected")
	}
	if err := appendPart(text[offset:]); err != nil {
		return "", err
	}
	return b.String(), nil
}
