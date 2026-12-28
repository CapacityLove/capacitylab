package jsonv

import (
	"strings"
	"testing"
)

func TestParseObjectLargeAndDuplicateKey(t *testing.T) {
	var b strings.Builder
	b.WriteByte('{')
	for i := 0; i < 20; i++ {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(`"k`)
		b.WriteByte(byte('0' + i/10))
		b.WriteByte(byte('0' + i%10))
		b.WriteString(`":`)
		b.WriteByte(byte('0' + i%10))
	}
	b.WriteString(`,"k05":105}`)
	v, err := Parse([]byte(b.String()))
	if err != nil {
		t.Fatal(err)
	}
	o := v.(*Object)
	if len(o.Keys) != 20 || o.Keys[5] != "k05" || o.Keys[19] != "k19" {
		t.Fatalf("keys %v", o.Keys)
	}
	if got, _ := o.Get("k05"); got != float64(105) {
		t.Fatalf("duplicate k05 = %v", got)
	}
	if got, _ := o.Get("k10"); got != float64(0) {
		t.Fatalf("k10 = %v", got)
	}
}

func TestEqualLargeObjects(t *testing.T) {
	build := func(flip bool, change int) *Object {
		o := NewObject()
		for n := 0; n < 20; n++ {
			i := n
			if flip {
				i = 19 - n
			}
			o.Set("k"+string(rune('0'+i/10))+string(rune('0'+i%10)), float64(i))
		}
		if change >= 0 {
			o.Set("k"+string(rune('0'+change/10))+string(rune('0'+change%10)), float64(99))
		}
		return o
	}
	if !Equal(build(false, -1), build(true, -1)) {
		t.Fatal("same keys should be equal regardless of order")
	}
	if Equal(build(false, -1), build(true, 15)) {
		t.Fatal("different value should not be equal")
	}
}

// SetPointer меняет существующее место в копии документа и отказывает там же, где ResolvePointer.
func TestSetPointer(t *testing.T) {
	doc, err := Parse([]byte(`{"a":[1,{"b/c":2}],"":3}`))
	if err != nil {
		t.Fatal(err)
	}
	for pointer, want := range map[string]string{
		"": `"x"`, "/": `{"a":[1,{"b/c":2}],"":"x"}`, "/a": `{"a":"x","":3}`, "/a/0": `{"a":["x",{"b/c":2}],"":3}`,
		"/a/1/b~1c": `{"a":[1,{"b/c":"x"}],"":3}`,
	} {
		got, err := SetPointer(doc, pointer, "x")
		if err != nil || MustStringify(got) != want {
			t.Errorf("%q: %v %v, want %s", pointer, got, err, want)
		}
	}
	for _, pointer := range []string{"/no", "/a/2", "/a/01", "/a/-1", "/a/0/x", "/no/x"} {
		if got, err := SetPointer(doc, pointer, "x"); err == nil {
			t.Errorf("%q: %s", pointer, MustStringify(got))
		}
	}
	if got := MustStringify(doc); got != `{"a":[1,{"b/c":2}],"":3}` {
		t.Errorf("the document changed: %s", got)
	}
}
