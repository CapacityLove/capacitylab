// Package schedule — пейсер открытой модели (openspec/changes/archive/2026-12-13-own-generator, «Расписание»): чистая
// функция «фазы и номер тика → время». Полка — равный шаг, рампа — интеграл линейно меняющейся
// частоты. Тик k фазы идёт в момент t, где число итераций с начала фазы N(t) = k; тики с t < длины
// фазы входят в план, так что planned фазы — число таких k.
//
// Пуассоновские интервалы (design.md, «Расписание») — Cursor с poisson: столько же тиков фазы, но в случайные
// моменты с той же частотой.
package schedule

import (
	"hash/fnv"
	"math"
	"math/rand/v2"
	"time"
)

// Phase — отрезок расписания плана load-plan/1: частота меняется линейно от StartRateMilli до
// RateMilli (тысячные итерации в секунду) за DurationSeconds, начиная через StartsAfterSeconds.
type Phase struct {
	ID                 string
	StartsAfterSeconds int64
	DurationSeconds    int64
	StartRateMilli     int64
	RateMilli          int64
}

// Planned — сколько тиков запланировано в фазе.
func Planned(p Phase) int64 {
	total := float64(p.StartRateMilli+p.RateMilli) / 2000 * float64(p.DurationSeconds)
	if total <= 0 {
		return 0
	}
	n := int64(math.Ceil(total))
	// Тик с N(t) = k ровно в конце фазы (t = длина) в план не входит.
	for n > 0 && offset(p, n-1) >= time.Duration(p.DurationSeconds)*time.Second {
		n--
	}
	return n
}

// Cursor — тики одной фазы по порядку номеров. Равномерный тик k — момент, когда план набирает k итераций (offset). Пуассоновские: Planned(p) моментов,
// распределённых как пуассоновский поток с частотой фазы при условии, что их ровно Planned(p): k-й из n упорядоченных
// равномерных U(k) на [0, 1) (1 − U(k+1) = (1 − U(k))·V^(1/(n−k)), V равномерно на (0, 1]) переводится во время
// обращением интеграла частоты, N(t) = U(k)·N(D). Так рампа идёт за своей частотой (неоднородный поток), число тиков,
// учёт и цена — как у равномерных, а интервалы на полке — экспоненциальные со средним 1/частота. Генератор засеян от
// seed и id фазы: повтор прогона даёт те же моменты, а части прогона (сегменты) строят один и тот же поток и берут
// из него свои номера k. Cursor идёт вперёд за O(1) на тик; шаг назад пересчитывает фазу с начала.
type Cursor struct {
	p       Phase
	planned int64
	poisson bool
	seed    uint64
	rng     *rand.Rand
	idx     int64   // номер последнего вычисленного пуассоновского тика; −1 — ещё ни одного
	logRest float64 // ln(1 − U(idx))
	last    time.Duration
}

// NewCursor — тики фазы p; poisson — пуассоновские интервалы, засеянные seed (Seed) и id фазы.
func NewCursor(p Phase, seed uint64, poisson bool) *Cursor {
	c := &Cursor{p: p, planned: Planned(p), poisson: poisson, seed: Seed(p.ID) ^ seed}
	c.reset()
	return c
}

// Seed — засев генератора из строк (id прогона, workflow): FNV-1a 64 с разделителем.
func Seed(parts ...string) uint64 {
	h := fnv.New64a()
	for _, s := range parts {
		_, _ = h.Write([]byte(s))
		_, _ = h.Write([]byte{0})
	}
	return h.Sum64()
}

func (c *Cursor) reset() {
	c.idx, c.logRest, c.last = -1, 0, 0
	if c.poisson {
		c.rng = rand.New(rand.NewPCG(c.seed, c.seed^0x9e3779b97f4a7c15)) //nolint:gosec // расписание, не секрет
	}
}

// Planned — сколько тиков в фазе (как Planned(p)).
func (c *Cursor) Planned() int64 { return c.planned }

// At — время тика k (с нуля) фазы от начала прогона; ok = false, если такого тика в фазе нет.
func (c *Cursor) At(k int64) (time.Duration, bool) {
	if k < 0 || k >= c.planned {
		return 0, false
	}
	start := time.Duration(c.p.StartsAfterSeconds) * time.Second
	if !c.poisson {
		return start + offset(c.p, k), true
	}
	if k < c.idx {
		c.reset()
	}
	total := float64(c.p.StartRateMilli+c.p.RateMilli) / 2000 * float64(c.p.DurationSeconds)
	end := time.Duration(c.p.DurationSeconds) * time.Second
	for c.idx < k {
		c.idx++
		v := 1 - c.rng.Float64() // (0, 1]: логарифм конечен
		c.logRest += math.Log(v) / float64(c.planned-c.idx)
		c.last = min(offsetOf(c.p, -math.Expm1(c.logRest)*total), end-1)
	}
	return start + c.last, true
}

// offset решает N(t) = k для N(t) = r0·t + (r1 − r0)·t²/(2D) в устойчивой форме t = 2k / (r0 + √(r0² + 2k(r1 − r0)/D)).
func offset(p Phase, k int64) time.Duration { return offsetOf(p, float64(k)) }

// offsetOf — то же для дробного числа итераций x.
func offsetOf(p Phase, x float64) time.Duration {
	if x == 0 {
		return 0
	}
	r0 := float64(p.StartRateMilli) / 1000
	r1 := float64(p.RateMilli) / 1000
	d := float64(p.DurationSeconds)
	disc := r0*r0 + 2*x*(r1-r0)/d
	if disc < 0 {
		// Убывающая рампа не набирает k итераций: тик за пределами фазы.
		return time.Duration(math.MaxInt64)
	}
	seconds := 2 * x / (r0 + math.Sqrt(disc))
	return time.Duration(math.Round(seconds * float64(time.Second)))
}
