package jsonpath

import (
	"os"
	"testing"

	"capacitylab.dev/engine/internal/jsonv"
)

// Официальный набор RFC 9535 целиком: движок, в отличие от padvinder харнесса, с ним не расходится.
func TestRFC9535ComplianceSuite(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/rfc9535-cts/cts.json")
	if err != nil {
		t.Fatal(err)
	}
	v, err := jsonv.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	tests, _ := v.(*jsonv.Object).Get("tests")
	passed := 0
	for _, tc := range tests.([]any) {
		c := tc.(*jsonv.Object)
		get := func(k string) any { x, _ := c.Get(k); return x }
		name, sel := get("name").(string), get("selector").(string)
		q, err := Compile(sel)
		if get("invalid_selector") == true {
			if err == nil {
				t.Errorf("%s: %q must be invalid", name, sel)
				continue
			}
			passed++
			continue
		}
		if err != nil {
			t.Errorf("%s: %q: %v", name, sel, err)
			continue
		}
		got, err := q.Select(get("document"))
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		var wants []any
		if r, ok := c.Get("result"); ok {
			wants = []any{r}
		} else {
			wants = get("results").([]any)
		}
		ok := false
		for _, w := range wants {
			ok = ok || jsonv.Equal(got, w)
		}
		if !ok {
			t.Errorf("%s: %q got %s want %s", name, sel, jsonv.MustStringify(got), jsonv.MustStringify(wants))
			continue
		}
		passed++
	}
	if passed != 753 {
		t.Fatalf("passed %d of 753", passed)
	}
}
