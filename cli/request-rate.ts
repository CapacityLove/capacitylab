// Нагрузка в запросах в секунду: частоты расписания делятся на среднее число запросов итерации смеси.
import { Result } from "effect"
import { averageRequests } from "../shared/workflow-nodes.js"
import type { ParsedLoadFolder } from "./folder.js"
import { stageStarts } from "./schedule-forms.js"
import type { CompileSpecOptions, StageSpec } from "./spec.js"

/** Как написана нагрузка: `requestsPerSecond` или ступени с `unit: requests`, и сколько запросов в итерации. */
export type RequestLoad = Readonly<{
  requestsPerSecond?: number
  unit?: "requests"
  requestsPerIteration?: Readonly<Record<string, number>>
}>

/** Среднее по сценариям смеси; чего нет ни в плане, ни у автора — текст, почему. */
export function averagesOf(
  { workload }: Pick<ParsedLoadFolder, "workload">,
  given: RequestLoad["requestsPerIteration"] = {},
): Readonly<Record<string, number | string>> {
  return Object.fromEntries(
    workload.businessOperations.flatMap((business) => {
      if ((workload.mix[business.id] ?? 0) <= 0) return []
      const own = Object.hasOwn(given, business.id) ? given[business.id] : undefined
      if (own !== undefined) return [[business.id, own] as const]
      if (workload.rooms?.[business.id] !== undefined) return [[business.id, "a room"] as const]
      const found = averageRequests(business)
      return [
        [business.id, typeof found === "string" ? found : [...found.values()].reduce((sum, n) => sum + n, 0)] as const,
      ]
    }),
  )
}

/** Запросов на итерацию смеси при этих средних. */
export function mixAverage(mix: Readonly<Record<string, number>>, averages: Readonly<Record<string, number>>): number {
  const ids = Object.keys(averages).filter((id) => (mix[id] ?? 0) > 0)
  const total = ids.reduce((sum, id) => sum + mix[id]!, 0)
  return ids.reduce((sum, id) => sum + mix[id]! * averages[id]!, 0) / total
}

/** Средняя частота расписания: площадь под ним, делённая на длину. */
export function meanRate(stages: readonly StageSpec[], startRps: number | undefined): number {
  const starts = stageStarts(stages, startRps)
  const seconds = stages.reduce((sum, { durationSeconds }) => sum + durationSeconds, 0)
  return (
    stages.reduce((sum, stage, index) => sum + ((starts[index]! + stage.targetRps) / 2) * stage.durationSeconds, 0) /
    seconds
  )
}

/** Те же условия с частотами итераций; средние остаются в `requestAverages` для плана и отчёта. */
export function inIterations(
  folder: ParsedLoadFolder,
  options: CompileSpecOptions,
): Result.Result<CompileSpecOptions, string> {
  const { requestsPerSecond, unit, requestsPerIteration = {}, ...rest } = options
  const { workload } = folder
  if (options.smoke === true || (requestsPerSecond === undefined && unit === undefined)) return Result.succeed(rest)
  if (workload.model.kind === "closed")
    return Result.fail(
      "The closed model runs users, not a rate: requestsPerSecond and unit: requests are for the open model",
    )
  if (Object.keys(options.schedules ?? {}).length > 0)
    return Result.fail("A load in requests does not combine with schedules of workflows: write their rates as rps")
  const found = averagesOf(folder, requestsPerIteration)
  const averages: Record<string, number> = {}
  for (const [id, average] of Object.entries(found)) {
    if (typeof average === "string")
      return Result.fail(
        `How many requests an iteration of ${id} sends cannot be told from ${average}: write requestsPerIteration: {${id}: <number>} in the profile`,
      )
    averages[id] = average
  }
  const mean = mixAverage(workload.mix, averages)
  if (mean <= 0) return Result.fail("The workflows of the mix send no requests: write the load in iterations (rps)")
  if (requestsPerSecond !== undefined)
    return Result.succeed({ ...rest, rps: requestsPerSecond / mean, requestAverages: averages })
  if (rest.stages?.some(({ burst, count }) => burst !== undefined || count !== undefined) === true)
    return Result.fail("unit: requests is for rates: a burst and a number of iterations count iterations")
  return Result.succeed({
    ...rest,
    requestAverages: averages,
    ...(rest.startRps === undefined ? {} : { startRps: rest.startRps / mean }),
    ...(rest.stages === undefined
      ? {}
      : {
          stages: rest.stages.map((stage) => ({
            ...stage,
            targetRps: stage.targetRps / mean,
            ...(stage.fromRps === undefined ? {} : { fromRps: stage.fromRps / mean }),
          })),
        }),
  })
}
