import { Result } from "effect"
import { describe, expect, test } from "bun:test"
import { AUTO_SLICE, withSlices } from "../stop-slices.js"
import { parseStopBlock } from "../stop.js"
import type { LoadPlan } from "../../shared/load-plan.js"
import { judgeTimeShare, mergeTimeShare } from "../../shared/analysis/time-share.js"

const scope = { workflows: ["buy"], operations: ["home"], groups: [], labels: [], metrics: [] }
const parsed = (entry: object) => parseStopBlock({ when: [entry] }, scope as never, "/stop")
const steady = { name: "steady", p95: "800ms", during: "99%" }

/** Одна полка: `rps` стартов в секунду, один запрос на старт. */
const workflows = (rps: number, seconds: number, more: object = {}) =>
  [
    {
      id: "buy",
      role: "load",
      arrivals: { kind: "open" },
      program: { steps: [{ operationId: "home" }] },
      phases: [
        { id: "up", durationSeconds: 60, startRateMilli: 0, rateMilli: rps * 1000 },
        { id: "hold", durationSeconds: seconds, startRateMilli: rps * 1000, rateMilli: rps * 1000, ...more },
      ],
    },
  ] as unknown as LoadPlan["workflows"]
const sliced = (entry: object, plan: LoadPlan["workflows"]) => withSlices(Result.getOrThrow(parsed(entry)), plan)
const refusal = (entry: object, plan: LoadPlan["workflows"]) => {
  const got = sliced(entry, plan)
  return Result.isFailure(got) ? got.failure : undefined
}
const sliceOf = (entry: object, plan: LoadPlan["workflows"]) =>
  Result.getOrThrow(sliced(entry, plan)).conditions[0]!.timeShare?.sliceSeconds

describe("during and slice of a stop condition", () => {
  test("the document's words become a share and a slice", () => {
    expect(Result.getOrThrow(parsed({ ...steady, slice: "1m" })).conditions[0]).toMatchObject({
      label: "steady",
      timeShare: { share: 0.99, sliceSeconds: 60 },
    })
    expect(Result.getOrThrow(parsed(steady)).conditions[0]!.timeShare?.sliceSeconds).toBe(AUTO_SLICE)
  })

  test.each([
    [{ ...steady, during: "30%" }, "/stop/when/0/during"],
    [{ ...steady, during: "100%" }, "/stop/when/0/during"],
    [{ ...steady, slice: "2h" }, "/stop/when/0/slice"],
    [{ name: "s", p95: "800ms", slice: "1m" }, "/stop/when/0/slice"],
    [{ ...steady, errors_count: 0 }, "/stop/when/0/during"],
    [{ ...steady, each: "operation" }, "/stop/when/0/during"],
  ])("refuses %j", (entry, pointer) => {
    const got = parsed(entry)
    expect(Result.isFailure(got) && got.failure.map((issue) => issue.pointer)).toContain(pointer)
  })

  test("the shortest slice with enough answers is taken, and never more than the run may have", () => {
    expect(sliceOf(steady, workflows(100, 600))).toBe(1)
    expect(sliceOf(steady, workflows(20, 600))).toBe(5)
    expect(sliceOf(steady, workflows(2, 600))).toBe(60)
    // 3 часа по секунде — 10 800 отрезков.
    expect(sliceOf(steady, workflows(1000, 10_800))).toBe(5)
  })

  test("a slice too short, too long or without a stage of one rate is refused with what to write", () => {
    expect(refusal({ ...steady, slice: "1s" }, workflows(2, 600))).toContain("write slice: 37s or longer")
    expect(refusal({ ...steady, slice: "10m" }, workflows(100, 60))).toContain("does not fit into stage hold of 60 s")
    expect(refusal(steady, workflows(100, 60, { measure: false }))).toContain("this run has none")
    expect(refusal({ ...steady, slice: "1s" }, workflows(1000, 10_800))).toContain("at most 3600")
  })
})

describe("the verdict of a time share", () => {
  const condition = Result.getOrThrow(parsed({ ...steady, slice: "1m" })).conditions[0]!
  const row = { condition: "steady", slice_s: 60, slices: 182, good: 176, few: 0, excluded: 2 }
  const judged = (more: object) =>
    judgeTimeShare({ time_share: [{ ...row, ...more }] }, condition, condition.timeShare!)

  test("176 of 180 is a failure of 99%, and the worst slice is named", () => {
    expect(judged({ worst: { t_s: 9660, value: 2340 } })).toMatchObject({
      outcome: "fail",
      good: 176,
      n: 180,
      why: "176 of 180 slices of 60 s in target (97.8%, asked 99%); worst at 02:41:00, p95 2340 ms; 2 slices excluded (generator overloaded)",
    })
    expect(judged({ good: 179 }).outcome).toBe("pass")
  })

  test("more than half without a measurement is not measured", () => {
    expect(judged({ good: 80, few: 100 }).outcome).toBe("unmeasured")
  })

  test("parts add up slice by slice", () => {
    const part = (cells: number[][], excluded: number[] = []) => ({
      ...row,
      slices: 3,
      part: { targets: [0.95], cells, excluded },
    })
    // Отрезок 0 плох вместе, 1 — в норме вместе, 2 негоден у одной части.
    const rows = [
      part([
        [0, 40, 50, 900],
        [1, 50, 50, 10],
        [2, 50, 50, 10],
      ]),
      part(
        [
          [0, 50, 50, 20],
          [1, 49, 50, 700],
        ],
        [2],
      ),
    ]
    expect(mergeTimeShare(rows)).toEqual({
      condition: "steady",
      slice_s: 60,
      slices: 3,
      good: 1,
      few: 0,
      excluded: 1,
      worst: { t_s: 0, value: 900 },
    })
  })
})
