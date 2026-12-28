// «Анализ» итога прогона и живая подсказка (cabinet-layout, «Анализ и подсказка»): правила по единой
// таблице приоритетов MAX_INSIGHTS = 4, без LLM. Текст строит страница по `rule` и полям вывода.
import type { StopCondition } from "../../load-plan"
import type { LiveStage } from "../progress"
import type { Summary } from "../summary"
import { kneeOf } from "../knee"
import { decisionLevel } from "../search-answer"
import { overloadAdvice, overloadText } from "../self-check"
import { detectSoakDrift, type SoakDrift } from "../stages"
import { runFlaw } from "../run-flaw"
import { analyzeStaircase, heldIsLowerBound, heldStagesOf, lastHeldStage, topStageUnjudged } from "../staircase"
import { stageVerdicts } from "../verdict"
import { detectRateLimited, type RateLimited } from "../limiter"
import { oddMachinesOf, type OddMachine } from "../outliers"
import {
  analyzeBimodality,
  analyzeErrorLatencySplit,
  analyzeRegionalTailSpread,
  analyzeTailShape,
  analyzeTimelineDynamics,
  analyzeTimingPhaseGrowth,
  classifyFailureOnset,
  detectCoordinatedOmission,
  detectLowConnectionReuse,
  detectPayloadAnomaly,
  detectRetrogradeThroughput,
  detectStageCarryover,
  sloP95MsOf,
  type Attribution,
  type Bimodality,
  type CoordinatedOmission,
  type ErrorLatencySplit,
  type FailureOnset,
  type LowConnectionReuse,
  type PayloadAnomaly,
  type PeriodicSpikes,
  type RegionalTailSpread,
  type RetrogradeThroughput,
  type StageCarryover,
  type TailShape,
  type TimelineChangepoint,
  type TimelineDrift,
  type TimingPhaseGrowth,
} from "../analytics"

export type InsightRule =
  | "not_delivered"
  | "slo_stop"
  | "errors"
  | "fast_fail_distortion"
  | "timeout_distortion"
  | "low_connection_reuse"
  | "cache"
  | "stage_carryover"
  | "retrograde_throughput"
  | "failure_onset"
  | "attribution"
  | "regional_tail_spread"
  | "odd_machine"
  | "rate_limited"
  | "knee"
  | "timing_phase"
  | "tail_shape"
  | "coordinated_omission"
  | "drift"
  | "changepoint"
  | "periodic_spikes"
  | "faster"
  | "bimodal"
  | "payload_anomaly"
  | "holds"
export type Severity = "ok" | "warn" | "bad"

/** Вывод: правило, важность и результат детектора целиком. */
type Finding<R extends InsightRule, S extends Severity, T = unknown> = {
  readonly rule: R
  readonly severity: S
} & T

export type Insight =
  | Finding<"not_delivered", "bad", { readonly stage: string; readonly why?: string; readonly advice?: string }>
  | Finding<"slo_stop", "warn", { readonly stage: string | null; readonly held: string | null }>
  | Finding<
      "errors",
      "bad",
      {
        readonly operation: string
        readonly rate: number
        readonly reason: string | null
        readonly transactions?: number
      }
    >
  | Finding<"fast_fail_distortion", "bad", NonNullable<ErrorLatencySplit["fast_fail_distortion"]>>
  | Finding<"timeout_distortion", "bad", NonNullable<ErrorLatencySplit["timeout_distortion"]>>
  | Finding<"low_connection_reuse", "warn", LowConnectionReuse>
  | Finding<"cache", "warn", { readonly operation: string; readonly share: number; readonly transactions?: number }>
  | Finding<"stage_carryover", "warn", StageCarryover>
  | Finding<"retrograde_throughput", "warn", RetrogradeThroughput>
  | Finding<"failure_onset", "warn", FailureOnset>
  | Finding<"attribution", "warn", Attribution>
  | Finding<"regional_tail_spread", "warn", RegionalTailSpread>
  | Finding<"odd_machine", "warn", OddMachine>
  | Finding<"rate_limited", "warn", RateLimited>
  | Finding<"knee", "warn", { readonly stage: string; readonly p95: number; readonly ratio: number }>
  | Finding<"timing_phase", "warn", TimingPhaseGrowth>
  | Finding<"tail_shape", "warn", TailShape>
  | Finding<"coordinated_omission", "warn", CoordinatedOmission>
  /** Дрейф по ходу прогона или, если ход его не показал, по четвертям soak. */
  | Finding<
      "drift",
      "warn",
      Pick<TimelineDrift, "start_p95_ms" | "end_p95_ms"> & Partial<TimelineDrift> & Partial<SoakDrift>
    >
  | Finding<"changepoint", "warn", TimelineChangepoint>
  | Finding<"periodic_spikes", "warn", PeriodicSpikes>
  | Finding<
      "faster",
      "warn",
      { readonly operation: string; readonly from: number; readonly to: number; readonly transactions?: number }
    >
  | Finding<"bimodal", "warn", Bimodality>
  | Finding<"payload_anomaly", "warn", PayloadAnomaly>
  | Finding<"holds", "ok">

