package summary

import (
	"math"
	"os"
	"runtime"
	"runtime/metrics"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Пороги самоконтроля (design.md, «Самоконтроль генератора»).
const (
	// InvalidSecondMs — секунда недостоверна, если p99 планировщика Go или p99 задержки отправки её окна больше.
	InvalidSecondMs = 5.0
	// DispatchWindowTicks и DispatchWindowSeconds — окно суда задержки отправки: секунды подряд, пока в окне
	// меньше 100 тиков, но не длиннее 5 s. На 22 тиках в секунду p99 секунды — это просто худший тик.
	DispatchWindowTicks   = 100
	DispatchWindowSeconds = 5
	// InvalidStageShare — ступень недостоверна, если недостоверных секунд больше этой доли.
	InvalidStageShare = 0.05
	// MinInvalidSeconds — и не меньше стольких секунд: одна поздняя секунда короткой ступени (1 из 10) — шум.
	MinInvalidSeconds = 3
	// UnsentDispatchShare — или если unsent_dispatch больше этой доли плана.
	UnsentDispatchShare = 0.01
)

// SelfSample — одна секунда самоконтроля. Задержку отправки судит Collector по окну тиков (invalidSeconds).
type SelfSample struct {
	SchedP99Ms float64
	// CPUPct — процент всей машины (все vCPU), как в замере 5a.
	CPUPct float64
	RSSMB  float64
}

// StageUnreliable — ступень недостоверна: больше 5% и не меньше 3 секунд недостоверны или unsent_dispatch больше
// 1% плана.
// Ожидание слота и тики без слота сюда не входят: это поведение цели.
func StageUnreliable(seconds, invalidSeconds, planned, unsentDispatch int64) bool {
	return SecondsUnreliable(float64(seconds), float64(invalidSeconds)) || DispatchUnreliable(float64(planned), unsentDispatch)
}

// SecondsUnreliable — недостоверных секунд больше 5% и не меньше 3. Доли — делением, как в TS.
func SecondsUnreliable(seconds, invalidSeconds float64) bool {
	return seconds > 0 && invalidSeconds >= MinInvalidSeconds && invalidSeconds/seconds > InvalidStageShare
}

// DispatchUnreliable — unsent_dispatch больше 1% плана.
func DispatchUnreliable(planned float64, unsentDispatch int64) bool {
	return planned > 0 && float64(unsentDispatch)/planned > UnsentDispatchShare
}

const schedMetric = "/sched/latencies:seconds"

// Sampler снимает самоконтроль раз в секунду: p99 задержки планировщика за прошедшую секунду (разность
// накопительной гистограммы runtime/metrics), CPU процесса и RSS. Не потокобезопасен: один владелец-цикл.
type Sampler struct {
	sample   []metrics.Sample
	prev     []uint64
	prevCPU  time.Duration
	prevWall time.Time
	vcpu     int
}

// NewSampler запоминает начальные значения: первая секунда считается от этого момента.
func NewSampler() *Sampler {
	s := &Sampler{sample: []metrics.Sample{{Name: schedMetric}}, vcpu: runtime.NumCPU()}
	metrics.Read(s.sample)
	if s.sample[0].Value.Kind() == metrics.KindFloat64Histogram {
		s.prev = append([]uint64(nil), s.sample[0].Value.Float64Histogram().Counts...)
	}
	s.prevCPU, s.prevWall = cpuTime(), time.Now()
	return s
}

// Sample снимает секунду.
func (s *Sampler) Sample() SelfSample {
	out := SelfSample{RSSMB: rssMB()}
	metrics.Read(s.sample)
	if s.sample[0].Value.Kind() == metrics.KindFloat64Histogram {
		h := s.sample[0].Value.Float64Histogram()
		out.SchedP99Ms = r3(deltaP99(h.Counts, s.prev, h.Buckets) * 1000)
		s.prev = append(s.prev[:0], h.Counts...)
	}
	now, cpu := time.Now(), cpuTime()
	if wall := now.Sub(s.prevWall).Seconds(); wall > 0 && s.vcpu > 0 {
		out.CPUPct = r3(100 * (cpu - s.prevCPU).Seconds() / wall / float64(s.vcpu))
	}
	s.prevCPU, s.prevWall = cpu, now
	return out
}

// deltaP99 — p99 разности двух накопительных гистограмм, верхняя граница корзины (у последней — нижняя).
func deltaP99(counts, prev []uint64, buckets []float64) float64 {
	// Разность без переполнения: длины могут разойтись, а счётчик — оказаться меньше прежнего.
	delta := func(i int) uint64 {
		if i < len(prev) {
			if counts[i] < prev[i] {
				return 0
			}
			return counts[i] - prev[i]
		}
		return counts[i]
	}
	var total uint64
	for i := range counts {
		total += delta(i)
	}
	if total == 0 {
		return 0
	}
	rank := uint64(math.Ceil(0.99 * float64(total)))
	var seen uint64
	for i := range counts {
		seen += delta(i)
		if seen >= rank {
			if i+1 >= len(buckets) {
				return buckets[len(buckets)-1]
			}
			if up := buckets[i+1]; !math.IsInf(up, 0) {
				return up
			}
			return buckets[i]
		}
	}
	return 0
}

func cpuTime() time.Duration {
	var ru syscall.Rusage
	_ = syscall.Getrusage(syscall.RUSAGE_SELF, &ru)
	return time.Duration(ru.Utime.Nano() + ru.Stime.Nano())
}

// rssMB — резидентная память процесса из /proc/self/statm (Linux); вне Linux — 0.
func rssMB() float64 {
	b, err := os.ReadFile("/proc/self/statm")
	if err != nil {
		return 0
	}
	f := strings.Fields(string(b))
	if len(f) < 2 {
		return 0
	}
	pages, err := strconv.ParseFloat(f[1], 64)
	if err != nil {
		return 0
	}
	return r3(pages * float64(os.Getpagesize()) / (1 << 20))
}
