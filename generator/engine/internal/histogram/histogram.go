// Package histogram — экспоненциальная гистограмма OTel с фиксированным scale 7 (design.md, «Сводка»):
// граница корзины i — base^i, base = 2^(2^-7); относительная ошибка квантиля ≤ ~0,27%.
// Значения — микросекунды (> 0); ноль и отрицательные идут в ZeroCount.
package histogram

import (
	"math"
	"time"
)

// Scale — фиксированная точность гистограмм движка.
const Scale = 7

var scaleFactor = math.Ldexp(math.Log2E, Scale) // 2^scale / ln 2

// Histogram хранит положительные корзины плотным срезом от Offset.
type Histogram struct {
	Count     uint64   `json:"n,omitempty"`
	ZeroCount uint64   `json:"z,omitempty"`
	Sum       float64  `json:"s,omitempty"`
	Min       float64  `json:"lo,omitempty"`
	Max       float64  `json:"hi,omitempty"`
	Offset    int32    `json:"o,omitempty"`
	Buckets   []uint64 `json:"b,omitempty"`
}

// Index — номер корзины значения v > 0: корзина i содержит (base^i, base^(i+1)].
func Index(v float64) int32 {
	frac, exp := math.Frexp(v)
	if frac == 0.5 {
		// Точная степень двойки лежит на верхней границе корзины.
		return int32((exp-1)<<Scale) - 1
	}
	// Логарифм только мантиссы: без потери точности у больших и малых порядков.
	lo := int32((exp-1)<<Scale) - 1
	i := lo + int32(math.Ceil(math.Log2(2*frac)*(1<<Scale)))
	return min(max(i, lo), int32(exp<<Scale)-1)
}

// LowerBound — нижняя граница корзины i.
func LowerBound(i int32) float64 {
	return math.Exp(float64(i) / scaleFactor)
}

// Micros — длительность в единицах гистограммы: микросекунды, дробные.
func Micros(d time.Duration) float64 { return float64(d) / float64(time.Microsecond) }

// Record добавляет значение.
func (h *Histogram) Record(v float64) {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return // не значение времени: не портим счётчики и не раздуваем корзины
	}
	if h.Count == 0 || v < h.Min {
		h.Min = v
	}
	if h.Count == 0 || v > h.Max {
		h.Max = v
	}
	h.Count++
	h.Sum += v
	if v <= 0 {
		h.ZeroCount++
		return
	}
	h.add(Index(v), 1)
}

// add кладёт n в корзину i, расширяя плотный срез.
func (h *Histogram) add(i int32, n uint64) {
	switch {
	case len(h.Buckets) == 0:
		h.Offset = i
		h.Buckets = []uint64{0}
	case i < h.Offset:
		grow := make([]uint64, int(h.Offset-i)+len(h.Buckets))
		copy(grow[h.Offset-i:], h.Buckets)
		h.Buckets, h.Offset = grow, i
	case int(i-h.Offset) >= len(h.Buckets):
		h.Buckets = append(h.Buckets, make([]uint64, int(i-h.Offset)-len(h.Buckets)+1)...)
	}
	h.Buckets[i-h.Offset] += n
}

// Merge добавляет другую гистограмму того же scale (части прогона, секунды ступени).
func (h *Histogram) Merge(o *Histogram) {
	if o.Count == 0 {
		return
	}
	if h.Count == 0 || o.Min < h.Min {
		h.Min = o.Min
	}
	if h.Count == 0 || o.Max > h.Max {
		h.Max = o.Max
	}
	h.Count += o.Count
	h.ZeroCount += o.ZeroCount
	h.Sum += o.Sum
	for k, n := range o.Buckets {
		if n != 0 {
			h.add(o.Offset+int32(k), n)
		}
	}
}

// Above — сколько значений больше v, с точностью до корзины.
func (h *Histogram) Above(v float64) int64 {
	if v <= 0 {
		return int64(h.Count)
	}
	var n uint64
	for k := max(int(Index(v)-h.Offset)+1, 0); k < len(h.Buckets); k++ {
		n += h.Buckets[k]
	}
	return int64(n)
}

// Quantile — оценка q-квантиля (0..1): середина корзины по геометрии, зажатая в [Min, Max].
func (h *Histogram) Quantile(q float64) float64 {
	if h.Count == 0 {
		return math.NaN()
	}
	if math.IsNaN(q) {
		return math.NaN()
	}
	q = math.Max(0, math.Min(1, q))
	rank := uint64(math.Ceil(q * float64(h.Count)))
	if rank == 0 {
		rank = 1
	}
	if rank <= h.ZeroCount {
		return math.Min(0, h.Max)
	}
	seen := h.ZeroCount
	for k, n := range h.Buckets {
		seen += n
		if seen >= rank {
			i := h.Offset + int32(k)
			mid := math.Sqrt(LowerBound(i) * LowerBound(i+1))
			return math.Max(h.Min, math.Min(h.Max, mid))
		}
	}
	return h.Max
}