/** Не больше четырёх выводов. */
export const MAX_INSIGHTS = 4
/** Пороги правил (design.md, таблица «Анализ и подсказка»). */
export const ERROR_RATE = 0.01
export const GROWTH_RATIO = 2
export const GROWTH_MIN_MS = 50
export const FASTER_THAN_OTHERS = 1.5
export const CACHE_SHARE = 0.5

type Stage = NonNullable<Summary["stages"]>[number]
type InsightSummary = Summary
export type InsightsOptions = {
  /** SLO прогона: от них зависят выдержанные ступени и срок до порога у дрейфа. */
  readonly conditions?: ReadonlyArray<StopCondition>
  /** Адресов цели: столько соединений на слот — не потеря keep-alive. */
  readonly targetOriginsCount?: number
}

/** Доля транзакций по операции (`transactionSharesOf`, shared/views/scenario.ts): через операцию идёт эта доля. */
export type TransactionShares = ReadonlyMap<string, number>

const median = (values: ReadonlyArray<number>): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

/** p95 операций ступени: имя и p95, мс. */
type StepP95 = { readonly operation: string; readonly p95: number }

const stepsP95 = (stage: Stage): StepP95[] =>
  (stage.steps ?? []).map((step) => ({ operation: step.operation, p95: step.latency_ms.p95 }))

/** Операция растёт быстрее нагрузки: отношение p95 последней выдержанной к первой против медианы остальных. */
function fasterThanLoad(first: ReadonlyArray<StepP95>, last: ReadonlyArray<StepP95>): Insight[] {
  const growth = first.flatMap((step) => {
    const later = last.find((s) => s.operation === step.operation)
    return later === undefined || step.p95 <= 0
      ? []
      : [{ operation: step.operation, from: step.p95, to: later.p95, ratio: later.p95 / step.p95 }]
  })
  return growth
    .filter((g) => {
      if (g.ratio < GROWTH_RATIO || g.to - g.from < GROWTH_MIN_MS) return false
      const others = growth.filter((o) => o.operation !== g.operation).map((o) => o.ratio)
      return others.length === 0 || g.ratio >= FASTER_THAN_OTHERS * median(others)
    })
    .sort((a, b) => b.ratio - a.ratio || b.to - b.from - (a.to - a.from))
    .map((g) => ({ rule: "faster", severity: "warn", operation: g.operation, from: g.from, to: g.to }) as const)
}

/** Быстрее нагрузки — по первой и последней выдержанной ступени. */
const fasterOf = (held: ReadonlyArray<Stage>): Insight[] =>
  held.length < 2 ? [] : fasterThanLoad(stepsP95(held[0]!), stepsP95(held[held.length - 1]!))

/** Доля транзакций к выводу про операцию, если она известна. */
const withShare = (insight: Insight, shares: TransactionShares | undefined): Insight => {
  if (insight.rule !== "errors" && insight.rule !== "faster" && insight.rule !== "cache") return insight
  const share = insight.operation === "" ? undefined : shares?.get(insight.operation)
  return share === undefined || share <= 0 ? insight : { ...insight, transactions: share }
}

/** Самая частая причина ошибок операции. */
const topReason = (reasons: Readonly<Record<string, number>>): string | null =>
  Object.entries(reasons).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null

function errorInsights(summary: InsightSummary): Insight[] {
  return (summary.failures ?? [])
    .filter((f) => f.requests > 0 && f.failed / f.requests >= ERROR_RATE)
    .sort((a, b) => b.failed / b.requests - a.failed / a.requests)
    .map(
      (f) =>
        ({
          rule: "errors",
          severity: "bad",
          operation: f.operation,
          rate: f.failed / f.requests,
          reason: topReason(f.reasons),
        }) as const,
    )
}

function notDelivered(summary: InsightSummary, conditions: InsightsOptions["conditions"]): Insight[] {
  const { rows, lastPass } = stageVerdicts(summary, conditions)
  return rows
    .filter((row) => row.outcome === "not_delivered")
    .map((row) => {
      const why = overloadText(row.stage)
      const advice = overloadAdvice(row.stage, lastPass?.stage.target_rps)
      return {
        rule: "not_delivered",
        severity: "bad",
        stage: row.stage.id,
        ...(why === "" ? {} : { why }),
        ...(advice === "" ? {} : { advice }),
      } as const
    })
}

