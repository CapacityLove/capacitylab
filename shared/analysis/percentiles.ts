// Процентили по выбору человека: из гистограммы сводки, а из готовых чисел — только те, что в сводке есть.
import { type Histogram, histogramQuantile } from "./histogram"
import { minSample } from "./share-test"

/** `q` от 0 до 1: 0 — наименьшее, 1 — наибольшее. */
export type Percentile = Readonly<{ q: number; name: string }>

export const DEFAULT_PERCENTILES: ReadonlyArray<Percentile> = [
  { q: 0.5, name: "p50" },
  { q: 0.95, name: "p95" },
  { q: 0.99, name: "p99" },
]

/** Время ответа строки сводки: готовые числа, мс, и гистограмма, µs. */
export type Times = Readonly<{
  ready: Readonly<{ min?: number; med?: number; p90?: number; p95?: number; p99?: number; max?: number }>
  hist?: Histogram | undefined
  answers: number
}>

/** `needed` — ответов меньше, чем нужно процентилю; `missing` — в сводке его взять неоткуда. */
export type Reading =
  | Readonly<{ kind: "value"; ms: number; error?: number }>
  | Readonly<{ kind: "too_few"; needed: number }>
  | Readonly<{ kind: "missing" }>

const READY = new Map<number, keyof Times["ready"]>([
  [0, "min"],
  [0.5, "med"],
  [0.9, "p90"],
  [0.95, "p95"],
  [0.99, "p99"],
  [1, "max"],
])
/** Грубее этого масштаба число пишется со своей точностью. */
const EXACT_SCALE = 7

export function readPercentile({ ready, hist, answers }: Times, { q }: Percentile): Reading {
  if (answers === 0) return { kind: "missing" }
  if (q > 0 && q < 1 && answers < minSample(q)) return { kind: "too_few", needed: minSample(q) }
  const key = READY.get(q)
  const known = key === undefined ? undefined : ready[key]
  if (known !== undefined) return { kind: "value", ms: known }
  // Наименьшее и наибольшее — только точные: корзина знает их с ошибкой.
  const ms = hist === undefined || q === 0 || q === 1 ? undefined : histogramQuantile(hist, q)
  if (hist === undefined || ms === undefined) return { kind: "missing" }
  return { kind: "value", ms, ...(hist.scale >= EXACT_SCALE ? {} : { error: 2 ** (2 ** -hist.scale / 2) - 1 }) }
}
