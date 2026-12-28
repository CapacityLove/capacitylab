// Package verdict — вердикт ступени по доле (design.md, «Вердикт ступени: четыре исхода»): 95% интервал
// Уилсона для доли «хороших» ответов против порога. Те же правила обязан давать shared/analysis/verdict.ts.
package verdict

import "math"

// Z — квантиль нормального распределения для двустороннего 95% интервала.
const Z = 1.959963984540054

// Outcome — исход ступени по одному SLO.
type Outcome string

const (
	Pass         Outcome = "pass"
	Fail         Outcome = "fail"
	Inconclusive Outcome = "inconclusive"
	TooFew       Outcome = "too_few"
	// Unmeasured — в сводке нет того, что судит SLO: ни одного замера и ни одного нарушения. Это не pass.
	Unmeasured Outcome = "unmeasured"
)

// Wilson — 95% интервал Уилсона для доли good из n.
func Wilson(good, n uint64) (lo, hi float64) {
	if n == 0 {
		return 0, 1
	}
	nf := float64(n)
	p := float64(good) / nf
	z2 := Z * Z
	den := 1 + z2/nf
	center := (p + z2/(2*nf)) / den
	half := Z * math.Sqrt(p*(1-p)/nf+z2/(4*nf*nf)) / den
	return math.Max(0, center-half), math.Min(1, center+half)
}

// MinSample — наименьшее n, при котором pass вообще возможен: n/(n+z²) ≥ target ⇔ n ≥ target·z²/(1−target).
// 73 для 0,95 и 381 для 0,99.
func MinSample(target float64) uint64 {
	if !(target > 0 && target < 1) {
		panic("verdict: target must be in (0, 1)")
	}
	return uint64(math.Ceil(target*Z*Z/(1-target) - 1e-9))
}

// Judge — исход для утверждения «доля good из n ≥ target» (p95 < T: good — ответы ≤ T, target 0,95).
func Judge(good, n uint64, target float64) Outcome {
	if n < MinSample(target) {
		return TooFew
	}
	lo, hi := Wilson(good, n)
	switch {
	case lo >= target:
		return Pass
	case hi < target:
		return Fail
	default:
		return Inconclusive
	}
}
