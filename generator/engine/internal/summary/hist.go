package summary

import (
	"math"

	"capacitylab.dev/engine/internal/histogram"
)

// Hist — гистограмма в кодировке OTel для summary/2 (`Histogram` в shared/analysis/summary.ts): счётчики подряд с
// offset, пустые корзины по краям опущены. Корзины лежат в 0,5 µs…2^40 µs: всё, что за краями, ложится в
// крайнюю корзину.
type Hist struct {
	Scale  int      `json:"scale"`
	Offset int32    `json:"offset"`
	Counts []uint64 `json:"counts"`
	Zero   uint64   `json:"zero,omitempty"`
}

// Encode — encode для вердикта по ходу прогона (ступень нужной длины).
func Encode(h *histogram.Histogram, scale int) *Hist { return encode(h, scale) }

// encode переводит гистограмму движка (scale 7) в scale ≤ 7. Пустая или scale < 0 — nil.
func encode(h *histogram.Histogram, scale int) *Hist {
	if h == nil || h.Count == 0 || scale < 0 {
		return nil
	}
	shift := histogram.Scale - scale
	lo, hi := -(int32(1) << scale), 40*(int32(1)<<scale)-1
	var counts []uint64
	first := int32(0)
	for k, n := range h.Buckets {
		if n == 0 {
			continue
		}
		// Сдвиг вправо — пол, как у понижения scale в OTel и shared/analysis/histogram.ts. Корзины идут по
		// возрастанию, поэтому i не меньше first.
		i := min(max((h.Offset+int32(k))>>shift, lo), hi)
		if counts == nil {
			first, counts = i, []uint64{0}
		} else if int(i-first) >= len(counts) {
			counts = append(counts, make([]uint64, int(i-first)-len(counts)+1)...)
		}
		counts[i-first] += n
	}
	if counts == nil {
		counts = []uint64{}
	}
	return &Hist{Scale: scale, Offset: first, Counts: counts, Zero: h.ZeroCount}
}

// CountAtMost — сколько ответов не дольше ms (histogramCountAtMost в shared/analysis/histogram.ts).
func CountAtMost(h *Hist, ms float64) uint64 {
	if h == nil {
		return 0
	}
	us := ms * 1000
	if !(us > 0) {
		return h.Zero
	}
	position := math.Log2(us) * math.Ldexp(1, h.Scale)
	good := float64(h.Zero)
	for k, c := range h.Counts {
		fraction := math.Min(1, math.Max(0, position-float64(h.Offset+int32(k))))
		good += float64(float64(c) * fraction)
	}
	return uint64(math.Floor(good + 1e-9))
}

// quantileMs — квантиль в миллисекундах, 0 у пустой гистограммы, три знака.
func quantileMs(h *histogram.Histogram, q float64) float64 {
	if h == nil || h.Count == 0 {
		return 0
	}
	return r3(math.Max(0, h.Quantile(q)) / 1000)
}

func r3(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return math.Round(v*1000) / 1000
}

func r2(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return math.Round(v*100) / 100
}
