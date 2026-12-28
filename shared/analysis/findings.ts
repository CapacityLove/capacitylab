// Общее у выводов о стримах и WebSocket: вид вывода и ступень, которой не хватило параллельности генератора.

import { ENGINE_MAX_IN_FLIGHT } from "../load-plan"
import type { StageSummary as SharedStageSummary } from "./summary"

/** Структурированная находка разбора стримов/WebSocket/транспорта: поля-доказательства и текст. */
export type StructuredFinding = {
  readonly rule: string
  readonly severity: "ok" | "warn" | "bad"
  readonly scope: Readonly<Record<string, unknown>>
  readonly evidence: Readonly<Record<string, unknown>>
  readonly message: string
}

/**
 * Первая ступень, которую генератор не доставил: начал меньше 90% задуманных итераций (среднее
 * между начальной и целевой частотой ступени). Долгие итерации (стримы, сессии) держат VU и
 * упираются в --max-vus раньше, чем в цель; тогда выводы выше этой ступени не о цели.
 */
export function generatorShortStage<R extends { readonly stage: SharedStageSummary; readonly elapsed: number }>(
  rows: ReadonlyArray<R>,
  /**
   * Первая ступень, где цель уже не справлялась (колено, обрывы): с неё итерации длиннее из-за цели,
   * они и держат VU, так что недодача там — следствие, а не ошибка генератора.
   */
  targetLimitAt?: R,
): { readonly at: R; readonly planned: number; readonly started: number } | undefined {
  const until = targetLimitAt === undefined ? rows.length : rows.indexOf(targetLimitAt)
  for (const row of rows.slice(0, until)) {
    const planned = (row.stage.start_rps + row.stage.target_rps) / 2
    // Начатые итерации (свой генератор): planned − unsent_dispatch − unsent_slot. Итерация длиннее ступени
    // кончается в следующей, поэтому законченные (business_operations) недодачу не показывают; при ранней
    // остановке по slo_stop elapsed включает дожидание открытых стримов, но доля начатых тиков всё равно ≥ 90%.
    const { planned: ticks, unsent_dispatch: lateTicks = 0, unsent_slot: noSlot = 0 } = row.stage
    if (ticks !== undefined) {
      if (ticks > 0 && ticks - lateTicks - noSlot >= ticks * 0.9) continue
      const started = (ticks - lateTicks - noSlot) / Math.min(row.elapsed, row.stage.duration_s)
      if (planned > 0 && started < planned * 0.9) return { at: row, planned, started }
      continue
    }
    const started = row.stage.business_operations / row.elapsed
    if (planned > 0 && started < planned * 0.9) return { at: row, planned, started }
  }
  return undefined
}

/** Сколько VU нужно на пике: целевая частота × средняя длина итерации, с запасом 20%. */
const vusFor = (targetRps: number, iterationMs: number) => Math.ceil(targetRps * (iterationMs / 1000) * 1.2)

/**
 * Совет поднять --max-vus — только в его пределах (ENGINE_MAX_IN_FLIGHT): дальше VU прогона не бывает, и совет вёл бы
 * в отказ. Сверх него — сколько нужно и что делать вместо этого.
 */
export function raiseVUs(targetRps: number, iterationMs: number, what: string): string {
  const vus = vusFor(targetRps, iterationMs)
  if (vus <= ENGINE_MAX_IN_FLIGHT) return ` Raise --max-vus to about ${vus}.`
  return ` Holding them takes ~${vus} at once, above the ${ENGINE_MAX_IN_FLIGHT} --max-vus allows: lower the rate or shorten the ${what}. Without --max-vus the limit follows from the holds.`
}
