// План нагрузки открытой модели одного workflow: частоты ступеней.
// Одни и те же функции считают его в компиляторе LOAD/ (cli/spec.ts)
// и на сервере, когда шаг программы переводится на новую частоту (src/program.ts): результат совпадает
// с компиляцией на этой частоте без копий формул.
import { type EngineWorkflow, openInFlightOf } from "./engine-load"
import type { Phase } from "./load-plan"

export type OpenStage = Readonly<{
  targetRps: number
  durationSeconds: number
  measure?: false
  fromRps?: number
  shape?: string
  count?: number
  burst?: NonNullable<Phase["burst"]>
}>

/** Ступень разогрева (`warmup`): стоит первой и в итог не входит. */
export const WARMUP_STAGE = "warmup"

/** Целые доли `total` по весам (каждому не меньше 1), в сумме ровно `total`: метод наибольшего остатка. */
export function splitByWeight(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((acc, weight) => acc + weight, 0)
  const spare = total - weights.length
  const exact = weights.map((weight) => (spare * weight) / sum)
  const shares = exact.map((value) => 1 + Math.floor(value))
  let left = total - shares.reduce((acc, value) => acc + value, 0)
  const order = exact
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index)
  for (const { index } of order) {
    if (left <= 0) break
    shares[index]! += 1
    left -= 1
  }
  return shares
}

/** `total` целыми долями по весам, в сумме ровно он; доля бывает и нулём. */
export function shareByWeight(total: number, weights: readonly number[]): number[] {
  return splitCounts([{ targetRps: 0, durationSeconds: 1, count: total }], weights)[0]!
}

/**
 * Итерации ступеней с точным числом, по весам сценариев: `[ступень][сценарий]`, `undefined` — ступень идёт по частоте.
 * Сумма строки — ровно число ступени, накопленный итог сценария держится своей доли: у формы из многих отрезков
 * малые числа не теряют редкий сценарий.
 */
export function splitCounts(stages: ReadonlyArray<OpenStage>, weights: readonly number[]) {
  const sum = weights.reduce((acc, weight) => acc + weight, 0)
  const given = weights.map(() => 0)
  let total = 0
  return stages.map(({ count, burst }) => {
    const size = count ?? burst?.size
    if (size === undefined) return undefined
    total += size
    const due = weights.map((weight, index) => (total * weight) / sum - given[index]!)
    const own = due.map((value) => Math.max(0, Math.floor(value + 1e-9)))
    let left = size - own.reduce((acc, value) => acc + value, 0)
    const order = due
      .map((value, index) => ({ index, rest: value - own[index]! }))
      .sort((a, b) => b.rest - a.rest || a.index - b.index)
    for (const { index } of order) {
      if (left <= 0) break
      own[index]! += 1
      left -= 1
    }
    own.forEach((value, index) => (given[index]! += value))
    return own
  })
}

/** Фазы открытого workflow с долей `share` от общей частоты и пик его частоты, итераций в секунду. */
export function openPhases(input: {
  readonly stages: ReadonlyArray<OpenStage>
  readonly startRps: number
  readonly share: number
  /** Секунд разогрева перед расписанием, на его начальной частоте. */
  readonly warmupSeconds?: number | undefined
  /** Доля этого workflow в числе ступени (`splitCounts`); нет — всё число ступени. */
  readonly counts?: ReadonlyArray<number | undefined>
}): { phases: Phase[]; peakRps: number } {
  const { stages, startRps, share, warmupSeconds = 0, counts } = input
  // Тысячные итерации в секунду: дробные доли (0.1 итерации/с) остаются точными.
  const milli = (rps: number) => Math.max(rps > 0 ? 1 : 0, Math.round(rps * share * 1000))
  const phases: Phase[] = []
  let startsAfterSeconds = warmupSeconds
  let startRateMilli = milli(startRps)
  let peakMilli = startRateMilli
  if (warmupSeconds > 0)
    phases.push({
      id: WARMUP_STAGE,
      startsAfterSeconds: 0,
      durationSeconds: warmupSeconds,
      startRateMilli,
      rateMilli: startRateMilli,
      measure: false,
    })
  for (const [index, { targetRps, durationSeconds, measure, fromRps, shape, count, burst }] of stages.entries()) {
    const rateMilli = milli(targetRps)
    if (fromRps !== undefined) startRateMilli = milli(fromRps)
    const own = counts?.[index] ?? count ?? burst?.size
    // Отрезок формы, где редкому сценарию не досталось ни одной итерации.
    const idle = own === 0
    peakMilli = Math.max(peakMilli, startRateMilli, rateMilli, (burst === undefined ? 0 : own!) * 1000)
    phases.push({
      id: `stage_${index + 1}`,
      startsAfterSeconds,
      durationSeconds,
      startRateMilli: idle ? 0 : startRateMilli,
      rateMilli: idle ? 0 : rateMilli,
      ...(measure === false ? { measure } : {}),
      ...(shape === undefined ? {} : { shape }),
      ...(count === undefined || idle ? {} : { count: own! }),
      ...(burst === undefined || idle ? {} : { burst: { ...burst, size: own! } }),
    })
    startsAfterSeconds += durationSeconds
    startRateMilli = rateMilli
  }
  return { phases, peakRps: peakMilli / 1000 }
}

type PlanLike = Readonly<{ workflows: ReadonlyArray<EngineWorkflow & Readonly<{ id: string; maxInFlight: number }>> }>

/**
 * Скомпилированный план постоянной частоты (шаблон шага программы), переведённый на `rate` итераций/с
 * всего: workflow из `mix` пересчитываются теми же формулами, что в компиляторе, остальное (фон,
 * setup, teardown, условия остановки) не зависит от частоты и остаётся. `maxVUs` — заданное при
 * компиляции --max-vus, если было.
 */
export function rescaleConstantPlan<P extends PlanLike>(
  plan: P,
  rate: number,
  mix: Readonly<Record<string, number>>,
  maxVUs?: number,
): P {
  const load = plan.workflows.filter((workflow) => workflow.role === "load" && mix[workflow.id] !== undefined)
  const own = load[0]?.phases ?? []
  const warmupSeconds = own.find(({ id }) => id === WARMUP_STAGE)?.durationSeconds
  const durationSeconds = own.find(({ id }) => id !== WARMUP_STAGE)?.durationSeconds ?? 0
  const totalWeight = load.reduce((sum, workflow) => sum + mix[workflow.id]!, 0)
  const shares =
    maxVUs === undefined
      ? undefined
      : splitByWeight(
          Math.max(load.length, maxVUs),
          load.map((workflow) => mix[workflow.id]!),
        )
  const workflows = plan.workflows.map((workflow) => {
    const index = load.indexOf(workflow)
    if (index < 0) return workflow
    const { phases } = openPhases({
      stages: [{ targetRps: rate, durationSeconds }],
      startRps: rate,
      share: mix[workflow.id]! / totalWeight,
      warmupSeconds,
    })
    return { ...workflow, phases, maxInFlight: openInFlightOf({ ...workflow, phases }, { vus: shares?.[index] }) }
  })
  return { ...plan, workflows }
}
