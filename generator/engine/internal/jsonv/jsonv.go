// Package jsonv — значения JSON с семантикой JavaScript, как их видят выражения LOAD/: объекты хранят
// порядок ключей (JSON.stringify тела запроса должен совпасть байт в байт), числа — float64 и
// печатаются как Number#toString, есть отдельное «нет значения» (undefined) рядом с null.
//
// Значение — одно из: nil (null), bool, float64, string, []any, *Object, Undefined.
package jsonv

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"sort"
	"strconv"
	"strings"
)

type undefined struct{}

// Undefined — «значения нет» (undefined в JS), не путать с null.
var Undefined any = undefined{}

// IsUndefined — значение отсутствует.
func IsUndefined(v any) bool { _, ok := v.(undefined); return ok }

// Absent — undefined или null: так харнесс понимает «значения нет» в критериях.
func Absent(v any) bool { return v == nil || IsUndefined(v) }

// Object — объект JSON с порядком ключей; повтор ключа заменяет значение на месте, как в JS.
type Object struct {
	Keys []string
	Vals []any
}

// NewObject — пустой объект.
func NewObject() *Object { return &Object{} }

// Get — значение ключа.
func (o *Object) Get(key string) (any, bool) {
	for i, k := range o.Keys {
		if k == key {
			return o.Vals[i], true
		}
	}
	return nil, false
}

// Set — присваивание obj[key] = v: существующий ключ остаётся на своём месте.
func (o *Object) Set(key string, v any) {
	for i, k := range o.Keys {
		if k == key {
			o.Vals[i] = v
			return
		}
	}
	o.Keys = append(o.Keys, key)
	o.Vals = append(o.Vals, v)
}

// Len — число ключей.
func (o *Object) Len() int { return len(o.Keys) }

// Parse — JSON.parse: порядок ключей сохраняется, числа — float64.
func Parse(data []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	v, err := parseValue(dec)
	if err != nil {
		return nil, err
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, errors.New("jsonv: trailing data")
	}
	return v, nil
}

func parseValue(dec *json.Decoder) (any, error) {
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	switch t := tok.(type) {
	case json.Delim:
		switch t {
		case '{':
			o := NewObject()
			var seen map[string]int
			for dec.More() {
				kt, err := dec.Token()
				if err != nil {
					return nil, err
				}
				key, ok := kt.(string)
				if !ok {
					return nil, errors.New("jsonv: object key")
				}
				v, err := parseValue(dec)
				if err != nil {
					return nil, err
				}
				if seen != nil {
					if i, ok := seen[key]; ok {
						o.Vals[i] = v
					} else {
						seen[key] = len(o.Keys)
						o.Keys = append(o.Keys, key)
						o.Vals = append(o.Vals, v)
					}
					continue
				}
				o.Set(key, v)
				if len(o.Keys) >= 16 {
					seen = make(map[string]int, len(o.Keys)*2)
					for i, k := range o.Keys {
						seen[k] = i
					}
				}
			}
			if _, err := dec.Token(); err != nil {
				return nil, err
			}
			return o, nil
		case '[':
			a := []any{}
			for dec.More() {
				v, err := parseValue(dec)
				if err != nil {
					return nil, err
				}
				a = append(a, v)
			}
			if _, err := dec.Token(); err != nil {
				return nil, err
			}
			return a, nil
		}
		return nil, errors.New("jsonv: unexpected delimiter")
	case json.Number:
		f, err := strconv.ParseFloat(string(t), 64)
		if err != nil && !math.IsInf(f, 0) {
			return nil, err
		}
		return f, nil
	case string, bool, nil:
		return t, nil
	}
	return nil, errors.New("jsonv: unexpected token")
}

// Raw — значение JSON внутри структуры плана, разобранное с порядком ключей; Set — поле было.
type Raw struct {
	V   any
	Set bool
}

// UnmarshalJSON разбирает значение через Parse.
func (r *Raw) UnmarshalJSON(data []byte) error {
	v, err := Parse(data)
	if err != nil {
		return err
	}
	r.V, r.Set = v, true
	return nil
}

// Value — значение или Undefined, если поля не было.
func (r Raw) Value() any {
	if !r.Set {
		return Undefined
	}
	return r.V
}

// Object — значение как объект; nil, если это не объект.
func (r Raw) Object() *Object {
	o, _ := r.V.(*Object)
	return o
}

// Stringify — JSON.stringify; false — у значения нет JSON (undefined).
func Stringify(v any) (string, bool) {
	if IsUndefined(v) {
		return "", false
	}
	var b strings.Builder
	writeValue(&b, v)
	return b.String(), true
}

// MustStringify — Stringify для значений, у которых JSON заведомо есть.
func MustStringify(v any) string {
	s, _ := Stringify(v)
	return s
}

