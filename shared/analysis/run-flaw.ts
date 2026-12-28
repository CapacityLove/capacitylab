// Годится ли прогон как измерение и выдержал ли он нагрузку.

import { failedSetup } from "./setups"
import { measuredView } from "./measured"
import { MAX_HEALTHY_FAILED_RATE, MIN_HEALTHY_DELIVERED } from "./stages"
import type { Summary as SharedSummary } from "./summary"

/**
 * Почему прогон не измерение: по его числам нельзя судить о цели. Одно определение для гейта, кода
 * выхода CLI, программы, выбора базы сравнения и разброса.
 *   setup_failed — setup не прошёл, нагрузка не запускалась;
 *   user_setup_failed — все пользователи одного workflow выбыли на подготовке, и прогон на этом остановлен;
 *   target_stop — цель не отвечала или предъявила чужой сертификат;
 *   generator_stop — генератору самому не хватило процессора, памяти, файлов или портов или не отвечал его прокси, и он остановил прогон;
 *   generator_abort — генератор оборвался, сводка неполная;
 *   lost_region — машина региона не прислала результат, хотя прогон никто не останавливал;
 *   no_requests — не ушло ни одного запроса.
 */
export type RunFlaw =
  | "setup_failed"
  | "user_setup_failed"
  | "target_stop"
  | "generator_stop"
  | "generator_abort"
  | "lost_region"
  | "no_requests"

type OutcomeSummary = Pick<SharedSummary, "requests" | "failed_rate" | "unsent_dispatch" | "unsent_slot"> &
  Partial<
    Pick<
      SharedSummary,
      | "business_operations"
      | "setup"
      | "setups"
      | "workflows_dropped"
      | "target_stop"
      | "generator_stop"
      | "generator_abort"
      | "slo_stop"
      | "regions"
      | "measured"
      | "workflows"
    >
  >

export function runFlaw(summary: OutcomeSummary): RunFlaw | undefined {
  if (failedSetup(summary) !== undefined) return "setup_failed"
  if (summary.target_stop !== undefined) return "target_stop"
  if (summary.workflows?.some(({ user_setup: setup }) => setup?.all_lost === true) === true) return "user_setup_failed"
  if (summary.generator_stop !== undefined) return "generator_stop"
  if (summary.generator_abort !== undefined) return "generator_abort"
  // После остановки по SLO остальные машины уничтожает сам Worker: их отсутствие — не потеря.
  if (summary.slo_stop === undefined && (summary.regions ?? []).some((part) => part.lost === true)) return "lost_region"
  if (summary.requests === 0) return "no_requests"
  return undefined
}

/** Не начатые итерации: генератор не успел при свободном слоте и тики, не дождавшиеся слота. */
export const unsentIterations = (summary: Pick<SharedSummary, "unsent_dispatch" | "unsent_slot">): number =>
  summary.unsent_dispatch + summary.unsent_slot

/** Доля заданных итераций, которую генератор не начал: 0 — нагрузка доставлена целиком. */
export function unsentShare(
  summary: Pick<SharedSummary, "requests" | "unsent_dispatch" | "unsent_slot"> &
    Partial<Pick<SharedSummary, "business_operations">>,
): number {
  const unsent = unsentIterations(summary)
  if (unsent <= 0) return 0
  return unsent / (unsent + (summary.business_operations ?? summary.requests))
}

/**
 * Цель выдержала прогон постоянной частоты: это измерение, остановки по SLO не было, ошибок меньше
 * 1 % и начато не меньше 95 % заданных итераций — те же пороги, что у ступени (`stageHealthy`).
 */
export function runHeld(summary: OutcomeSummary): boolean {
  return (
    runFlaw(summary) === undefined &&
    summary.slo_stop === undefined &&
    measuredView(summary).failed_rate < MAX_HEALTHY_FAILED_RATE &&
    unsentShare(summary) <= 1 - MIN_HEALTHY_DELIVERED
  )
}
