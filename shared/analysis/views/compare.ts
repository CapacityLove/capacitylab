// Модель сравнения двух прогонов: кривая ёмкости, изменения p95 по операциям со спарклайном истории и
// предупреждения, почему сравнение может врать. Чистые функции.
import type { Summary } from "../summary"
import { type StopCondition, boundOf, onAllRequests, percentileName } from "../../load-plan"
import { stageDeliveredRate, stageElapsed, stageRan } from "../stages"

/** Что сравнивают: p95 или p99 времени ответа (мс) или доля ошибок (%). */
export type CompareMetric = "p95" | "p99" | "errors"
export const COMPARE_METRICS: ReadonlyArray<CompareMetric> = ["p95", "p99", "errors"]
export const compareMetricOf = (value: string | null): CompareMetric =>
  value === "p99" || value === "errors" ? value : "p95"

export type CapacityPoint = { readonly rate: number; readonly value: number }

/** Ступени, которые шли: выдержанная частота ступени (итераций/s) → p95, p99 или ошибки ступени, %. */
export function capacityPoints(
  summary: Pick<Summary, "stages" | "duration_s">,
  metric: CompareMetric = "p95",
): CapacityPoint[] {
  const stages = summary.stages ?? []
  const elapsed = stageElapsed(stages, summary.duration_s)
  return stages
    .map((stage, index) => ({ stage, seconds: elapsed[index] ?? 0 }))
    .filter(({ seconds }) => stageRan(seconds))
    .map(({ stage, seconds }) => ({
      rate: stageDeliveredRate(stage, seconds),
      value: metric === "errors" ? stage.failed_rate * 100 : stage.latency_ms[metric],
    }))
}

export type OperationChange = {
  readonly operation: string
  readonly base: number | null
  readonly run: number | null
  /** Изменение к базе, %; нет одной из сторон или база 0 — null. */
  readonly pct: number | null
  /** Значение операции в прогонах истории, от старого к новому; прогон без операции пропущен. */
  readonly spark: ReadonlyArray<number>
  /** Цвет операции по палитре сценария (shared/views/units.ts colorOf); ставит страница. */
  readonly color?: string
}

type Comparable = Pick<Summary, "operations" | "stages">

/** Значение по операциям: p95/p99 — из `operations`; ошибки, % — сумма шагов ступеней (`stages[].steps`). */
function valueByOperation(summary: Partial<Comparable> | null, metric: CompareMetric): Map<string, number> {
  if (metric !== "errors")
    return new Map((summary?.operations ?? []).map((op) => [op.operation, op.latency_ms[metric]]))
  const sums = new Map<string, { requests: number; failed: number }>()
  for (const step of (summary?.stages ?? []).flatMap((stage) => stage.steps ?? [])) {
    const sum = sums.get(step.operation) ?? { requests: 0, failed: 0 }
    sums.set(step.operation, { requests: sum.requests + step.requests, failed: sum.failed + step.failed })
  }
  return new Map(
    [...sums]
      .filter(([, sum]) => sum.requests > 0)
      .map(([operation, sum]) => [operation, (sum.failed / sum.requests) * 100]),
  )
}

/**
 * Операции обоих прогонов: база, прогон, изменение и спарклайн. Сначала самые изменившиеся по модулю,
 * операции без пары — в конце.
 */
export function operationChanges(
  base: Partial<Comparable>,
  run: Partial<Comparable>,
  history: ReadonlyArray<Partial<Comparable>>,
  metric: CompareMetric = "p95",
): OperationChange[] {
  const before = valueByOperation(base, metric)
  const after = valueByOperation(run, metric)
  const past = history.map((summary) => valueByOperation(summary, metric))
  const names = [...new Set([...before.keys(), ...after.keys()])]
  return (
    names
      .map((operation) => {
        const b = before.get(operation) ?? null
        const r = after.get(operation) ?? null
        return {
          operation,
          base: b,
          run: r,
          pct: b !== null && r !== null && b > 0 ? ((r - b) / b) * 100 : null,
          spark: past.flatMap((p) => (p.has(operation) ? [p.get(operation)!] : [])),
        }
      })
      // Время ответа — по относительному изменению; ошибки — по разнице в пунктах: база там часто 0 %, и рост
      // 0 → 20 % важнее 1,0 → 1,1 %. Операции без пары — в конце.
      .sort((x, y) => changeOf(y, metric) - changeOf(x, metric))
  )
}

const changeOf = (row: Pick<OperationChange, "base" | "run" | "pct">, metric: CompareMetric): number =>
  row.base === null || row.run === null
    ? -1
    : metric === "errors"
      ? Math.abs(row.run - row.base)
      : row.pct === null
        ? -1
        : Math.abs(row.pct)

export type CompareSide = {
  readonly label: string
  readonly targetOrigin: string
  readonly digest: string
  readonly smoke: boolean
  readonly overlapped?: boolean
}

export type CompareWarning =
  | { readonly kind: "other_host"; readonly base: string; readonly run: string }
  | { readonly kind: "smoke"; readonly label: string }
  | { readonly kind: "overlapped"; readonly label: string }
  | { readonly kind: "other_scenario" }

/** Почему сравнение может врать; прогоны всё равно показываются. */
export function compareWarnings(base: CompareSide, run: CompareSide): CompareWarning[] {
  return [
    ...(base.targetOrigin !== run.targetOrigin
      ? [{ kind: "other_host" as const, base: base.targetOrigin, run: run.targetOrigin }]
      : []),
    ...[base, run].filter((side) => side.smoke).map((side) => ({ kind: "smoke" as const, label: side.label })),
    ...[base, run]
      .filter((side) => side.overlapped === true)
      .map((side) => ({ kind: "overlapped" as const, label: side.label })),
    ...(base.digest !== run.digest ? [{ kind: "other_scenario" as const }] : []),
  ]
}

/**
 * Линия SLO на кривой ёмкости: первое условие остановки прогона без `workflows`/`operations` с перцентилем,
 * равным метрике (мс), а для «Ошибки» — его `errorRatio` в процентах. Нет такого условия — null.
 */
export function sloLineOf(conditions: ReadonlyArray<StopCondition> | undefined, metric: CompareMetric): number | null {
  for (const c of conditions ?? []) {
    if (!onAllRequests(c)) continue
    if (metric === "errors" && c.errorRatio !== undefined) return c.errorRatio * 100
    const latency = boundOf(c, "latency")
    if (latency !== undefined && percentileName(latency) === metric) return latency.maxMs
  }
  return null
}
