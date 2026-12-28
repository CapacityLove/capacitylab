// Вердикт итога прогона для кабинета (cabinet-layout, «Прогон», «Итог»): «Предел ≈ N TPS» и одно
// предложение. Тот же расчёт, что у отчёта (`analyzeStaircase`), но данными: текст строит страница.
import { measuredStages } from "../measured"
import type { Summary } from "../summary"
import { onAllRequests, type StopCondition } from "../../load-plan"
import {
  MAX_HEALTHY_FAILED_RATE,
  stageDeliveredEnough,
  stageElapsed,
  stagePlannedIterations,
  stageRan,
} from "../stages"
import { analyzeStaircase, searchHeldStage, topStageUnjudged } from "../staircase"
import { breachedOf, stageVerdicts } from "../verdict"
import { inUnit, type RateUnit } from "../../views/units"
import { histogramQuantile } from "../histogram"

export type Verdict =
  /** Предел найден: `held` выдержано, на `failed` — ошибки или недобор. */
  | {
      readonly kind: "limit"
      readonly held: number
      readonly p95: number
      readonly failed: number
      readonly errors: number | null
      readonly delivered: number | null
    }
  /** Все прошедшие ступени выдержаны; `notRun` — сколько ступеней не прошло. */
  | {
      readonly kind: "holds"
      readonly held: number
      readonly p95: number
      readonly notRun: number
      /** Верхняя ступень не сорвалась, но против SLO не измерена (#780). */
      readonly unjudged?: true
    }
  /** Ничего не выдержано: `first` — упала первая ступень, иначе упавшая ступень опровергла разгон до неё. */
  | {
      readonly kind: "below"
      readonly first: boolean
      readonly failed: number
      readonly errors: number | null
      readonly delivered: number | null
    }
  /** SLO провален на ступени `stoppedAt`: прогон на ней остановлен (`stopped`) или дошёл до конца; `held` — выдержано до неё. */
  | {
      readonly kind: "slo"
      readonly stopped: boolean
      readonly held: number | null
      readonly p95: number | null
      readonly stoppedAt: number | null
      readonly breached: ReadonlyArray<string>
    }
  /** Поиск предела: его собственный ответ; `p95` — у ступени на `pass`. */
  | {
      readonly kind: "search"
      readonly end: NonNullable<Summary["search"]>["end"]
      readonly pass: number | null
      readonly p95: number | null
      readonly fail: number | null
      readonly from: number
      readonly to: number
      /** Поиск комнат: уровни — комнаты в игре, названные как в сценарии; `p95` — ответа на ход на `pass`. */
      readonly rooms?: { readonly one: string; readonly many: string }
    }

// precision coarse — сводки прежнего генератора; в D1 ещё 172 на 2026-12-15, читаем до решения о старой истории (#517).
type VerdictSummary = Pick<Summary, "stages" | "duration_s" | "search" | "slo_stop"> &
  Partial<Pick<Summary, "timeline" | "generator" | "control">> & { readonly precision?: "exact" | "coarse" }
type Conditions = ReadonlyArray<StopCondition> | undefined

/** Вердикт по сводке и SLO прогона; без ступеней или если ни одна не шла достаточно — null. */
export function verdictOf(summary: VerdictSummary, conditions: Conditions): Verdict | null {
  const search = summary.search
  if (search !== undefined) {
    if (search.unit === "rooms") {
      const judged = search.decisions.find((d) => d.outcome === "pass" && d.level === search.last_pass)?.judged
      const p95 = judged?.reply_hist === undefined ? undefined : histogramQuantile(judged.reply_hist, 0.95)
      return {
        kind: "search",
        end: search.end,
        pass: search.last_pass ?? null,
        p95: p95 ?? null,
        fail: search.first_fail ?? null,
        from: search.from,
        to: search.to,
        rooms: search.unit_names ?? { one: "room", many: "rooms" },
      }
    }
    const held = searchHeldStage(summary.stages ?? [], search)
    return {
      kind: "search",
      end: search.end,
      pass: search.last_pass ?? null,
      p95: held?.latency_ms.p95 ?? null,
      fail: search.first_fail ?? null,
      from: search.from,
      to: search.to,
    }
  }
  // Нагрузку меняли на ходу: прогон остановлен по SLO или не судится вовсе.
  if ((summary.control ?? []).length > 0 && summary.slo_stop === undefined) return null
  const stages = summary.stages ?? []
  const elapsed = stageElapsed(stages, summary.duration_s)
  const ran = stages.filter((stage, i) => stageRan(elapsed[i] ?? 0) && stage.measure !== false)
  if (ran.length === 0) return null
  const { held, breaker } = analyzeStaircase(summary, conditions)
  const stop = summary.slo_stop
  if (stop !== undefined || breaker?.by === "slo") {
    const at = stop === undefined ? breaker?.stage : stages.find((stage) => stage.id === stop.stage_id)
    return {
      kind: "slo",
      stopped: stop !== undefined,
      held: at === undefined ? null : (held?.target_rps ?? null),
      p95: at === undefined ? null : (held?.latency_ms.p95 ?? null),
      stoppedAt: at?.target_rps ?? null,
      breached: stop?.breached ?? (breaker?.verdict === undefined ? [] : breachedOf(breaker.verdict)),
    }
  }
  if (breaker === undefined) {
    const last = held ?? ran[ran.length - 1]!
    return {
      kind: "holds",
      held: last.target_rps,
      p95: last.latency_ms.p95,
      notRun: measuredStages(stages).length - ran.length,
      ...(topStageUnjudged(summary, conditions) ? { unjudged: true as const } : {}),
    }
  }
  const bad = breaker.stage
  const why = {
    failed: bad.target_rps,
    errors: bad.failed_rate >= MAX_HEALTHY_FAILED_RATE ? bad.failed_rate : null,
    delivered: stageDeliveredEnough(bad, breaker.elapsed)
      ? null
      : bad.business_operations / Math.max(1e-9, stagePlannedIterations(bad, breaker.elapsed)),
  }
  if (held === undefined) return { kind: "below", first: bad.id === ran[0]!.id, ...why }
  return { kind: "limit", held: held.target_rps, p95: held.latency_ms.p95, ...why }
}

