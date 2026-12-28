package verdict

import "testing"

func TestMinSampleComesFromWilson(t *testing.T) {
	if got := MinSample(0.95); got != 73 {
		t.Fatalf("p95 min %d", got)
	}
	if got := MinSample(0.99); got != 381 {
		t.Fatalf("p99 min %d", got)
	}
	if lo, _ := Wilson(72, 72); lo >= 0.95 {
		t.Fatalf("72 clean answers already pass: %v", lo)
	}
	if lo, _ := Wilson(73, 73); lo < 0.95 {
		t.Fatalf("73 clean answers do not pass: %v", lo)
	}
}

func TestFourOutcomes(t *testing.T) {
	for _, c := range []struct {
		good, n uint64
		want    Outcome
	}{
		{72, 72, TooFew},
		{73, 73, Pass},
		{20, 20, TooFew},
		{377, 400, Inconclusive},
		{390, 400, Pass},
		{350, 400, Fail},
	} {
		if got := Judge(c.good, c.n, 0.95); got != c.want {
			t.Fatalf("%d/%d: %s, want %s", c.good, c.n, got, c.want)
		}
	}
}
