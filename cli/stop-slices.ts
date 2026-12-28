import { Result } from "effect"
import { minSample } from "../shared/analysis/share-test.js"
import { type LoadPlan, type StopCondition, type StopConditions, TIME_SLICES_MAX } from "../shared/load-plan.js"

/** `slice` nobody wrote: the plan decides it, see [[withSlices]]. A plan never carries it. */
export const AUTO_SLICE = 0
const SLICES = [1, 5, 10, 30, 60] as const

type Hold = Readonly<{ id: string; seconds: number; answers: number | undefined }>

/** Holds of the plan and the answers per second a condition gets there; ramps and warm-ups are not judged. */
function holdsOf(workflows: LoadPlan["workflows"], condition: StopCondition): readonly Hold[] {
  const holds = new Map<string, Hold>()
  for (const { id, role, arrivals, phases, program } of workflows) {
    if (role === "background" || arrivals.kind === "once") continue
    if (condition.workflows !== undefined && !condition.workflows.includes(id)) continue
    const steps = program.steps.filter(({ operationId }) => condition.operations?.includes(operationId) ?? true).length
    for (const phase of phases) {
      if (phase.measure === false || phase.shape !== undefined || phase.startRateMilli !== phase.rateMilli) continue
      const before = holds.get(phase.id)
      holds.set(phase.id, {
        id: phase.id,
        seconds: phase.durationSeconds,
        // Users answer at their own pace, a group or a label picks a part nobody can count in advance.
        answers:
          arrivals.kind !== "open" || condition.group !== undefined || condition.labels !== undefined
            ? undefined
            : (before?.answers ?? 0) + (phase.rateMilli / 1000) * steps,
      })
    }
  }
  return [...holds.values()].filter(({ answers }) => answers !== 0)
}

/** Answers one slice needs: a slice is judged by its own percentile, without an interval. */
const neededOf = ({ bounds, errorRatio = 1 }: StopCondition): number =>
  Math.max(
    ...bounds.map(({ percentile }) => minSample(percentile / 100)),
    errorRatio < 1 ? minSample(1 - errorRatio) : 1,
  )

/** Conditions with `during`: `slice` is chosen by the rate, and one too short or too long is refused. */
export function withSlices(
  stop: StopConditions,
  workflows: LoadPlan["workflows"],
): Result.Result<StopConditions, string> {
  const conditions: StopCondition[] = []
  let slices = 0
  for (const condition of stop.conditions) {
    const { timeShare, label } = condition
    if (timeShare === undefined) {
      conditions.push(condition)
      continue
    }
    const holds = holdsOf(workflows, condition)
    if (holds.length === 0)
      return Result.fail(`${label}: during is judged on stages of one rate, and this run has none`)
    const total = (slice: number) => holds.reduce((sum, { seconds }) => sum + Math.floor(seconds / slice), 0)
    const needed = neededOf(condition)
    // Other metrics have as many samples as their steps give: only the engine counts those.
    const counted = condition.bounds.every(({ metric }) => metric === "latency")
    const slowest = Math.min(...holds.flatMap(({ answers }) => (answers === undefined || !counted ? [] : [answers])))
    const least = Number.isFinite(slowest) ? Math.ceil(needed / slowest) : undefined
    const slice =
      timeShare.sliceSeconds === AUTO_SLICE
        ? (SLICES.find(
            (each) => (least === undefined ? each === 60 : each >= least) && total(each) <= TIME_SLICES_MAX,
          ) ?? Math.max(60, least ?? 0))
        : timeShare.sliceSeconds
    if (least !== undefined && slice < least)
      return Result.fail(
        `${label}: a slice of ${slice} s gets about ${+(slowest * slice).toFixed(1)} answers and needs ${needed}: write slice: ${least}s or longer`,
      )
    const short = holds.find(({ seconds }) => seconds < slice)
    if (short !== undefined)
      return Result.fail(
        `${label}: a slice of ${slice} s does not fit into stage ${short.id} of ${short.seconds} s: hold it longer${least !== undefined && least <= short.seconds ? ` or write slice: ${least}s` : ""}`,
      )
    slices += total(slice)
    conditions.push({ ...condition, timeShare: { ...timeShare, sliceSeconds: slice } })
  }
  return slices > TIME_SLICES_MAX
    ? Result.fail(`during: the run has ${slices} slices, at most ${TIME_SLICES_MAX}: write a longer slice`)
    : Result.succeed({ ...stop, conditions })
}
