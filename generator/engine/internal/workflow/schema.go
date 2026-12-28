package workflow

import (
	"math"
	"regexp"
	"strings"
	"sync"
	"unicode/utf8"

	"capacitylab.dev/engine/internal/jsonv"
)

// inputValuesValid — проверка входов workflow по их JSON Schema.
// Движок проверяет подмножество 2020-12: type, enum, const, properties, required, additionalProperties,
// items, границы строк, чисел и массивов, pattern и $ref на $defs. Другое ключевое слово отвергает check
// (cli/contracts/workflow-input-schema.ts); общий список держит testdata/golden/input-schema.json.
func inputValuesValid(schema *jsonv.Object, value any) bool {
	if schema == nil {
		return false
	}
	if _, ok := value.(*jsonv.Object); !ok {
		return false
	}
	return schemaHolds(schema, schema, value, 0)
}

// schemaHolds спускается по значению, поэтому его глубина и ограничивает рекурсию. Только $ref остаётся на том же
// значении: refs считает такие переходы подряд, и их больше, чем определений, лишь у цикла.
func schemaHolds(root, s *jsonv.Object, v any, refs int) bool {
	get := func(k string) (any, bool) { return s.Get(k) }
	num := func(k string) (float64, bool) { x, ok := get(k); f, ok2 := x.(float64); return f, ok && ok2 }
	sub := func(x any, val any) bool {
		switch t := x.(type) {
		case bool:
			return t
		case *jsonv.Object:
			return schemaHolds(root, t, val, 0)
		}
		return true
	}
	if ref, ok := get("$ref"); ok {
		r, _ := ref.(string)
		if !strings.HasPrefix(r, "#/$defs/") {
			return false
		}
		defs, _ := root.Get("$defs")
		do, _ := defs.(*jsonv.Object)
		if do == nil {
			return false
		}
		target, ok := do.Get(r[len("#/$defs/"):])
		if !ok || refs > len(do.Keys) || target == false {
			return false
		}
		if to, ok := target.(*jsonv.Object); ok && !schemaHolds(root, to, v, refs+1) {
			return false
		}
	}
	if t, ok := get("type"); ok {
		types := []any{t}
		if a, ok := t.([]any); ok {
			types = a
		}
		match := false
		for _, ty := range types {
			name, _ := ty.(string)
			match = match || typeIs(name, v)
		}
		if !match {
			return false
		}
	}
	if c, ok := get("const"); ok && !jsonv.Equal(c, v) {
		return false
	}
	if e, ok := get("enum"); ok {
		list, _ := e.([]any)
		found := false
		for _, x := range list {
			found = found || jsonv.Equal(x, v)
		}
		if !found {
			return false
		}
	}
	switch t := v.(type) {
	case string:
		n := float64(utf8.RuneCountInString(t))
		if m, ok := num("minLength"); ok && n < m {
			return false
		}
		if m, ok := num("maxLength"); ok && n > m {
			return false
		}
		if p, ok := get("pattern"); ok {
			ps, _ := p.(string)
			re := schemaPattern(ps)
			if re == nil || !re.MatchString(t) {
				return false
			}
		}
	case float64:
		if m, ok := num("minimum"); ok && t < m {
			return false
		}
		if m, ok := num("maximum"); ok && t > m {
			return false
		}
		if m, ok := num("exclusiveMinimum"); ok && t <= m {
			return false
		}
		if m, ok := num("exclusiveMaximum"); ok && t >= m {
			return false
		}
		if m, ok := num("multipleOf"); ok && m > 0 && math.Abs(math.Remainder(t, m)) > 1e-9 {
			return false
		}
	case []any:
		n := float64(len(t))
		if m, ok := num("minItems"); ok && n < m {
			return false
		}
		if m, ok := num("maxItems"); ok && n > m {
			return false
		}
		if items, ok := get("items"); ok {
			for _, x := range t {
				if !sub(items, x) {
					return false
				}
			}
		}
	case *jsonv.Object:
		if req, ok := get("required"); ok {
			list, _ := req.([]any)
			for _, name := range list {
				k, _ := name.(string)
				if _, ok := t.Get(k); !ok {
					return false
				}
			}
		}
		props, _ := get("properties")
		po, _ := props.(*jsonv.Object)
		extra, hasExtra := get("additionalProperties")
		for i, k := range t.Keys {
			if po != nil {
				if ps, ok := po.Get(k); ok {
					if !sub(ps, t.Vals[i]) {
						return false
					}
					continue
				}
			}
			if hasExtra && !sub(extra, t.Vals[i]) {
				return false
			}
		}
	}
	return true
}

// schemaPatterns — шаблоны `pattern` схемы входов разбираются при загрузке плана; шаблон, которого
// нет в RE2 (просмотр вперёд, обратные ссылки), отклоняет план.
var schemaPatterns = struct {
	sync.Mutex
	m map[string]*regexp.Regexp
}{m: map[string]*regexp.Regexp{}}

func schemaPattern(p string) *regexp.Regexp {
	schemaPatterns.Lock()
	defer schemaPatterns.Unlock()
	re, ok := schemaPatterns.m[p]
	if !ok {
		re, _ = regexp.Compile(p)
		schemaPatterns.m[p] = re
	}
	return re
}

// checkSchemaPatterns обходит только подсхемы: `pattern` внутри default, const или enum — данные.
func checkSchemaPatterns(where string, v any) error {
	s, ok := v.(*jsonv.Object)
	if !ok {
		return nil
	}
	if p, ok := s.Get("pattern"); ok {
		if ps, ok := p.(string); ok && schemaPattern(ps) == nil {
			return regexError(where+" input schema", ps)
		}
	}
	subschemas := []any{}
	for _, key := range []string{"items", "additionalProperties"} {
		if sub, ok := s.Get(key); ok {
			subschemas = append(subschemas, sub)
		}
	}
	for _, key := range []string{"properties", "$defs"} {
		named, _ := s.Get(key)
		if o, ok := named.(*jsonv.Object); ok {
			subschemas = append(subschemas, o.Vals...)
		}
	}
	for _, sub := range subschemas {
		if err := checkSchemaPatterns(where, sub); err != nil {
			return err
		}
	}
	return nil
}

func typeIs(name string, v any) bool {
	switch name {
	case "string":
		_, ok := v.(string)
		return ok
	case "number":
		_, ok := v.(float64)
		return ok
	case "integer":
		f, ok := v.(float64)
		return ok && f == math.Trunc(f)
	case "boolean":
		_, ok := v.(bool)
		return ok
	case "null":
		return v == nil
	case "array":
		_, ok := v.([]any)
		return ok
	case "object":
		_, ok := v.(*jsonv.Object)
		return ok
	}
	return false
}
