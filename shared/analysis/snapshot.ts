// Снимок базы (`summary.previous`) — один сборщик для Worker (приёмка результата, пара по запросу) и офлайн-базы
// Enterprise CLI. Чистые функции: выбор базы, регион и спеку прогона знает вызывающий.
import type { Comparability } from "./comparability.js"
import { downscale } from "./histogram.js"
import { measuredView } from "./measured.js"
import { previousDetailsOf, type PreviousRun } from "./previous.js"
import { heldIsLowerBound, heldTargetRps } from "./staircase.js"
import type { OperationLatency, Summary } from "./summary.js"
import type { StopCondition } from "../load-plan.js"

/** Какой прогон взят базой и что известно о паре; числа берутся из сводки базы. */
export type SnapshotFacts = Pick<
  PreviousRun,
  "run_id" | "created_at" | "explicit" | "pinned" | "other_region" | "differs"
> &
  Pick<Comparability, "same_scenario" | "same_schedule" | "reasons">

/** Снимок базы для «было → стало» и выводов между прогонами. Чего в сводке базы нет, того нет и в снимке. */
export function snapshotOfBase(
  facts: SnapshotFacts,
  whole: Summary,
  /** SLO текущего прогона: пределы обеих сторон судят одинаково, и смена SLO не выглядит сменой предела. */
  conditions: ReadonlyArray<StopCondition> | undefined,
): PreviousRun {
  const summary = measuredView(whole)
  const held = heldTargetRps(summary, conditions)
  return {
    run_id: facts.run_id,
    created_at: facts.created_at,
    explicit: facts.explicit,
    ...(facts.pinned === true ? { pinned: true } : {}),
    same_scenario: facts.same_scenario,
    same_schedule: facts.same_schedule,
    ...(facts.other_region === undefined ? {} : { other_region: facts.other_region }),
    rps_actual: summary.rps_actual,
    failed_rate: summary.failed_rate,
    latency_ms: { med: summary.latency_ms.med, p95: summary.latency_ms.p95, p99: summary.latency_ms.p99 },
    ...(held === undefined ? {} : { held_rps: held }),
    ...(held !== undefined && heldIsLowerBound(summary) ? { held_lower_bound: true } : {}),
    ...(summary.latency_hist === undefined ? {} : { latency_hist: downscale(summary.latency_hist, 4) }),
    ...avgBytesMap(summary),
    ...p95Maps(summary),
    ...(facts.reasons.length === 0 ? {} : { reasons: [...facts.reasons] }),
    ...previousDetailsOf(summary, conditions),
    ...(facts.differs === undefined ? {} : { differs: facts.differs }),
  }
}

/** Байт тела ответов, как их видит приложение: сжатие включили или выключили — размер ответа от этого не изменился. */
export const bodyBytesOf = (
  row: Pick<OperationLatency, "requests" | "bytes_in" | "bytes_decoded" | "encodings">,
): number | undefined =>
  Object.values(row.encodings ?? {}).reduce((sum, count) => sum + count, 0) >= row.requests
    ? (row.bytes_decoded ?? row.bytes_in)
    : row.bytes_in

/** Средний размер ответа по операциям базового прогона, байт (только при bytes_in). */
function avgBytesMap(summary: Summary): { operations_avg_bytes?: Record<string, number> } {
  const entries = (summary.operations ?? []).flatMap((row) =>
    bodyBytesOf(row) === undefined || row.requests <= 0
      ? []
      : [[row.operation, Math.round((bodyBytesOf(row)! / row.requests) * 100) / 100] as const],
  )
  return entries.length === 0 ? {} : { operations_avg_bytes: Object.fromEntries(entries) }
}

/** p95 по шагам и сценариям сводки, для сравнения каждого из них с базой. */
export function p95Maps(whole: Summary): {
  operations_p95?: Record<string, number>
  workflows_p95?: Record<string, number>
  groups_p95?: Record<string, number>
} {
  const summary = measuredView(whole)
  const operations = Object.fromEntries((summary.operations ?? []).map((row) => [row.operation, row.latency_ms.p95]))
  // Имя группы — `workflow: путь`, как в печати.
  const groups = (summary.groups ?? []).flatMap((row) =>
    row.duration_ms === undefined ? [] : [[`${row.workflow}: ${row.path}`, row.duration_ms.p95] as const],
  )
  const workflows = Object.fromEntries((summary.workflows ?? []).map((row) => [row.workflow, row.duration_ms.p95]))
  return {
    ...(Object.keys(operations).length > 0 ? { operations_p95: operations } : {}),
    ...(Object.keys(workflows).length > 0 ? { workflows_p95: workflows } : {}),
    ...(groups.length > 0 ? { groups_p95: Object.fromEntries(groups) } : {}),
  }
}
