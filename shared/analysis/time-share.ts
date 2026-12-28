import type { SloMetric, StopCondition } from "../load-plan"
import type { ShareOutcome } from "./share-test"
import { minSample } from "./share-test"
import type { StageSummary, TimeShareRow } from "./summary"

// Условие с `during`: ступень режется на отрезки, каждый судится сам, условие — по счёту хороших. Те же правила в движке
// Blood — `src/summary/time_share.blood`: меняя одно, меняйте другое.

const count = (value: number, one: string) => `${value} ${one}${value === 1 ? "" : "s"}`
const clock = (seconds: number): string => {
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
  return (parts[0] === 0 ? parts.slice(1) : parts).map((part) => String(part).padStart(2, "0")).join(":")
}

export type JudgedTimeShare = Readonly<{
  outcome: ShareOutcome
  good: number
  n: number
  target: number
  metric: SloMetric | "errors"
  percentile?: number
  limit: number
  why: string
}>

/** Доля хороших среди измеренных отрезков; измерено меньше половины — судить не о чем. */
export function judgeTimeShare(
  stage: Pick<StageSummary, "time_share">,
  condition: StopCondition,
  { share, sliceSeconds }: NonNullable<StopCondition["timeShare"]>,
): JudgedTimeShare {
  const [bound] = condition.bounds
  const common = {
    target: share,
    ...(bound === undefined
      ? { metric: "errors" as const, limit: condition.errorRatio ?? 0 }
      : { metric: bound.metric, percentile: bound.percentile, limit: bound.maxMs }),
  }
  const row = stage.time_share?.find((each) => each.condition === condition.label)
  if (row === undefined)
    return { ...common, outcome: "unmeasured", good: 0, n: 0, why: "the run has no slices of time for it" }
  const n = row.slices - row.few - row.excluded
  const left = [
    row.few === 0 ? "" : `; ${count(row.few, "slice")} with too few answers`,
    row.excluded === 0 ? "" : `; ${count(row.excluded, "slice")} excluded (generator overloaded)`,
  ].join("")
  if (row.slices === 0 || 2 * n < row.slices)
    return {
      ...common,
      outcome: "unmeasured",
      good: row.good,
      n,
      why: `only ${n} of ${count(row.slices, "slice")} of ${sliceSeconds} s could be judged${left}`,
    }
  const passes = row.good >= share * n - 1e-9
  const worst =
    row.worst === undefined
      ? ""
      : `; worst at ${clock(row.worst.t_s)}, ${bound === undefined ? `errors ${row.worst.value}%` : `${bound.metric === "latency" ? "" : `${bound.metric} `}p${bound.percentile} ${row.worst.value} ms`}`
  return {
    ...common,
    outcome: passes ? "pass" : "fail",
    good: row.good,
    n,
    why: `${row.good} of ${count(n, "slice")} of ${sliceSeconds} s in target (${+((100 * row.good) / n).toFixed(1)}%, asked ${+(share * 100).toFixed(2)}%)${worst}${left}`,
  }
}

const enough = (cell: readonly number[], targets: readonly number[]) =>
  targets.every((target, i) => cell[2 + 2 * i]! >= minSample(target))
const holds = (cell: readonly number[], targets: readonly number[]) =>
  targets.every((target, i) => cell[1 + 2 * i]! >= target * cell[2 + 2 * i]! - 1e-9)

/** Строки одного условия у частей прогона: ответы одного отрезка складываются, негодный у одной негоден у всех. */
export function mergeTimeShare(rows: readonly TimeShareRow[]): TimeShareRow {
  const { condition, slice_s, part } = rows[0]!
  const targets = part?.targets ?? []
  const slices = Math.min(...rows.map((row) => row.slices))
  const excluded = new Set(rows.flatMap((row) => row.part?.excluded ?? []).filter((k) => k < slices))
  const cells = new Map<number, readonly number[]>()
  for (const cell of rows.flatMap((row) => row.part?.cells ?? [])) {
    if (cell.length !== 2 * targets.length + 2) continue
    const before = cells.get(cell[0]!)
    const worst = cell.length - 1
    cells.set(
      cell[0]!,
      before === undefined
        ? cell
        : cell.map((value, i) => (i === 0 ? value : i === worst ? Math.max(value, before[i]!) : value + before[i]!)),
    )
  }
  const judged = [...cells.values()].filter(
    (cell) => cell[0]! < slices && !excluded.has(cell[0]!) && enough(cell, targets),
  )
  const bad = judged.filter((cell) => !holds(cell, targets))
  const worst = bad.reduce<readonly number[] | undefined>(
    (most, cell) => (most === undefined || cell.at(-1)! > most.at(-1)! ? cell : most),
    undefined,
  )
  return {
    condition,
    slice_s,
    slices,
    good: judged.length - bad.length,
    few: slices - judged.length - excluded.size,
    excluded: excluded.size,
    ...(worst === undefined ? {} : { worst: { t_s: worst[0]! * slice_s, value: worst.at(-1)! } }),
  }
}
