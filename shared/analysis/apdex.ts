// Apdex (`report.apdex`): доли быстрых, терпимых и медленных ответов и ошибок, рядом — индекс. Считается из гистограмм
// сводки после прогона, движок о нём не знает; граница внутри корзины даёт разброс «±».
import { Schema } from "effect"
import { intBetween, text } from "../schema-fields"
import {
  downscale,
  type Histogram,
  histogramCountAtMost,
  histogramTotal,
  subtractHistograms,
  addHistograms,
} from "./histogram"
import { measuredView } from "./measured"
import type { Summary } from "./summary"
import type { GateRule } from "./verdict-file"

const bounds = { satisfied_ms: intBetween(1, 3_600_000), tolerated_ms: intBetween(1, 3_600_000) }
/** Границы прогона и шагов; `at_least` — порог индекса для ворот. */
export const ApdexTarget = Schema.Struct({
  ...bounds,
  at_least: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  /** Свои границы шагов, по операциям. */
  steps: Schema.optionalKey(Schema.Record(text(128), Schema.Struct(bounds)).check(Schema.isMaxProperties(200))),
})
export type ApdexTarget = typeof ApdexTarget.Type
type Bounds = Pick<ApdexTarget, "satisfied_ms" | "tolerated_ms">

/** Корзины шире 2,2 % (масштаб ниже 5): сводка ужата, и граница внутри такой корзины ничего не говорит. */
const NARROW_ENOUGH = 5

export type ApdexRow = Bounds &
  Readonly<{
    /** Операция; нет — прогон целиком. */
    step?: string
    satisfied: number
    tolerated: number
    slow: number
    errors: number
    total: number
    index: number
    /** Насколько индекс может быть иным: ответы в корзине границы. */
    margin: number
  }>
export type Apdex = Readonly<{ rows: ReadonlyArray<ApdexRow>; notMeasured: ReadonlyArray<string> }>

/** Ответов не дольше `ms`: оценка и наименьшее и наибольшее возможные числа. */
function within(histogram: Histogram, ms: number) {
  const position = Math.log2(ms * 1000) * 2 ** histogram.scale
  const at = Math.floor(position) - histogram.offset
  const zero = histogram.zero ?? 0
  const below = histogram.counts.slice(0, Math.max(0, at)).reduce((sum, count) => sum + count, zero)
  const edge = Number.isInteger(position) ? 0 : (histogram.counts[at] ?? 0)
  return { least: below, most: below + edge, near: histogramCountAtMost(histogram, ms) }
}

function rowOf(good: Histogram, errors: number, own: Bounds, step?: string): ApdexRow {
  const answered = histogramTotal(good)
  const total = answered + errors
  const fast = within(good, own.satisfied_ms)
  const all = within(good, own.tolerated_ms)
  const index = (satisfied: number, tolerated: number) => (satisfied + tolerated) / (2 * total)
  return {
    satisfied_ms: own.satisfied_ms,
    tolerated_ms: own.tolerated_ms,
    ...(step === undefined ? {} : { step }),
    satisfied: fast.near,
    tolerated: all.near - fast.near,
    slow: answered - all.near,
    errors,
    total,
    index: index(fast.near, all.near),
    margin: (index(fast.most, all.most) - index(fast.least, all.least)) / 2,
  }
}

/** Успешные ответы: все без провалов. Нет нужной гистограммы или она груба — `undefined`. */
function answersOf(whole: Histogram | undefined, bad: Histogram | undefined): Histogram | undefined {
  if (whole === undefined || whole.scale < NARROW_ENOUGH) return undefined
  if (bad === undefined) return whole
  return bad.scale < NARROW_ENOUGH ? undefined : subtractHistograms(downscale(whole, bad.scale), bad)
}

export function apdexOf(summary: Summary, target: ApdexTarget): Apdex {
  const view = measuredView(summary)
  const failed = Math.round(view.requests * view.failed_rate)
  // У измеренной части своей гистограммы провалов нет: она складывается из ступеней.
  const stages = (summary.stages ?? []).filter((stage) => stage.measure !== false && stage.failed_rate > 0)
  const bads = stages.flatMap(({ err_latency_hist: hist }) => (hist === undefined ? [] : [hist]))
  const bad =
    summary.measured === undefined
      ? summary.err_latency_hist
      : bads.length === stages.length
        ? addHistograms(bads)
        : undefined
  const good = failed > 0 && bad === undefined ? undefined : answersOf(view.latency_hist, failed > 0 ? bad : undefined)
  const rows: ApdexRow[] = []
  const notMeasured: string[] = []
  if (view.requests > 0) {
    if (good === undefined) notMeasured.push("the run")
    else rows.push(rowOf(good, failed, target))
  }
  for (const step of view.operations ?? []) {
    if (step.requests === 0) continue
    const lost = summary.failures?.find(({ operation }) => operation === step.operation)?.failed ?? 0
    const own =
      lost > 0 && step.err_latency_hist === undefined ? undefined : answersOf(step.latency_hist, step.err_latency_hist)
    if (own === undefined) {
      notMeasured.push(step.operation)
      continue
    }
    const errors = Math.max(0, step.requests - (step.aborted ?? 0) - histogramTotal(own))
    rows.push(rowOf(own, errors, target.steps?.[step.operation] ?? target, step.operation))
  }
  return { rows, notMeasured }
}

/** Порог `at_least` правилом ворот; край внутри «±» — не решено, а не провал. */
export function apdexRules(summary: Summary, target: ApdexTarget | undefined): GateRule[] {
  if (target?.at_least === undefined || summary.requests === 0) return []
  const limit = target.at_least
  const whole = apdexOf(summary, target).rows.find(({ step }) => step === undefined)
  if (whole === undefined)
    return [
      { rule: "apdex", limit, outcome: "inconclusive", reason: "Apdex not measured: the histograms are too coarse" },
    ]
  const outcome =
    whole.index - whole.margin >= limit ? "pass" : whole.index + whole.margin < limit ? "fail" : "inconclusive"
  const spread = whole.margin < 0.0005 ? "" : ` ± ${round(whole.margin)}`
  return [
    {
      rule: "apdex",
      limit,
      value: round(whole.index),
      outcome,
      ...(outcome === "pass" ? {} : { reason: `Apdex ${round(whole.index)}${spread} against at least ${limit}` }),
    },
  ]
}

const percent = (part: number, whole: number) => `${Number(((part / whole) * 100).toFixed(1))} %`
const round = (value: number) => Number(value.toFixed(3))

/** «the run  60 % within 500 ms · 30 % within 2000 ms · 0 % slower · 10 % errors   Apdex 0.75». */
export function apdexLines(summary: Summary, target: ApdexTarget | undefined): string[] {
  if (target === undefined) return []
  const { rows, notMeasured } = apdexOf(summary, target)
  return [
    ...rows.map((row) =>
      [
        `${row.step ?? "the run"}  ${percent(row.satisfied, row.total)} within ${row.satisfied_ms} ms`,
        `${percent(row.tolerated, row.total)} within ${row.tolerated_ms} ms`,
        `${percent(row.slow, row.total)} slower`,
        `${percent(row.errors, row.total)} errors`,
        `Apdex ${round(row.index)}${row.margin < 0.0005 ? "" : ` ± ${round(row.margin)}`}`,
      ].join(" · "),
    ),
    ...(notMeasured.length === 0
      ? []
      : [`${notMeasured.join(", ")}  not measured: the summary has no close enough histogram`]),
  ]
}