type Stage = NonNullable<Summary["stages"]>[number]

/** «Предел ≈ N»: N — целое в единицах клиента, `held` и `failed` — итераций/с; `by` — метрика, по которой оценено. */
export type LimitEstimate = {
  readonly value: number
  readonly unit: RateUnit
  readonly held: number
  readonly failed: number
  readonly by: "p95" | "p99" | "errors"
}

/** Метрика ступени и порог: в условии сначала время ответа p95/p99, затем доля ошибок. */
type Metric = { readonly by: LimitEstimate["by"]; readonly threshold: number; readonly of: (stage: Stage) => number }

const metricsOf = (condition: StopCondition): Metric[] => [
  ...condition.bounds.flatMap(({ metric, percentile, maxMs }): Metric[] =>
    metric !== "latency"
      ? []
      : percentile === 95
        ? [{ by: "p95", threshold: maxMs, of: (stage) => stage.latency_ms.p95 }]
        : percentile === 99
          ? [{ by: "p99", threshold: maxMs, of: (stage) => stage.latency_ms.p99 }]
          : [],
  ),
  ...(condition.errorRatio === undefined
    ? []
    : [{ by: "errors" as const, threshold: condition.errorRatio, of: (stage: Stage) => stage.failed_rate }]),
]

/** Выдержанная ступень H и упавшая F вердикта; иначе — оценки нет. */
function boundsOf(
  summary: VerdictSummary,
  verdict: Verdict,
  conditions: Conditions,
): { held: Stage; failed: Stage; h: number; f: number } | undefined {
  const stages = summary.stages ?? []
  if (verdict.kind === "limit" || verdict.kind === "slo") {
    const { held, breaker } = analyzeStaircase(summary, conditions)
    // Остановка по SLO называет свою ступень, даже если до неё одна уже не держала.
    const failed =
      summary.slo_stop === undefined ? breaker?.stage : stages.find((stage) => stage.id === summary.slo_stop?.stage_id)
    return held === undefined || failed === undefined
      ? undefined
      : { held, failed, h: held.target_rps, f: failed.target_rps }
  }
  if (verdict.kind === "search") {
    const decisions = summary.search?.decisions ?? []
    if (
      (verdict.end !== "precision" && verdict.end !== "inconclusive_zone") ||
      verdict.pass === null ||
      verdict.fail === null
    )
      return undefined
    const pass = decisions.find((d) => d.outcome === "pass" && d.rps === verdict.pass)
    const fail = decisions.find((d) => d.outcome === "fail" && d.rps === verdict.fail)
    const held = stages.find((stage) => stage.id === pass?.stage)
    const failed = stages.find((stage) => stage.id === fail?.stage)
    return held === undefined || failed === undefined ? undefined : { held, failed, h: verdict.pass, f: verdict.fail }
  }
  return undefined
}

/**
 * «Предел ≈ N» между выдержанной частотой H и упавшей ступенью F (live-series, «Итог»): линейно по метрике, на
 * которой упала F, до её порога T. У `limit` — доля ошибок против 1 %; у `slo` и поиска — первое условие остановки
 * без `workflows`/`operations`, у которого m(H) < T < m(F). Оценки нет (null), если F — разгон, F не довезена
 * генератором, метрики нет или округлённое N не строго между H и F в единицах клиента.
 */
export function limitEstimateOf(summary: VerdictSummary, conditions: Conditions, unit: RateUnit): LimitEstimate | null {
  const verdict = verdictOf(summary, conditions)
  if (verdict === null) return null
  const bounds = boundsOf(summary, verdict, conditions)
  if (bounds === undefined) return null
  const { held, failed, h, f } = bounds
  // Разгон: p95/p99 собраны по всему диапазону частот, и остановка по SLO могла прийти ниже цели.
  if (failed.start_rps !== failed.target_rps || !(f > h)) return null
  const row = stageVerdicts(summary, conditions).rows.find((r) => r.stage.id === failed.id)
  if (row === undefined || row.outcome === "not_delivered") return null
  const candidates: Metric[] =
    verdict.kind === "limit"
      ? [{ by: "errors", threshold: MAX_HEALTHY_FAILED_RATE, of: (stage) => stage.failed_rate }]
      : (conditions ?? []).filter(onAllRequests).flatMap(metricsOf)
  const metric = candidates.find((m) => m.of(held) < m.threshold && m.threshold < m.of(failed))
  if (metric === undefined) return null
  const mh = metric.of(held)
  const n = h + ((f - h) * (metric.threshold - mh)) / (metric.of(failed) - mh)
  const value = Math.round(inUnit(n, unit))
  if (value <= inUnit(h, unit) || value >= inUnit(f, unit)) return null
  return { value, unit, held: h, failed: f, by: metric.by }
}