func writeValue(b *strings.Builder, v any) {
	switch t := v.(type) {
	case nil:
		b.WriteString("null")
	case bool:
		if t {
			b.WriteString("true")
		} else {
			b.WriteString("false")
		}
	case float64:
		if math.IsNaN(t) || math.IsInf(t, 0) {
			b.WriteString("null")
		} else {
			b.WriteString(FormatNumber(t))
		}
	case string:
		WriteString(b, t)
	case []any:
		b.WriteByte('[')
		for i, e := range t {
			if i > 0 {
				b.WriteByte(',')
			}
			if IsUndefined(e) {
				b.WriteString("null")
			} else {
				writeValue(b, e)
			}
		}
		b.WriteByte(']')
	case *Object:
		b.WriteByte('{')
		first := true
		for i, k := range t.Keys {
			if IsUndefined(t.Vals[i]) {
				continue
			}
			if !first {
				b.WriteByte(',')
			}
			first = false
			WriteString(b, k)
			b.WriteByte(':')
			writeValue(b, t.Vals[i])
		}
		b.WriteByte('}')
	default:
		b.WriteString("null")
	}
}

// WriteString пишет строку JSON с экранированием JSON.stringify.
func WriteString(b *strings.Builder, s string) {
	const hex = "0123456789abcdef"
	b.WriteByte('"')
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch c {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if c < 0x20 {
				b.WriteString(`\u00`)
				b.WriteByte(hex[c>>4])
				b.WriteByte(hex[c&15])
			} else {
				b.WriteByte(c)
			}
		}
	}
	b.WriteByte('"')
}

// FormatNumber — Number#toString.
func FormatNumber(f float64) string {
	switch {
	case math.IsNaN(f):
		return "NaN"
	case math.IsInf(f, 1):
		return "Infinity"
	case math.IsInf(f, -1):
		return "-Infinity"
	case f == 0:
		return "0"
	}
	sign := ""
	if f < 0 {
		sign = "-"
		f = -f
	}
	e := strconv.FormatFloat(f, 'e', -1, 64)
	at := strings.IndexByte(e, 'e')
	digits := strings.Replace(e[:at], ".", "", 1)
	exp, _ := strconv.Atoi(e[at+1:])
	k, n := len(digits), exp+1
	switch {
	case k <= n && n <= 21:
		return sign + digits + strings.Repeat("0", n-k)
	case 0 < n && n <= 21:
		return sign + digits[:n] + "." + digits[n:]
	case -6 < n && n <= 0:
		return sign + "0." + strings.Repeat("0", -n) + digits
	}
	es := "+"
	if n-1 < 0 {
		es = "-"
	}
	ev := strconv.Itoa(abs(n - 1))
	if k == 1 {
		return sign + digits + "e" + es + ev
	}
	return sign + digits[:1] + "." + digits[1:] + "e" + es + ev
}

func abs(n int) int {
	if n < 0 {
		return -n
	}
	return n
}

// JSString — String(v) в JS.
func JSString(v any) string {
	switch t := v.(type) {
	case nil:
		return "null"
	case bool:
		if t {
			return "true"
		}
		return "false"
	case float64:
		return FormatNumber(t)
	case string:
		return t
	case []any:
		parts := make([]string, len(t))
		for i, e := range t {
			if !Absent(e) {
				parts[i] = JSString(e)
			}
		}
		return strings.Join(parts, ",")
	case *Object:
		return "[object Object]"
	}
	return "undefined"
}

// Truthy — Boolean(v) в JS.
func Truthy(v any) bool {
	switch t := v.(type) {
	case nil:
		return false
	case bool:
		return t
	case float64:
		return t != 0 && !math.IsNaN(t)
	case string:
		return t != ""
	case undefined:
		return false
	}
	return true
}

// IsContainer — объект или массив (typeof === "object" и не null).
func IsContainer(v any) bool {
	switch v.(type) {
	case []any, *Object:
		return true
	}
	return false
}

// StrictEqual — === в JS: контейнеры равны только сами себе, а здесь копий нет — значит, никогда.
func StrictEqual(a, b any) bool {
	switch x := a.(type) {
	case nil:
		return b == nil
	case bool:
		y, ok := b.(bool)
		return ok && x == y
	case float64:
		y, ok := b.(float64)
		return ok && x == y
	case string:
		y, ok := b.(string)
		return ok && x == y
	case undefined:
		return IsUndefined(b)
	}
	return false
}

// Equal — jsonEquals харнесса: массивы по порядку, члены объектов в любом порядке.
func Equal(a, b any) bool {
	if StrictEqual(a, b) {
		return true
	}
	switch x := a.(type) {
	case []any:
		y, ok := b.([]any)
		if !ok || len(x) != len(y) {
			return false
		}
		for i := range x {
			if !Equal(x[i], y[i]) {
				return false
			}
		}
		return true
	case *Object:
		y, ok := b.(*Object)
		if !ok {
			return false
		}
		xk, yk := sortedKeys(x), sortedKeys(y)
		if len(xk) != len(yk) {
			return false
		}
		var xm, ym map[string]any
		if len(xk) >= 16 {
			xm = make(map[string]any, len(x.Keys))
			for i, k := range x.Keys {
				xm[k] = x.Vals[i]
			}
			ym = make(map[string]any, len(y.Keys))
			for i, k := range y.Keys {
				ym[k] = y.Vals[i]
			}
		}
		for i, k := range xk {
			if k != yk[i] {
				return false
			}
			var xv, yv any
			if xm != nil {
				xv, yv = xm[k], ym[k]
			} else {
				xv, _ = x.Get(k)
				yv, _ = y.Get(k)
			}
			if !Equal(xv, yv) {
				return false
			}
		}
		return true
	}
	return false
}

