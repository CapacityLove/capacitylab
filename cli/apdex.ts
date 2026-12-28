// `x-capacitylab-load.apdex` и `report --apdex`: границы словами — в миллисекунды; без `tolerated` — четыре `satisfied`,
// как в стандарте Apdex.
import { Result, Schema } from "effect"
import type { ApdexTarget } from "../shared/analysis/apdex.js"
import type { LoadPlan } from "../shared/load-plan.js"
import { durationMs } from "./duration.js"

const duration = Schema.Union([Schema.String.check(Schema.isMaxLength(32)), Schema.Finite])
const bounds = { satisfied: duration, tolerated: Schema.optionalKey(duration) }
export const apdexStepSchema = Schema.Struct(bounds)
export const apdexSchema = Schema.Struct({
  ...bounds,
  at_least: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
})
type Authored = typeof apdexSchema.Type

export type FolderApdex = ApdexTarget & {
  /** Шаги со своими границами: операцию шага знает план. */
  readonly own: ReadonlyArray<
    Readonly<{ workflow: string; step: string }> & Pick<ApdexTarget, "satisfied_ms" | "tolerated_ms">
  >
}

export function apdexBounds({ satisfied, tolerated }: Pick<Authored, "satisfied" | "tolerated">) {
  const fast = durationMs(satisfied)
  const slow = tolerated === undefined ? (fast ?? 0) * 4 : durationMs(tolerated)
  if (fast === undefined || slow === undefined || fast < 1 || slow > 3_600_000)
    return Result.fail("apdex takes times up to 1h: {satisfied: 500ms, tolerated: 2s}")
  if (slow < fast) return Result.fail("apdex: tolerated is not below satisfied")
  return Result.succeed({ satisfied_ms: fast, tolerated_ms: slow })
}

type Block = Readonly<{ apdex?: unknown }>
type Document = Readonly<{
  "x-capacitylab-load"?: Block
  workflows?: ReadonlyArray<
    Readonly<{ workflowId: string; steps?: ReadonlyArray<Readonly<{ stepId: string; "x-capacitylab-load"?: Block }>> }>
  >
}>

/** Документ, уже проверенный схемами: границы прогона и его шагов. */
export function folderApdex(
  document: unknown,
): Result.Result<FolderApdex | undefined, Readonly<{ at: string; message: string }>> {
  return Result.gen(function* () {
    const { "x-capacitylab-load": block, workflows = [] } = document as Document
    const whole = block?.apdex as Authored | undefined
    const steps = workflows.flatMap(({ workflowId, steps = [] }, w) =>
      steps.flatMap((step, s) => {
        const value = step["x-capacitylab-load"]?.apdex as Authored | undefined
        return value === undefined
          ? []
          : [
              {
                workflow: workflowId,
                step: step.stepId,
                value,
                at: `/workflows/${w}/steps/${s}/x-capacitylab-load/apdex`,
              },
            ]
      }),
    )
    if (whole === undefined) {
      if (steps.length === 0) return undefined
      return yield* Result.fail({
        at: steps[0]!.at,
        message: "apdex of a step goes beside apdex of the document: write x-capacitylab-load.apdex there too",
      })
    }
    const read = (value: Authored, at: string) => Result.mapError(apdexBounds(value), (message) => ({ at, message }))
    const own = []
    for (const { workflow, step, value, at } of steps) own.push({ workflow, step, ...(yield* read(value, at)) })
    return {
      ...(yield* read(whole, "/x-capacitylab-load/apdex")),
      ...(whole.at_least === undefined ? {} : { at_least: whole.at_least }),
      own,
    }
  })
}

/** Границы шагов по операциям: их называет сводка. */
export function apdexTarget({ own, ...target }: FolderApdex, workflows: LoadPlan["workflows"]): ApdexTarget {
  const steps = own.flatMap(({ workflow, step, satisfied_ms, tolerated_ms }) =>
    workflows
      .filter(({ id }) => id === workflow)
      .flatMap(({ program }) => program.steps.filter(({ stepId }) => stepId === step))
      .map(({ operationId }) => [operationId, { satisfied_ms, tolerated_ms }] as const),
  )
  return steps.length === 0 ? target : { ...target, steps: Object.fromEntries(steps) }
}

/** `--apdex 500ms` или `500ms,2s`: другие границы прогона; порог и границы шагов остаются. */
export function apdexFlag(text: string, before: ApdexTarget | undefined): Result.Result<ApdexTarget, string> {
  const [satisfied = "", tolerated, more] = text.split(",").map((part) => part.trim())
  if (more !== undefined) return Result.fail("--apdex takes one or two times: 500ms,2s")
  return Result.map(apdexBounds({ satisfied, ...(tolerated === undefined ? {} : { tolerated }) }), (bounds) => ({
    ...before,
    ...bounds,
  }))
}
