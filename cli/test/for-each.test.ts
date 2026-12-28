import { expect, test } from "bun:test"
import { Result } from "effect"
import { evaluateGate, FAIL_ON_SLO_GATE, renderMarkdown } from "../gate.js"
import { parseStopBlock, stopWarnings } from "../stop.js"
import { histogramOf } from "../../shared/analysis/histogram.js"
import type { Summary } from "../../shared/analysis/summary.js"
import {
  eachText,
  stageVerdict,
  type SharedStageSummary,
  type SharedStopCondition,
} from "../../shared/analysis/verdict.js"
import { runVerdict } from "../../shared/analysis/verdict-file.js"

// 3.2 and 3.21. The stage numbers are those of src/verdict/verdict_tests.blood in the engine.
const step = (operation: string, n: number, ms: number) => ({
  operation,
  requests: n,
  failed: 0,
  latency_ms: { med: ms, p95: ms },
  latency_hist: histogramOf([[ms * 1000, n]], 7),
})
const stage = (steps: ReturnType<typeof step>[]) =>
  ({
    id: "hold",
    duration_s: 60,
    start_rps: 10,
    target_rps: 10,
    requests: steps.reduce((total, one) => total + one.requests, 0),
    failed_rate: 0,
    business_operations: 600,
    latency_ms: { med: 300, p95: 300, p99: 300 },
    steps,
  }) as unknown as SharedStageSummary
const any: SharedStopCondition = {
  label: "any",
  bounds: [{ metric: "latency", percentile: 95, maxMs: 800 }],
  operations: ["a", "rare"],
  each: "operation",
}

test("each operation is judged alone and a rare one fails nothing", () => {
  const passed = stageVerdict(stage([step("a", 400, 300), step("rare", 31, 912)]), { conditions: [any] })
  expect(passed.outcome).toBe("pass")
  expect(passed.conditions[1]).toMatchObject({ outcome: "too_few", level: "warn" })
  const broken = stageVerdict(stage([step("a", 400, 912), step("rare", 31, 912)]), { conditions: [any] })
  expect(broken.outcome).toBe("fail")
  expect(eachText(broken.judged)).toMatch(
    /^1 of 2 operations: a p95 9\d\d ms \(n 400\); too few answers: rare p95 9\d\d ms \(n 31\)$/,
  )
  expect(stageVerdict(stage([step("rare", 31, 912)]), { conditions: [any] }).outcome).toBe("too_few")
})

const summaryOf = (steps: ReturnType<typeof step>[], extra: object = {}) =>
  ({
    schema: "capacitylab.summary/2",
    precision: "exact",
    requests: 431,
    statuses: { "2xx": 431 },
    failed_rate: 0,
    rps_actual: 10,
    duration_s: 60,
    latency_ms: { avg: 50, min: 1, med: 40, p90: 100, p95: 300, p99: 912, max: 912 },
    unsent_dispatch: 0,
    unsent_slot: 0,
    stages: [stage(steps)],
    ...extra,
  }) as unknown as Summary

test("a broken warning changes neither the verdict nor the code, and is shown", () => {
  const soft: SharedStopCondition = { ...any, label: "trend", severity: "warn" }
  const summary = summaryOf([step("a", 400, 912)])
  const file = runVerdict({ id: "run_1", status: "done", summary }, [soft])
  expect(file).toMatchObject({ outcome: "pass", exit_code: 0 })
  expect(file.conditions[0]).toMatchObject({ outcome: "fail", level: "warn" })
  // Only warnings: the default error limit stays.
  expect(file.conditions.at(-1)).toMatchObject({ source: "default" })
  expect(evaluateGate(summary, FAIL_ON_SLO_GATE, [soft]).passed).toBe(true)
  const failing = { ...summary, failed_rate: 0.2 }
  expect(evaluateGate(failing, FAIL_ON_SLO_GATE, [{ ...soft, errorRatio: 0.5 }]).passed).toBe(false)
  const target = { origin: "https://a.example", stop_conditions: { windowSeconds: 20, conditions: [soft] } }
  const run = { id: "run_1", status: "done", price: 0, summary, error: null, status_url: "", report_url: null, target }
  expect(renderMarkdown(run as never)).toContain("- Warning: trend (a): p95 9")
})

test("the gate names the operations of a broken condition", () => {
  const conditions = [{ ...any, operations: ["a", "b", "rare"] }]
  const result = evaluateGate(summaryOf([step("a", 400, 912), step("b", 400, 300)]), FAIL_ON_SLO_GATE, conditions)
  expect(result.failures).toHaveLength(1)
  expect(result.failures[0]).toMatch(/^SLO not met at hold: any: 1 of 2 operations: a p95 9\d\d ms \(n 400\)$/)
})

const scope = { workflows: ["buy"], operations: ["a", "b", "export"], streamOperations: ["b"] }
const parse = (raw: unknown) => parseStopBlock(raw, scope, "/stop")
const issues = (raw: unknown) => {
  const parsed = parse(raw)
  return Result.isFailure(parsed) ? parsed.failure.map((issue) => `${issue.pointer}: ${issue.message}`).join("\n") : ""
}

test("each expands into the list it is checked on", () => {
  const parsed = Result.getOrThrow(
    parse({
      delay: "30s",
      minSamples: 100,
      when: [
        { name: "any", p95: "800ms", each: "operation", exclude: { operations: ["export"] } },
        { p95: "2s", each: "operation", operations: ["a", "b"], severity: "warn" },
        { first_event: { p95: "2s" }, each: "operation", severity: "fail" },
        { errors: "5%", each: "workflow" },
      ],
    }),
  )
  expect(parsed).toMatchObject({
    delaySeconds: 30,
    minSamples: 100,
    conditions: [
      { label: "any", each: "operation", operations: ["a", "b"] },
      { label: "each operation", severity: "warn", operations: ["a", "b"] },
      { operations: ["b"] },
      { each: "workflow", workflows: ["buy"] },
    ],
  })
  // `severity: fail` is the default: the plan stays what any engine takes.
  expect(parsed.conditions[2]!.severity).toBeUndefined()
  expect(stopWarnings(parsed, 20)).toHaveLength(1)
  expect(stopWarnings(parsed, 60)).toEqual([])
})

test("a wrong each, an empty list, delay and minSamples are refused", () => {
  expect(issues({ when: [{ p95: "1s", each: "step" }] })).toContain("write each: operation")
  expect(
    issues({ when: [{ p95: "1s", each: "operation", operations: ["a"], exclude: { operations: ["a"] } }] }),
  ).toContain("excludes every request")
  expect(issues({ delay: "2h", when: [{ p95: "1s" }] })).toContain("/stop/delay")
  expect(issues({ minSamples: 0, when: [{ p95: "1s" }] })).toContain("/stop/minSamples")
})
