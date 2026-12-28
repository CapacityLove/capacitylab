// Правила ворот «не хуже эталона» (slo.regression-gate): показатель прогона против того же показателя `summary.previous`.
// Факторы и подтверждение гистограммой — те же, что у «What changed» (views/diff.ts): ворота не спорят с отчётом.
import type { Histogram } from "./histogram"
import { isStepped, iterationsRate } from "./previous"
import { minSample, wilson } from "./share-test"
import type { Summary } from "./summary"
import type { GateRule } from "./verdict-file"
import { factorsOf, growthConfirmed } from "./views/diff"
import { factorText } from "./views/diff-text"

const QUANTILES = { p50: 0.5, p95: 0.95, p99: 0.99 } as const
type Quantile = keyof typeof QUANTILES
const isQuantile = (stat: string): stat is Quantile => Object.hasOwn(QUANTILES, stat)

export type RegressionScope = "operations" | "workflows"
type Metric = Readonly<{
  unit: "ms" | "per_s" | "share"
  stats: ReadonlyArray<string>
  /** По чему ещё, кроме прогона целиком, эталон хранит показатель, и какие статистики там есть. */
  scope?: Readonly<{ kind: RegressionScope; stats: ReadonlyArray<string> }>
}>
const TIME = { unit: "ms", stats: ["p50", "p95", "p99"] } as const
/** Что эталон хранит, то и сравнивается; остальные метрики условий ворота не принимают. */
export const REGRESSION_METRICS = {
  latency: { ...TIME, scope: { kind: "operations", stats: ["p95", "p99"] } },
  /** Время итерации целиком, по сценариям. */
  iteration: { unit: "ms", stats: [], scope: { kind: "workflows", stats: ["p95", "p99"] } },
  first_event: TIME,
  first_text: TIME,
  tpot: TIME,
  reply: TIME,
  turn: TIME,
  errors: { unit: "share", stats: ["share"], scope: { kind: "operations", stats: ["share"] } },
  requests: { unit: "per_s", stats: ["rate"] },
  iterations: { unit: "per_s", stats: ["rate"] },
} as const satisfies Record<string, Metric>
export type RegressionMetric = keyof typeof REGRESSION_METRICS

export type RegressionRule = Readonly<{
  metric: RegressionMetric
  stat: string
  /** Допустимое ухудшение: доля эталона или единицы метрики (у ошибок — доля запросов). */
  max: Readonly<{ share: number } | { units: number }>
  /** Нет — прогон целиком; каждый названный шаг или сценарий судится отдельно. */
  names?: ReadonlyArray<string>
}>
export const REGRESSION_RULES_MAX = 16

/** Обе стороны одного показателя; undefined — у стороны его нет. */
type Pair = Readonly<{
  base: number | undefined
  run: number | undefined
  /** Ответов у прогона и у эталона; нет — показатель не выборка. */
  answers?: readonly [run: number | undefined, base: number | undefined]
  hist?: Histogram | undefined
  spread: number | undefined
  /** Меньшая разница времени ничего не значит, мс — как у «What changed». */
  minAbs?: number
}>

const MIN_LATENCY_MS = 10
const MIN_STREAM_MS = 20
const MIN_TPOT_MS = 2

type Triple = Readonly<{ med: number; p95: number; p99: number }>
const at = (times: Triple | undefined, stat: string) =>
  stat === "p50" ? times?.med : stat === "p95" ? times?.p95 : stat === "p99" ? times?.p99 : undefined

/** Показатели с посчитанным разбросом: имя в `noise.items`. */
export const noiseKey = (metric: RegressionMetric, stat: string, name?: string): string =>
  `${metric}.${stat}${name === undefined ? "" : `:${name}`}`

/** Все показатели сводки, у которых считается разброс сверх p95 (`noiseOf` сервиса). */
export function noiseItemsOf(summary: Summary): Record<string, number> {
  return Object.fromEntries([
    [noiseKey("latency", "p50"), summary.latency_ms.med],
    [noiseKey("latency", "p99"), summary.latency_ms.p99],
    [noiseKey("requests", "rate"), summary.rps_actual],
    ...(iterationsRate(summary) === undefined ? [] : [[noiseKey("iterations", "rate"), iterationsRate(summary)]]),
    ...(summary.operations ?? []).map((row) => [noiseKey("latency", "p99", row.operation), row.latency_ms.p99]),
    ...(summary.workflows ?? []).map((row) => [noiseKey("iteration", "p99", row.workflow), row.duration_ms.p99]),
  ])
}

