import { expect, test } from "bun:test"
import { Result } from "effect"
import { parseSlo } from "../search.js"
import { parseStopBlock, parseStopWhen, type StopScope } from "../stop.js"
import type { Summary } from "../../shared/analysis/summary.js"
import {
  stageMinAnswers,
  stageVerdict,
  type SharedStageSummary,
  type SharedStopCondition,
} from "../../shared/analysis/verdict.js"
import { limitText, runVerdict } from "../../shared/analysis/verdict-file.js"

// 3.59. The stage numbers are those of src/summary/check_limits_tests.blood in the engine.
type Judged = NonNullable<SharedStageSummary["judged_checks"]>[number]
const stage = (rows: readonly Judged[], n = 2000) =>
  ({
    id: "hold",
    duration_s: 10,
    start_rps: n / 10,
    target_rps: n / 10,
    requests: n,
    failed_rate: 0,
    business_operations: n,
    latency_ms: { med: 3, p95: 3, p99: 3 },
    judged_checks: rows,
  }) as unknown as SharedStageSummary
const condition = (value: number, check?: string, operations?: readonly string[]): SharedStopCondition => ({
  label: "c",
  bounds: [],
  limits: [{ metric: "checks", stat: "share", op: "lt", value, ...(check === undefined ? {} : { check }) }],
  ...(operations === undefined ? {} : { operations }),
})
const outcome = (row: Judged, c: SharedStopCondition) => stageVerdict(stage([row]), { conditions: [c] }).outcome

test("the share of failed checks judges a stage and the errors do not notice", () => {
  const broken = { passed: 1960, failed: 40 }
  expect(outcome(broken, condition(0.01))).toBe("fail")
  expect(outcome(broken, { label: "e", bounds: [], errorRatio: 0.05 })).toBe("pass")
  expect(outcome({ passed: 2000, failed: 0 }, condition(0.01))).toBe("pass")
  expect(outcome({ passed: 100, failed: 0 }, condition(0.01))).toBe("too_few")
  expect(outcome({ name: "price", passed: 2000, failed: 0 }, condition(0.01, "stock"))).toBe("unmeasured")
  expect(outcome({ name: "price", passed: 0, failed: 0 }, condition(0.01, "price"))).toBe("unmeasured")
  expect(stageMinAnswers([condition(0.01)])).toEqual({ answers: 381, by: "checks<1%" })
})

test("a condition with operations judges each of them", () => {
  const rows = [
    { passed: 3000, failed: 100 },
    { operation: "a", passed: 2000, failed: 0 },
    { operation: "b", passed: 1000, failed: 100 },
  ]
  const { conditions } = stageVerdict(stage(rows, 3100), { conditions: [condition(0.01, undefined, ["a", "b"])] })
  expect(conditions.map((row) => `${row.label} ${row.outcome}`)).toEqual(["c (a) pass", "c (b) fail"])
})

test("the verdict file names the check, its share and the code of a run nobody measured", () => {
  const summary = (rows: readonly Judged[]) =>
    ({
      schema: "capacitylab.summary/2",
      precision: "exact",
      requests: 2000,
      statuses: { "2xx": 2000 },
      failed_rate: 0,
      rps_actual: 200,
      duration_s: 10,
      latency_ms: { med: 3, p95: 3, p99: 3, max: 3, avg: 3 },
      unsent_dispatch: 0,
      unsent_slot: 0,
      stages: [stage(rows)],
      timeline: [],
    }) as unknown as Summary
  const judge = (row: Judged) =>
    runVerdict({ id: "run_1", status: "done", summary: summary([row]) }, [condition(0.01, "price")])
  const failed = judge({ name: "price", passed: 1960, failed: 40 })
  expect(failed.exit_code).toBe(3)
  const row = failed.conditions.find(({ metric }) => metric === "checks")!
  expect(row).toMatchObject({ check: "price", stat: "share", op: "lt", limit: 0.01, value: 0.02, unit: "ratio" })
  expect(limitText(row)).toBe('check "price" < 1%')
  expect(row.reason).toBe('check "price" 2% > 1%')
  const never = judge({ name: "price", passed: 0, failed: 0 })
  expect([never.exit_code, never.conditions[0]!.outcome]).toEqual([10, "not_measured"])
})

const scope: StopScope = {
  workflows: ["buy", "look"],
  operations: ["order", "list"],
  checks: [
    { name: "has a price", operation: "order", workflow: "buy" },
    { operation: "list", workflow: "look" },
  ],
}
const parsed = (...when: object[]) => parseStopBlock({ when }, scope, "/stop")
const refusal = (...when: object[]) => {
  const result = parsed(...when)
  return Result.isFailure(result) ? result.failure.map(({ message }) => message).join("; ") : ""
}

test("a document writes the goal, of all checks or of one by its name", () => {
  const result = parsed({ checks: "1%" }, { name: "price", checks: { name: "has a price", failed: "0.5%" } })
  expect(Result.isSuccess(result) && result.success.conditions.map(({ limits }) => limits)).toEqual([
    [{ metric: "checks", stat: "share", op: "lt", value: 0.01 }],
    [{ metric: "checks", stat: "share", op: "lt", value: 0.005, check: "has a price" }],
  ])
  expect(refusal({ checks: { name: "has a pric", failed: "1%" } })).toContain("known: has a price")
  expect(refusal({ checks: { name: "has a price", failed: "1%" }, workflows: ["look"] })).toContain(
    "none of its checks",
  )
  expect(refusal({ checks: "0%" })).toContain("between 0% and 100%")
  const none = parseStopBlock({ when: [{ checks: "1%" }] }, { ...scope, checks: [] }, "/stop")
  expect(Result.isFailure(none) && none.failure[0]!.message).toContain("no step it covers has a check")
})

test("the flags write the same limit", () => {
  const limits = [{ metric: "checks", stat: "share", op: "lt", value: 0.01 }]
  expect(parseStopWhen("checks>1%")).toEqual(
    Result.succeed({ kind: "conditions", condition: { bounds: [], limits } } as never),
  )
  expect(parseSlo("errors<5%, checks<1%")).toEqual(Result.succeed({ bounds: [], errorRatio: 0.05, limits } as never))
  expect(Result.isFailure(parseSlo("checks<0%"))).toBe(true)
  expect(Result.isFailure(parseSlo("checks>1%"))).toBe(true)
})
