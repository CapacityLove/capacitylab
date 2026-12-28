// Отбор строк отчёта (report.filters): убирает шаги и ступени из таблиц после расчёта. Итоги прогона, вердикт и ворота
// всегда считаются по целой сводке, поэтому отобранную ([[shownPart]]) судить нельзя.
import { Result } from "effect"
import { stageElapsed, stageStartTimes } from "./stages"
import { nearestNames } from "./suggest"
import type { Summary } from "./summary"

/** Имена, `*` — любые символы. */
export type Selection = Readonly<{
  only: ReadonlyArray<string>
  skip: ReadonlyArray<string>
  stages: ReadonlyArray<string>
}>
export type Selected = Readonly<{
  keepsStep: (operation: string) => boolean
  keepsStage: (id: string) => boolean
  /** «Shown: 3 of 50 steps; the totals … are for all of them.» */
  note: string
}>
type Names = Readonly<{ steps: ReadonlyArray<string>; stages: ReadonlyArray<string> | undefined }>

const LISTED = 10
const matcher = (pattern: string) => {
  const parts = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
  const whole = new RegExp(`^${parts.join(".*")}$`, "su")
  return (name: string) => whole.test(name)
}

const listed = (names: ReadonlyArray<string>) =>
  `${names.slice(0, LISTED).join(", ")}${names.length > LISTED ? ` and ${names.length - LISTED} more` : ""}`

function matching(flag: string, patterns: ReadonlyArray<string>, names: ReadonlyArray<string>, what: string) {
  for (const pattern of patterns) {
    if (names.some(matcher(pattern))) continue
    const near = nearestNames(pattern.replaceAll("*", ""), names)
    return Result.fail(
      `--${flag} ${pattern}: no such ${what}${near.length === 0 ? "" : `, did you mean ${near.join(", ")}?`} (${what}s: ${listed(names) || "none"})`,
    )
  }
  const matchers = patterns.map(matcher)
  return Result.succeed(new Set(names.filter((name) => matchers.some((matches) => matches(name)))))
}

export const isSelection = ({ only, skip, stages }: Selection): boolean => only.length + skip.length + stages.length > 0

/** Что останется в таблицах; шаблон без совпадений или пустой итог — отказ. Без `stages` ступени не проверяются. */
export function selectRows(selection: Selection, names: Names): Result.Result<Selected, string> {
  const { steps, stages } = names
  const only = matching("only-steps", selection.only, steps, "step")
  if (Result.isFailure(only)) return Result.fail(only.failure)
  const skip = matching("skip-steps", selection.skip, steps, "step")
  if (Result.isFailure(skip)) return Result.fail(skip.failure)
  const chosen = matching("stages", stages === undefined ? [] : selection.stages, stages ?? [], "stage")
  if (Result.isFailure(chosen)) return Result.fail(chosen.failure)
  const left = new Set(
    steps.filter((step) => (selection.only.length === 0 || only.success.has(step)) && !skip.success.has(step)),
  )
  if (steps.length > 0 && left.size === 0)
    return Result.fail(`--only-steps and --skip-steps leave no steps (steps: ${listed(steps)})`)
  const byStep = selection.only.length + selection.skip.length > 0
  const byStage = selection.stages.length > 0
  const shown = [
    ...(byStep ? [`${left.size} of ${steps.length} steps`] : []),
    ...(byStage ? [`${chosen.success.size} of ${stages?.length ?? 0} stages`] : []),
  ]
  return Result.succeed({
    keepsStep: (operation) => !byStep || left.has(operation),
    keepsStage: (id) => !byStage || chosen.success.has(id),
    note: `Shown: ${shown.join(", ")}; the totals, the verdict and the gate are for all of them.`,
  })
}

type Rows = Pick<Summary, "operations" | "failures" | "stages">
export const rowNames = (summary: Rows): Required<Names> => ({
  steps: [...new Set([...(summary.operations ?? []), ...(summary.failures ?? [])].map((row) => row.operation))],
  stages: (summary.stages ?? []).map((stage) => stage.id),
})

/** Отрезки выбранных ступеней, с; у поиска между ступенями паузы, и начало ступени знает его решение. */
function windowsOf(summary: Summary, keepsStage: Selected["keepsStage"]) {
  const stages = summary.stages ?? []
  const elapsed = stageElapsed(stages, summary.duration_s)
  const starts = new Map((summary.search?.decisions ?? []).map((decision) => [decision.stage, decision.start_s]))
  const planned = stageStartTimes(stages)
  return stages.flatMap((stage, index) => {
    const from = starts.get(stage.id) ?? planned[index]!
    return keepsStage(stage.id) ? [{ from, to: from + elapsed[index]! }] : []
  })
}

/** Сводка только с выбранными строками — для таблиц и графиков; числа прогона в ней прежние. */
export function shownPart(summary: Summary, selected: Selected | undefined): Summary {
  if (selected === undefined) return summary
  const { keepsStep, keepsStage } = selected
  const rows = <Row extends Readonly<{ operation: string }>>(list: ReadonlyArray<Row>) =>
    list.filter((row) => keepsStep(row.operation))
  const { operations, failures, cache_hits, output_misses, exemplars, stages, timeline, websocket, measured } = summary
  const windows = windowsOf(summary, keepsStage)
  return {
    ...summary,
    ...(operations && { operations: rows(operations) }),
    ...(failures && { failures: rows(failures) }),
    ...(cache_hits && { cache_hits: rows(cache_hits) }),
    ...(output_misses && { output_misses: rows(output_misses) }),
    ...(exemplars && { exemplars: rows(exemplars) }),
    ...(measured?.operations && { measured: { ...measured, operations: rows(measured.operations) } }),
    ...(websocket?.moves && {
      websocket: {
        ...websocket,
        moves: Object.fromEntries(Object.entries(websocket.moves).filter(([, move]) => keepsStep(move.step))),
      },
    }),
    ...(stages && {
      stages: stages
        .filter((stage) => keepsStage(stage.id))
        .map((stage) => (stage.steps === undefined ? stage : { ...stage, steps: rows(stage.steps) })),
    }),
    ...(stages &&
      timeline && {
        timeline: timeline.filter((point) => windows.some(({ from, to }) => point.t_s >= from && point.t_s < to)),
      }),
  }
}