function pairOf(
  summary: Summary,
  previous: NonNullable<Summary["previous"]>,
  { metric, stat }: RegressionRule,
  name?: string,
): Pair {
  const { noise } = summary
  const item = noise?.items?.[noiseKey(metric, stat, name)]
  switch (metric) {
    case "latency": {
      if (name === undefined)
        return {
          base: at(previous.latency_ms, stat),
          run: at(summary.latency_ms, stat),
          answers: [summary.requests, previous.requests],
          hist: summary.latency_hist,
          spread: stat === "p95" ? noise?.p95 : item,
          minAbs: MIN_LATENCY_MS,
        }
      const row = summary.operations?.find((one) => one.operation === name)
      return {
        base: (stat === "p95" ? previous.operations_p95 : previous.operations_p99)?.[name],
        run: at(row?.latency_ms, stat),
        answers: [row?.requests, previous.operations_requests?.[name]],
        hist: row?.latency_hist,
        spread: stat === "p95" ? noise?.operations[name] : item,
        minAbs: MIN_LATENCY_MS,
      }
    }
    case "iteration": {
      const row = summary.workflows?.find((one) => one.workflow === name)
      return {
        base:
          name === undefined ? undefined : (stat === "p95" ? previous.workflows_p95 : previous.workflows_p99)?.[name],
        run: at(row?.duration_ms, stat),
        answers: [row?.iterations, name === undefined ? undefined : previous.workflows_iterations?.[name]],
        hist: row?.duration_hist,
        spread: stat === "p95" && name !== undefined ? noise?.workflows[name] : item,
        minAbs: MIN_LATENCY_MS,
      }
    }
    case "first_event":
      return {
        base: at(
          previous.stream?.first_event === true ? previous.stream.first_text_ms : previous.stream?.first_event_ms,
          stat,
        ),
        run: at(summary.stream?.first_event_ms, stat),
        answers: [summary.stream?.requests, previous.stream?.requests],
        hist: summary.stream?.first_event_hist,
        // Разброс первого текста годится, только если он и есть первое событие.
        spread: stat === "p95" && previous.stream?.first_event === true ? noise?.first_text : undefined,
        minAbs: MIN_STREAM_MS,
      }
    case "first_text":
      return {
        base: previous.stream?.first_event === true ? undefined : at(previous.stream?.first_text_ms, stat),
        run: at(summary.stream?.first_text_ms, stat),
        answers: [summary.stream?.requests, previous.stream?.requests],
        hist: summary.stream?.first_text_hist,
        spread: stat === "p95" ? noise?.first_text : undefined,
        minAbs: MIN_STREAM_MS,
      }
    case "tpot": {
      const { stream } = summary
      return {
        base: at(previous.stream?.tpot_ms, stat),
        run: at(stream?.tpot_ms, stat),
        answers: [stream && stream.requests - (stream.no_tpot ?? 0), previous.stream?.tpot_streams],
        hist: stream?.tpot_hist,
        spread: stat === "p95" ? noise?.tpot : undefined,
        minAbs: MIN_TPOT_MS,
      }
    }
    case "reply":
      return {
        base: at(previous.websocket?.reply_ms, stat),
        run: at(summary.websocket?.reply_ms, stat),
        answers: [summary.websocket?.messages, previous.websocket?.messages],
        hist: summary.websocket?.reply_hist,
        spread: stat === "p95" ? noise?.reply : undefined,
        minAbs: MIN_LATENCY_MS,
      }
    case "turn":
      return {
        base: at(previous.voice?.turn_ms, stat),
        run: at(summary.voice?.turn_ms, stat),
        answers: [summary.voice?.turns, previous.voice?.turns],
        hist: summary.voice?.turn_hist,
        spread: stat === "p95" ? noise?.turn : undefined,
        minAbs: MIN_STREAM_MS,
      }
    case "errors": {
      if (name === undefined)
        return {
          base: previous.failed_rate,
          run: summary.failed_rate,
          answers: [summary.requests, previous.requests],
          spread: undefined,
        }
      const requests = summary.operations?.find((one) => one.operation === name)?.requests
      const baseRequests = previous.operations_requests?.[name]
      const failed = summary.failures?.find((one) => one.operation === name)?.failed ?? 0
      return {
        base: baseRequests ? (previous.operations_failed?.[name] ?? 0) / baseRequests : undefined,
        run: requests ? failed / requests : undefined,
        answers: [requests, baseRequests],
        spread: undefined,
      }
    }
    case "requests":
      return { base: previous.rps_actual, run: summary.rps_actual, spread: item }
    case "iterations":
      return { base: previous.iterations_rate, run: iterationsRate(summary), spread: item }
  }
}

/** Доля прогона выше доли эталона достоверно: интервалы Уилсона не пересекаются. */
const shareGrew = (run: number, n: number, base: number, m: number): boolean =>
  wilson(Math.round(run * n), n).lo > wilson(Math.round(base * m), m).hi