type StageP95 = { readonly id: string; readonly p95: number }

/** Колено p95 по выдержанным ступеням: те же пороги, что у вердикта лестницы. */
function kneeIn(held: ReadonlyArray<StageP95>): Insight[] {
  const found = kneeOf(held, (stage) => stage.p95, 50)
  return found === undefined
    ? []
    : [{ rule: "knee", severity: "warn", stage: found.at.id, p95: found.at.p95, ratio: found.ratio }]
}

/** Правила, повторяемые по операциям: при наличии других типов правил занимают не больше двух слотов. */
const REPEATABLE_RULES = new Set<InsightRule>(["errors", "faster", "cache", "bimodal", "payload_anomaly"])

/** Вывод по результату детектора: правило и важность сверху, остальное — как детектор вернул; undefined — не сработал. */
const found = <R extends InsightRule, S extends Severity, T extends object>(
  rule: R,
  severity: S,
  result: T | undefined,
): ReadonlyArray<{ readonly rule: R; readonly severity: S } & T> =>
  result === undefined ? [] : [{ ...result, rule, severity }]

function cacheInsights(summary: InsightSummary): Insight[] {
  return (summary.cache_hits ?? [])
    .filter((c) => c.requests > 0 && c.hits / c.requests >= CACHE_SHARE)
    .sort((a, b) => b.hits / b.requests - a.hits / a.requests)
    .map((c) => ({ rule: "cache", severity: "warn", operation: c.operation, share: c.hits / c.requests }) as const)
}

/** Перелом, периодические выбросы или дрейф по ходу; дрейф по четвертям soak — если ход дрейфа не показал. */
function dynamicsInsights(summary: InsightSummary, conditions: InsightsOptions["conditions"]): Insight[] {
  const sloP95Ms = sloP95MsOf(conditions)
  const dynamics = analyzeTimelineDynamics(summary, sloP95Ms === undefined ? {} : { sloP95Ms })
  if (dynamics?.kind === "drift") return [...found("drift", "warn", dynamics)]
  return [
    ...(dynamics?.kind === "changepoint" ? found("changepoint", "warn", dynamics) : []),
    ...(dynamics?.kind === "periodic_spikes" ? found("periodic_spikes", "warn", dynamics) : []),
    ...found("drift", "warn", detectSoakDrift(summary)),
  ]
}

/** Все сработавшие правила итога в порядке приоритетов, без синтетического holds и без UI-квоты. */
export function triggeredInsightsOf(
  summary: InsightSummary,
  shares?: TransactionShares,
  opts: InsightsOptions = {},
): Insight[] {
  const held = heldStagesOf(summary, opts.conditions)
  const errorSplit = analyzeErrorLatencySplit(summary)
  const stop = summary.slo_stop
  const insights: Insight[] = [
    // 1–3
    ...notDelivered(summary, opts.conditions),
    ...found(
      "slo_stop",
      "warn",
      stop && { stage: stop.stage_id ?? null, held: lastHeldStage(summary, opts.conditions)?.id ?? null },
    ),
    ...errorInsights(summary),
    // 4
    ...found("fast_fail_distortion", "bad", errorSplit?.fast_fail_distortion),
    ...found("timeout_distortion", "bad", errorSplit?.timeout_distortion),
    // 5
    ...found(
      "low_connection_reuse",
      "warn",
      detectLowConnectionReuse(
        summary,
        opts.targetOriginsCount === undefined ? {} : { targetOriginsCount: opts.targetOriginsCount },
      ),
    ),
    ...cacheInsights(summary),
    // 6
    ...found("stage_carryover", "warn", detectStageCarryover(summary)),
    ...found("retrograde_throughput", "warn", detectRetrogradeThroughput(summary)),
    // 7
    ...found("failure_onset", "warn", classifyFailureOnset(summary)),
    // 8
    ...found("attribution", "warn", summary.attribution),
    ...found("regional_tail_spread", "warn", analyzeRegionalTailSpread(summary.regions)),
    ...found("odd_machine", "warn", oddMachinesOf(summary.parts)[0]),
    ...found("rate_limited", "warn", detectRateLimited(summary)),
    // 9
    ...kneeIn(held.map((stage) => ({ id: stage.id, p95: stage.latency_ms.p95 }))),
    ...found("timing_phase", "warn", analyzeTimingPhaseGrowth(summary.stages ?? [])),
    ...found(
      "tail_shape",
      "warn",
      // Поиск ходит вверх и вниз: форма хвоста — по его выдержанным ступеням.
      analyzeTailShape(summary.search === undefined ? (summary.stages ?? []) : held),
    ),
    // 10
    ...found("coordinated_omission", "warn", detectCoordinatedOmission(summary)),
    // 11
    ...dynamicsInsights(summary, opts.conditions),
    // 12
    ...fasterOf(held),
    // 13
    ...found("bimodal", "warn", analyzeBimodality(summary)),
    // 14
    ...found("payload_anomaly", "warn", detectPayloadAnomaly(summary)),
  ]
  return insights.map((insight) => withShare(insight, shares))
}

