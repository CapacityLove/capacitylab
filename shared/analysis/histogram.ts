// Гистограмма времени ответа в формате OpenTelemetry: base-2 экспоненциальная, значения в микросекундах.
// Корзина `i` при масштабе `scale` держит времена в (base^i, base^(i+1)], base = 2^(2^-scale). Своему
// генератору — scale 7 (ошибка 0,54%); сводки прежнего генератора переведены в D1 в scale 3 (задача 22a).
// Гистограммы машин и регионов складываются, и перцентиль читается из суммы: усреднять готовые
// перцентили машин нельзя.

export type Histogram = {
  readonly scale: number
  /** Индекс корзины первого счётчика. */
  readonly offset: number
  /** Счётчики корзин подряд с `offset`; пустые по краям опущены. */
  readonly counts: ReadonlyArray<number>
  /** Ответы за 0 µs. */
  readonly zero?: number
}

/** Корзина значения `us` (> 0) при масштабе `scale`. */
export const bucketIndex = (us: number, scale: number): number => Math.ceil(Math.log2(us) * 2 ** scale) - 1

/** Нижняя граница корзины, µs. */
const lowerBound = (index: number, scale: number): number => 2 ** (index / 2 ** scale)

/** Та же гистограмма при меньшем масштабе: корзины сливаются по 2^(scale − to), без потерь для склейки. */
export function downscale(histogram: Histogram, to: number): Histogram {
  if (to >= histogram.scale) return histogram
  const shift = 2 ** (histogram.scale - to)
  const counts = new Map<number, number>()
  histogram.counts.forEach((count, i) => {
    if (count === 0) return
    const index = Math.floor((histogram.offset + i) / shift)
    counts.set(index, (counts.get(index) ?? 0) + count)
  })
  return fromCounts(counts, to, histogram.zero)
}

function fromCounts(counts: ReadonlyMap<number, number>, scale: number, zero = 0): Histogram {
  const indexes = [...counts.keys()]
  const tail = zero > 0 ? { zero } : {}
  if (indexes.length === 0) return { scale, offset: 0, counts: [], ...tail }
  const offset = Math.min(...indexes)
  const dense = Array.from({ length: Math.max(...indexes) - offset + 1 }, (_, i) => counts.get(offset + i) ?? 0)
  return { scale, offset, counts: dense, ...tail }
}

/** Гистограмма из значений, µs (для тестов и перевода старых сводок). */
export function histogramOf(values: Iterable<readonly [us: number, count: number]>, scale: number): Histogram {
  const counts = new Map<number, number>()
  let zero = 0
  for (const [us, count] of values) {
    if (count === 0) continue
    if (us <= 0) zero += count
    else counts.set(bucketIndex(us, scale), (counts.get(bucketIndex(us, scale)) ?? 0) + count)
  }
  return fromCounts(counts, scale, zero)
}

/** Разность двух гистограмм при наименьшем масштабе: total − part, счётчики не ниже нуля. */
export function subtractHistograms(total: Histogram, part: Histogram): Histogram {
  const scale = Math.min(total.scale, part.scale)
  const a = downscale(total, scale)
  const b = downscale(part, scale)
  const partCounts = new Map<number, number>()
  for (let i = 0; i < b.counts.length; i++) {
    const count = b.counts[i] ?? 0
    if (count > 0) partCounts.set(b.offset + i, count)
  }
  const counts = new Map<number, number>()
  for (let i = 0; i < a.counts.length; i++) {
    const index = a.offset + i
    const left = Math.max(0, (a.counts[i] ?? 0) - (partCounts.get(index) ?? 0))
    if (left > 0) counts.set(index, left)
  }
  return fromCounts(counts, scale, Math.max(0, (a.zero ?? 0) - (b.zero ?? 0)))
}

/**
 * Расстояние Колмогорова–Смирнова между двумя гистограммами: максимум |F_a(i) − F_b(i)| по общей шкале.
 * Пустая гистограмма даёт undefined.
 */
