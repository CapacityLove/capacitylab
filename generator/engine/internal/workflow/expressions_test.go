package workflow

import (
	"bytes"
	"encoding/json"
	"flag"
	"os"
	"testing"

	"capacitylab.dev/engine/internal/jsonv"
)

const expressionsGolden = "../../testdata/golden/expressions.json"

var update = flag.Bool("update", false, "записать ожидаемое в testdata/golden/expressions.json из движка")

// Корпус выражений (testdata/golden/expressions.json): значения $response.*, $request.*, селекторы
// JSONPath, JSON Pointer и XPath, сравнения условий и подстановка {$...}. Входы пишет
// cli/test/engine-corpus.test.ts, ожидаемое (value, absent или error) — движок с -update (design.md,
// «Общий корпус»).
func TestExpressionCorpus(t *testing.T) {
	raw, err := os.ReadFile(expressionsGolden)
	if err != nil {
		t.Fatal(err)
	}
	doc, err := jsonv.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	corpus := doc.(*jsonv.Object)
	get := func(o any, k string) any {
		v, ok := o.(*jsonv.Object).Get(k)
		if !ok {
			return jsonv.Undefined
		}
		return v
	}
	captured := func(v any, err error) *jsonv.Object {
		o := jsonv.NewObject()
		switch {
		case err != nil:
			o.Set("error", err.Error())
		case jsonv.IsUndefined(v):
			o.Set("absent", true)
		default:
			o.Set("value", v)
		}
		return o
	}
	results := []string{"value", "absent", "error"}
	same := func(kind string, i int, got *jsonv.Object, want any) {
		w := want.(*jsonv.Object)
		if *update {
			keys, vals := w.Keys[:0:0], w.Vals[:0:0]
			for j, k := range w.Keys {
				if k != "value" && k != "absent" && k != "error" {
					keys, vals = append(keys, k), append(vals, w.Vals[j])
				}
			}
			w.Keys, w.Vals = keys, vals
			for j, k := range got.Keys {
				w.Set(k, got.Vals[j])
			}
			return
		}
		expected := 0
		for _, k := range results {
			if _, ok := w.Get(k); ok {
				expected++
			}
		}
		if expected != 1 {
			t.Errorf("%s %d %s: no expected result: run bun run engine-corpus", kind, i, jsonv.MustStringify(get(want, "selector")))
			return
		}
		for _, k := range results {
			gv, gok := got.Get(k)
			wv, wok := w.Get(k)
			if gok != wok || (gok && !jsonv.Equal(gv, wv)) {
				t.Errorf("%s %d %s: got %s want %s (run bun run engine-corpus)", kind, i, jsonv.MustStringify(get(want, "selector")),
					jsonv.MustStringify(got), jsonv.MustStringify(want))
				return
			}
		}
	}
	view := func(response any, request any) *respView {
		resp := &Response{Status: int(get(response, "status").(float64))}
		if h, ok := get(response, "headers").(*jsonv.Object); ok {
			for i, k := range h.Keys {
				resp.Header = append(resp.Header, Header{k, h.Vals[i].(string)})
			}
		}
		rv := &respView{resp: resp, body: get(response, "body").(string)}
		if request != nil {
			obj := func(k string) *jsonv.Object { o, _ := get(request, k).(*jsonv.Object); return o }
			rv.req = &requestView{url: get(request, "url").(string), method: get(request, "method").(string),
				path: obj("path"), query: obj("query"), header: obj("header"), body: get(request, "body")}
		}
		return rv
	}
	n := 0
	rv := view(get(corpus, "response"), get(corpus, "request"))
	for i, c := range get(corpus, "selectors").([]any) {
		v, err := rv.selectorValue(compileRespSel(get(c, "selector")))
		same("selector", i, captured(v, err), c)
		n++
	}
	for i, c := range get(corpus, "htmlSelectors").([]any) {
		v, err := view(get(corpus, "html"), nil).selectorValue(compileRespSel(get(c, "selector")))
		same("html selector", i, captured(v, err), c)
		n++
	}
	for i, c := range get(corpus, "comparisons").([]any) {
		ok, err := compareCondition(get(c, "left"), get(c, "op").(string), get(c, "right"), true)
		same("comparison", i, captured(ok, err), c)
		n++
	}
	scope := get(corpus, "scope")
	for i, c := range get(corpus, "interpolations").([]any) {
		s, err := interpolate(get(c, "text").(string), func(e string) (any, error) { return get(scope, e), nil }, 64)
		var v any = s
		same("interpolation", i, captured(v, err), c)
		n++
	}
	if *update {
		var b bytes.Buffer
		if err := json.Indent(&b, []byte(jsonv.MustStringify(corpus)), "", " "); err != nil {
			t.Fatal(err)
		}
		b.WriteByte('\n')
		if err := os.WriteFile(expressionsGolden, b.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	t.Logf("expressions: %d fixtures", n)
}