/** Квота страницы: ≤2 повторяемых правила при наличии других, не больше четырёх. */
export function selectInsights(found: ReadonlyArray<Insight>): Insight[] {
  const types = new Set(found.map((i) => i.rule))
  const counts = new Map<InsightRule, number>()
  const selected: Insight[] = []
  for (const insight of found) {
    if (REPEATABLE_RULES.has(insight.rule)) {
      const others = [...types].some((rule) => rule !== insight.rule)
      const limit = others ? 2 : MAX_INSIGHTS
      const count = counts.get(insight.rule) ?? 0
      if (count >= limit) continue
      counts.set(insight.rule, count + 1)
    }
    selected.push(insight)
    if (selected.length >= MAX_INSIGHTS) break
  }
  return selected
}

/** Выводы итога для кабинета: квота поверх сработавших; ничего не сработало и предел не найден — синтетический holds. */
export function insightsOf(summary: InsightSummary, shares?: TransactionShares, opts: InsightsOptions = {}): Insight[] {
  const triggered = triggeredInsightsOf(summary, shares, opts)
  if (triggered.length > 0) return selectInsights(triggered)
  // Не измерение (упал setup, нет запросов…) ничего не выдержало (#780).
  if (runFlaw(summary) !== undefined) return []
  const limitless =
    summary.search === undefined
      ? analyzeStaircase(summary, opts.conditions).breaker === undefined && !topStageUnjudged(summary, opts.conditions)
      : heldIsLowerBound(summary)
  return limitless ? [{ rule: "holds", severity: "ok" }] : []
}

/**
 * Подсказка по закрытым ступеням хода: правила 1, 3, 4, 5 прямо по полям `LiveStage`.
 * `operations` — имена операций последнего снимка: `steps[i]` ступени — операция `operations[i]`.
 */
function liveStageHint(
  stages: ReadonlyArray<LiveStage>,
  operations: ReadonlyArray<string>,
  shares: TransactionShares | undefined,
): Insight | null {
  const last = stages[stages.length - 1]!
  if (last.verdict === "not_delivered") return { rule: "not_delivered", severity: "bad", stage: last.id }
  const errors = (last.steps ?? [])
    .flatMap(([requests, failed], i) =>
      requests > 0 && failed / requests >= ERROR_RATE && operations[i]
        ? [{ operation: operations[i]!, rate: failed / requests }]
        : [],
    )
    .sort((a, b) => b.rate - a.rate)
  if (errors.length > 0)
    return withShare(
      { rule: "errors", severity: "bad", operation: errors[0]!.operation, rate: errors[0]!.rate, reason: null },
      shares,
    )
  const held = stages.filter((stage) => stage.verdict === "pass").sort((a, b) => decisionLevel(a) - decisionLevel(b))
  const knee = kneeIn(held.map((stage) => ({ id: stage.id, p95: stage.p95_ms })))[0]
  if (knee !== undefined) return knee
  if (held.length < 2) return null
  const stepsOf = (stage: LiveStage): StepP95[] =>
    (stage.steps ?? []).flatMap(([, , p95], i) => (operations[i] ? [{ operation: operations[i]!, p95 }] : []))
  const faster = fasterThanLoad(stepsOf(held[0]!), stepsOf(held[held.length - 1]!))
  return faster.length === 0 ? null : withShare(faster[0]!, shares)
}

/**
 * Живая подсказка идущего прогона: по закрытым ступеням хода — «не довёз», «ошибки», «колено» и «быстрее
 * нагрузки»; без ступеней — доля ошибок окна хода. Нечего сказать — null.
 */
export function liveHintOf(input: {
  readonly stages?: ReadonlyArray<LiveStage>
  readonly operations?: ReadonlyArray<string>
  readonly shares?: TransactionShares
  readonly window?: { readonly sent: number; readonly failed: number }
}): Insight | null {
  if (input.stages !== undefined && input.stages.length > 0)
    return liveStageHint(input.stages, input.operations ?? [], input.shares)
  const window = input.window
  if (window !== undefined && window.sent > 0 && window.failed / window.sent >= ERROR_RATE) {
    return { rule: "errors", severity: "bad", operation: "", rate: window.failed / window.sent, reason: null }
  }
  return null
}
