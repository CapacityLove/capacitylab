// С какого прогона серия стала другой (`report.trends`): одно разбиение ряда надвое.
import { median } from "./analytics.js"

/** Меньше точек — и случайный разброс выглядит сдвигом. */
export const SHIFT_MIN_POINTS = 8
const SIDE_MIN = 3
/** Во сколько раз разница медиан должна быть больше шума. */
const SHIFT_TIMES = 2
/** Среднее отклонение от медианы у нормального шума — 0,8 его сигмы. */
const SIGMA = 1.2533

export type SeriesShift = Readonly<{
  /** Разброс внутри сторон (одна сигма), доля медианы ряда. */
  noise: number
  /** Первая точка новой стороны. */
  shift?: Readonly<{ index: number; before: number; after: number }>
}>

const deviation = (values: readonly number[], middle: number) =>
  values.reduce((sum, value) => sum + Math.abs(value - middle), 0)

/**
 * Разбиение — то, при котором точки ближе всего к медианам своих сторон; сдвиг есть, когда медианы расходятся
 * больше двух сигм этого остатка. Две медианы и место подобраны по тому же ряду: отсюда `length - 3`.
 */
export function shiftOf(values: readonly number[]): SeriesShift | undefined {
  if (values.length < SHIFT_MIN_POINTS) return undefined
  const splits = Array.from({ length: values.length - 2 * SIDE_MIN + 1 }, (_, offset) => {
    const index = offset + SIDE_MIN
    const [before, after] = [median(values.slice(0, index)), median(values.slice(index))]
    return {
      index,
      before,
      after,
      left: deviation(values.slice(0, index), before) + deviation(values.slice(index), after),
    }
  })
  const best = splits.reduce((a, b) => (b.left < a.left ? b : a))
  const sigma = (SIGMA * best.left) / (values.length - 3)
  const middle = median(values)
  const { index, before, after } = best
  return {
    noise: middle > 0 ? sigma / middle : 0,
    ...(before !== after && Math.abs(after - before) > SHIFT_TIMES * sigma ? { shift: { index, before, after } } : {}),
  }
}