export function histogramKsDistance(a: Histogram, b: Histogram): number | undefined {
  const totalA = histogramTotal(a)
  const totalB = histogramTotal(b)
  if (totalA === 0 || totalB === 0) return undefined
  const scale = Math.min(a.scale, b.scale)
  const ha = downscale(a, scale)
  const hb = downscale(b, scale)
  const startA = ha.counts.length === 0 ? Infinity : ha.offset
  const startB = hb.counts.length === 0 ? Infinity : hb.offset
  const endA = ha.counts.length === 0 ? -Infinity : ha.offset + ha.counts.length - 1
  const endB = hb.counts.length === 0 ? -Infinity : hb.offset + hb.counts.length - 1
  let cumA = (ha.zero ?? 0) / totalA
  let cumB = (hb.zero ?? 0) / totalB
  let distance = Math.abs(cumA - cumB)
  const start = Math.min(startA, startB)
  const end = Math.max(endA, endB)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return distance
  for (let index = start; index <= end; index++) {
    const ia = index - ha.offset
    if (ia >= 0 && ia < ha.counts.length) cumA += (ha.counts[ia] ?? 0) / totalA
    const ib = index - hb.offset
    if (ib >= 0 && ib < hb.counts.length) cumB += (hb.counts[ib] ?? 0) / totalB
    const diff = Math.abs(cumA - cumB)
    if (diff > distance) distance = diff
  }
  return distance
}

/** Сумма гистограмм при наименьшем из их масштабов. */
export function addHistograms(histograms: ReadonlyArray<Histogram>): Histogram | undefined {
  if (histograms.length === 0) return undefined
  const scale = Math.min(...histograms.map((histogram) => histogram.scale))
  const counts = new Map<number, number>()
  let zero = 0
  for (const histogram of histograms.map((histogram) => downscale(histogram, scale))) {
    zero += histogram.zero ?? 0
    histogram.counts.forEach((count, i) => {
      if (count > 0) counts.set(histogram.offset + i, (counts.get(histogram.offset + i) ?? 0) + count)
    })
  }
  return fromCounts(counts, scale, zero)
}

export const histogramTotal = (histogram: Histogram): number =>
  histogram.counts.reduce((sum, count) => sum + count, histogram.zero ?? 0)

/**
 * Перцентиль `q` (0–1) по гистограмме, мс; undefined для пустой. Внутри корзины время берётся по логарифмической
 * шкале по доле ранга: так перцентиль меняется плавно, а не скачет на ширину корзины.
 */
export function histogramQuantile(histogram: Histogram, q: number): number | undefined {
  const total = histogramTotal(histogram)
  if (total === 0) return undefined
  const rank = Math.min(total, Math.max(1, Math.ceil(q * total)))
  let seen = histogram.zero ?? 0
  if (seen >= rank) return 0
  for (let i = 0; i < histogram.counts.length; i++) {
    const count = histogram.counts[i] ?? 0
    if (seen + count >= rank)
      return lowerBound(histogram.offset + i + (rank - seen - 0.5) / count, histogram.scale) / 1000
    seen += count
  }
  return undefined
}

/**
 * Сколько ответов не дольше `ms` (вердикт ступени по доле, shared/analysis/verdict.ts). В корзине, куда попал порог, доля
 * берётся по логарифмической шкале — log(T/нижняя)/log(верхняя/нижняя), как в `histogramQuantile`, — и итог
 * округляется вниз (в пользу нарушения). Переведённые сводки прежнего генератора (корзины в 21%) дают так приблизительный счёт, и вердикт
 * помечается грубым.
 */
export function histogramCountAtMost(histogram: Histogram, ms: number): number {
  const us = ms * 1000
  let good = histogram.zero ?? 0
  if (!(us > 0)) return good
  const width = 2 ** histogram.scale
  // Корзина index — (2^(index/width), 2^((index+1)/width)]: позиция порога в единицах корзин.
  const position = Math.log2(us) * width
  histogram.counts.forEach((count, i) => {
    const index = histogram.offset + i
    const fraction = Math.min(1, Math.max(0, position - index))
    good += count * fraction
  })
  return Math.floor(good + 1e-9)
}