const shown = (value: number, unit: Metric["unit"]): string =>
  unit === "ms"
    ? `${Number(value.toFixed(value < 100 ? 1 : 0))} ms`
    : unit === "share"
      ? `${Number((value * 100).toFixed(2))}%`
      : `${Number(value.toFixed(value < 100 ? 2 : 0))}/s`

const FAMILY: Partial<Record<RegressionMetric, string>> = {
  first_event: "stream",
  first_text: "stream",
  tpot: "stream",
  reply: "stream",
  turn: "voice",
}

/**
 * Строка `gate[]` на каждый сравнённый показатель. Нет эталона, мешает фактор, мало ответов или нечем подтвердить — строки
 * нет, есть заметка: такие ворота ничего не проваливают.
 */
export function regressionGate(
  summary: Summary,
  rules: ReadonlyArray<RegressionRule>,
): Readonly<{ rows: ReadonlyArray<GateRule>; notes: ReadonlyArray<string> }> {
  const { previous } = summary
  const nameOf = (rule: RegressionRule, name?: string) =>
    `${rule.metric} ${rule.stat}${name === undefined ? "" : ` (${name})`}`
  if (rules.length === 0) return { rows: [], notes: [] }
  if (previous === undefined)
    return {
      rows: [],
      notes: [
        `no baseline yet: ${rules.map((rule) => nameOf(rule)).join(", ")} not checked (pin a run with --pin-baseline)`,
      ],
    }
  const rows: GateRule[] = []
  const notes = new Set<string>()
  const factors = factorsOf(summary, previous).filter((factor) => factor.effect === "blocks")
  const stepped = isStepped(summary) || previous.stepped === true
  for (const rule of rules) {
    const { unit } = REGRESSION_METRICS[rule.metric]
    const family = FAMILY[rule.metric] ?? "latency"
    const blocking = factors.filter((factor) => factor.blocks.some((one) => one === family))
    for (const name of rule.names ?? [undefined]) {
      const label = nameOf(rule, name)
      if (blocking.length > 0) {
        notes.add(`${label} not compared with the baseline: ${blocking.map((factor) => factorText(factor)).join("; ")}`)
        continue
      }
      if (stepped) {
        notes.add(`${label} not compared with the baseline: a run of several stages is judged by the rate it held`)
        continue
      }
      const { base, run, answers, hist, spread = 0, minAbs = 0 } = pairOf(summary, previous, rule, name)
      if (base === undefined || run === undefined) {
        notes.add(`${label} not compared: ${run === undefined ? "this run" : "the baseline"} does not have it`)
        continue
      }
      const quantile = isQuantile(rule.stat) ? QUANTILES[rule.stat] : undefined
      const [runN = 0, baseN = 0] = answers ?? []
      const needed = quantile === undefined ? 1 : minSample(quantile)
      if (answers !== undefined && Math.min(runN, baseN) < needed) {
        notes.add(`${label} not compared: too few answers (${Math.min(runN, baseN)}, needs ${needed})`)
        continue
      }
      const worse = unit === "per_s" ? -1 : 1
      const allowed = "share" in rule.max ? base * (rule.max.share + spread) : rule.max.units + base * spread
      const limit = Math.max(0, base + worse * allowed)
      const growth = (run - base) * worse
      const broken = growth > allowed && ("units" in rule.max || growth >= minAbs)
      if (broken && quantile !== undefined && hist === undefined) {
        notes.add(`${label}: no histogram to confirm the change`)
        continue
      }
      const confirmed =
        broken &&
        (quantile !== undefined && hist !== undefined
          ? growthConfirmed(hist, baseN, limit, quantile)
          : unit === "share"
            ? shareGrew(run, runN, base, baseN)
            : true)
      const change =
        base > 0 ? ` (${growth * worse >= 0 ? "+" : "−"}${((Math.abs(run - base) / base) * 100).toFixed(1)}%)` : ""
      rows.push({
        rule: "regression",
        metric: rule.metric,
        stat: rule.stat,
        ...(name === undefined ? {} : { scope: name }),
        limit: Number(limit.toFixed(6)),
        value: run,
        baseline: base,
        ...(spread === 0 ? {} : { noise: spread }),
        outcome: confirmed ? "fail" : "pass",
        reason: `${label}: ${shown(base, unit)} -> ${shown(run, unit)}${change}, allowed ${worse < 0 ? "at least" : "up to"} ${shown(limit, unit)}${broken && !confirmed ? "; the answers do not confirm it" : ""}`,
      })
    }
  }
  return { rows, notes: [...notes] }
}