func sortedKeys(o *Object) []string {
	keys := append([]string(nil), o.Keys...)
	sort.Strings(keys)
	return keys
}

// Clone — глубокая копия (JSON.parse(JSON.stringify(v)) без undefined).
func Clone(v any) any {
	switch t := v.(type) {
	case []any:
		c := make([]any, len(t))
		for i, e := range t {
			if IsUndefined(e) {
				c[i] = nil
			} else {
				c[i] = Clone(e)
			}
		}
		return c
	case *Object:
		c := &Object{}
		for i, k := range t.Keys {
			if !IsUndefined(t.Vals[i]) {
				c.Keys = append(c.Keys, k)
				c.Vals = append(c.Vals, Clone(t.Vals[i]))
			}
		}
		return c
	}
	return v
}

// UTF16Len — длина строки в JS (единицы UTF-16).
func UTF16Len(s string) int {
	n := 0
	for _, r := range s {
		n += runeLen16(r)
	}
	return n
}

// UTF16Prefix — s.slice(0, n) в единицах UTF-16 (пара суррогатов не режется пополам: Go-строка
// её не хранит, такой символ целиком остаётся за пределом).
func UTF16Prefix(s string, n int) string {
	used := 0
	for i, r := range s {
		w := runeLen16(r)
		if used+w > n {
			return s[:i]
		}
		used += w
	}
	return s
}

// ByteLen — байты UTF-8, как utf8ByteLength харнесса.
func ByteLen(v any) (int, bool) {
	if s, ok := v.(string); ok {
		return len(s), true
	}
	s, ok := Stringify(v)
	if !ok {
		return 0, false
	}
	return len(s), true
}

var arrayIndex = func(token string) bool {
	if token == "0" {
		return true
	}
	if token == "" || token[0] < '1' || token[0] > '9' {
		return false
	}
	for i := 1; i < len(token); i++ {
		if token[i] < '0' || token[i] > '9' {
			return false
		}
	}
	return true
}

func badEscape(token string) bool {
	for i := 0; i < len(token); i++ {
		if token[i] == '~' && (i+1 >= len(token) || (token[i+1] != '0' && token[i+1] != '1')) {
			return true
		}
	}
	return false
}

func unescape(token string) string {
	return strings.ReplaceAll(strings.ReplaceAll(token, "~1", "/"), "~0", "~")
}

// ResolvePointer — resolveJsonPointer харнесса (RFC 6901).
func ResolvePointer(doc any, pointer string) (any, bool) {
	if pointer == "" {
		return doc, true
	}
	if !strings.HasPrefix(pointer, "/") {
		return nil, false
	}
	cur := doc
	for _, encoded := range strings.Split(pointer[1:], "/") {
		if badEscape(encoded) {
			return nil, false
		}
		token := unescape(encoded)
		switch t := cur.(type) {
		case []any:
			if !arrayIndex(token) {
				return nil, false
			}
			i, err := strconv.ParseUint(token, 10, 53)
			if err != nil || i >= uint64(len(t)) {
				return nil, false
			}
			cur = t[i]
		case *Object:
			v, ok := t.Get(token)
			if !ok {
				return nil, false
			}
			cur = v
		default:
			return nil, false
		}
	}
	return cur, true
}

// PointerValid — указатель пуст или начинается с / и экранирует только ~0 и ~1.
func PointerValid(pointer string) bool {
	return (pointer == "" || strings.HasPrefix(pointer, "/")) && !badEscape(pointer)
}

// SetPointer — withJsonPointerValue харнесса: копия документа, где существующий член или элемент
// по указателю заменён на v.
func SetPointer(doc any, pointer string, v any) (any, error) {
	if pointer == "" {
		return v, nil
	}
	copy := Clone(doc)
	if _, ok := ResolvePointer(copy, pointer); !ok {
		return nil, errors.New("Secret placement pointer does not resolve")
	}
	slash := strings.LastIndexByte(pointer, '/')
	parent, _ := ResolvePointer(copy, pointer[:slash])
	last := unescape(pointer[slash+1:])
	switch t := parent.(type) {
	case []any:
		i, _ := strconv.Atoi(last)
		t[i] = v
	case *Object:
		t.Set(last, v)
	}
	return copy, nil
}

func runeLen16(r rune) int {
	if r >= 0x10000 {
		return 2
	}
	return 1
}
