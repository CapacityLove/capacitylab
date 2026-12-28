package histogram

import (
	"math"
	"testing"
)

func TestIndexBoundaries(t *testing.T) {
	for _, c := range []struct {
		v    float64
		want int32
	}{{1, -1}, {2, 127}, {1.0000001, 0}, {4, 255}} {
		if got := Index(c.v); got != c.want {
			t.Fatalf("Index(%v) = %d, want %d", c.v, got, c.want)
		}
	}
	for _, v := range []float64{1.3, 17, 1234.5, 987654} {
		i := Index(v)
		if !(LowerBound(i) < v*(1+1e-12) && v <= LowerBound(i+1)*(1+1e-12)) {
			t.Fatalf("%v outside bucket %d", v, i)
		}
	}
}

func TestQuantileErrorWithinScale7(t *testing.T) {
	var h Histogram
	for v := 1; v <= 100_000; v++ {
		h.Record(float64(v))
	}
	for _, q := range []float64{0.5, 0.95, 0.99} {
		want := q * 100_000
		if got := h.Quantile(q); math.Abs(got-want)/want > 0.003 {
			t.Fatalf("p%v = %v, want ~%v", q*100, got, want)
		}
	}
	if h.Quantile(1) != 100_000 || h.Quantile(0) != 1 {
		t.Fatalf("edges %v %v", h.Quantile(0), h.Quantile(1))
	}
}

func TestMergeEqualsRecordingTogether(t *testing.T) {
	var a, b, all Histogram
	for v := 1.0; v < 5000; v *= 1.01 {
		a.Record(v)
		all.Record(v)
	}
	for v := 0.5; v < 9e6; v *= 1.7 {
		b.Record(v)
		all.Record(v)
	}
	b.Record(0)
	all.Record(0)
	a.Merge(&b)
	if a.Count != all.Count || a.ZeroCount != all.ZeroCount || a.Min != all.Min || a.Max != all.Max ||
		math.Abs(a.Sum-all.Sum) > 1e-6*all.Sum || a.Offset != all.Offset || len(a.Buckets) != len(all.Buckets) {
		t.Fatalf("merge differs: %+v vs %+v", a.Count, all.Count)
	}
	for k := range a.Buckets {
		if a.Buckets[k] != all.Buckets[k] {
			t.Fatalf("bucket %d: %d vs %d", k, a.Buckets[k], all.Buckets[k])
		}
	}
}

func TestIndexNextToPowersOfTwo(t *testing.T) {
	for e := -30; e <= 30; e++ {
		p := math.Ldexp(1, e)
		if got := Index(math.Nextafter(p, math.Inf(1))); got != int32(e*128) {
			t.Fatalf("just above 2^%d: %d, want %d", e, got, e*128)
		}
		if got := Index(math.Nextafter(p, 0)); got != int32(e*128-1) {
			t.Fatalf("just below 2^%d: %d, want %d", e, got, e*128-1)
		}
	}
}

func TestNonFiniteValuesAreIgnored(t *testing.T) {
	var h Histogram
	h.Record(math.NaN())
	h.Record(math.Inf(1))
	h.Record(5)
	if h.Count != 1 || h.Max != 5 || !math.IsNaN(h.Quantile(math.NaN())) {
		t.Fatalf("%+v", h)
	}
}
