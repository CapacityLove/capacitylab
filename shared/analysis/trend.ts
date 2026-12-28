// Ряд прогонов одного сценария (`report.trends`): показатель сводки и строки терминала.
import { Schema } from "effect"
import { measuredView } from "./measured.js"
import { heldTargetRps } from "./staircase.js"
import type { StopCondition } from "../load-plan.js"
import type { Summary } from "./summary.js"

export const TrendMetric = Schema.Literals(["p50", "p95", "p99", "errors", "rate", "limit"])
export type TrendMetric = typeof TrendMetric.Type

/** Значение показателя; `step` — id операции. null — такого шага или предела в сводке нет. */
export function trendValue(
  whole: Summary,
  metric: TrendMetric,
  step: string | undefined,
  conditions: readonly StopCondition[] | undefined,
): number | null {
  const summary = measuredView(whole)
  if (metric === "limit") return step === undefined ? (heldTargetRps(summary, conditions) ?? null) : null
  const row = step === undefined ? undefined : summary.operations?.find(({ operation }) => operation === step)
  if (step !== undefined && row === undefined) return null
  const latency = row?.latency_ms ?? summary.latency_ms
  if (metric === "p50") return latency.med
  if (metric === "p95") return latency.p95
  if (metric === "p99") return latency.p99
  if (metric === "rate") {
    const seconds = summary.measured?.seconds ?? summary.duration_s
    return row === undefined ? summary.rps_actual : seconds > 0 ? row.requests / seconds : null
  }
  if (row === undefined) return summary.failed_rate
  const failed = summary.failures?.find(({ operation }) => operation === step)?.failed ?? 0
  return row.requests > 0 ? failed / row.requests : null
}

type Point = Readonly<{
  run_id: string
  at: string
  value: number | null
  comparable: boolean
  reason?: string
  tags: readonly string[]
  baseline: boolean
}>
export type Trend = Readonly<{
  metric: TrendMetric
  points: readonly Point[]
  noise: number | null
  needed: number
  shift?: Readonly<{ run_id: string; before: number; after: number }>
}>

const percent = (share: number) => `${(share * 100).toFixed(Math.abs(share) < 0.1 ? 1 : 0)} %`

export const trendNumber = (metric: TrendMetric, value: number | null): string => {
  if (value === null) return "—"
  if (metric === "errors") return `${(value * 100).toFixed(2)} %`
  const shown = value >= 100 ? value.toFixed(0) : value.toFixed(1)
  return metric === "rate" ? `${shown} req/s` : metric === "limit" ? `${shown} iterations/s` : `${shown} ms`
}

export function trendLines(trend: Trend): string[] {
  const { metric, points, noise, shift, needed } = trend
  if (points.length === 0) return ["No finished runs match."]
  const from = points.find(({ run_id }) => run_id === shift?.run_id)
  const counted = points.filter(({ comparable }) => comparable).length
  const verdict =
    noise === null
      ? `Too few runs to see a shift: ${counted} of ${needed}.`
      : shift === undefined || from === undefined
        ? `No shift is visible. The noise of the series is ±${percent(noise)}.`
        : `Shift: from ${trendNumber(metric, shift.before)} to ${trendNumber(metric, shift.after)}${shift.before > 0 ? ` (${shift.after > shift.before ? "+" : ""}${percent(shift.after / shift.before - 1)})` : ""} since ${[from.run_id, ...from.tags].join(", ")}, ${from.at.slice(0, 10)}. The noise of the series is ±${percent(noise)}.`
  return [
    ...points.map(
      ({ run_id, at, value, comparable, reason, baseline, tags }) =>
        `  ${at.slice(0, 16).replace("T", " ")}  ${run_id.slice(0, 8)}  ${trendNumber(metric, value).padStart(12)}${comparable ? "" : `  not compared: ${reason ?? "other"}`}${baseline ? "  baseline" : ""}${run_id === shift?.run_id ? "  <- shift" : ""}${tags.length === 0 ? "" : `  ${tags.join(" ")}`}`,
    ),
    verdict,
  ]
}
