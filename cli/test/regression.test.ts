import { expect, test } from "bun:test"
import { Result } from "effect"
import { histogramOf } from "../../shared/analysis/histogram.js"
import { snapshotOfBase } from "../../shared/analysis/snapshot.js"
import type { Summary } from "../../shared/analysis/summary.js"
import { DEFAULT_GATE, evaluateGate } from "../gate.js"
import { junitXml } from "../junit.js"
import { parseRunProfiles } from "../profiles.js"

// 3.23: gate.regression. 98 % of the answers at 100 ms, the rest at the p99.
const ANSWERS = 10_000
const summaryOf = (p99: number, extra: Partial<Summary> = {}): Summary => {
  const hist = histogramOf(
    [
      [100_000, ANSWERS * 0.98],
      [p99 * 1000, ANSWERS * 0.02],
    ],
    7,
  )
  return {
    schema: "capacitylab.summary/2",
    precision: "exact",
    requests: ANSWERS,
    failed_rate: 0,
    rps_actual: 100,
    duration_s: 100,
    business_operations: ANSWERS,
    latency_ms: { avg: 107, min: 90, med: 100, p90: 100, p95: 100, p99, max: p99 },
    latency_hist: hist,
    statuses: { "200": ANSWERS },
    unsent_dispatch: 0,
    unsent_slot: 0,
    operations: [
      {
        operation: "checkout",
        method: "GET",
        path: "/",
        requests: ANSWERS,
        latency_ms: { med: 100, p95: 100, p99 },
        latency_hist: hist,
      },
    ],
    ...extra,
  }
}
const facts = {
  run_id: "run_base",
  created_at: "2026-01-01T00:00:00Z",
  explicit: true,
  pinned: false,
  same_scenario: true,
  same_schedule: true,
  reasons: [],
}
const base = snapshotOfBase(facts, summaryOf(400), undefined)
const noise = (items: Record<string, number>): Partial<Summary> => ({
  noise: { runs: 3, p95: 0, operations: {}, workflows: {}, items },
})
const profile = (gate: unknown) =>
  Result.map(
    parseRunProfiles({ a: { gate } }, { operations: ["checkout"], workflows: ["buy"], streamOperations: [] }, "/runs"),
    (profiles) => profiles["a"]!.gate!,
  )
const gate = (...regression: unknown[]) => Result.getOrThrow(profile({ regression }))
const p99 = { metric: "latency", stat: "p99", max: "15%", operations: ["checkout"] }

test("17.5 % against 15 % and the spread: 2 % fails, 5 % passes", () => {
  const run = (spread: number) =>
    evaluateGate(summaryOf(470, { previous: base, ...noise({ "latency.p99:checkout": spread }) }), gate(p99))
  const failed = run(0.02)
  expect(failed.ending.reason).toBe("gate_failed")
  expect(failed.rules.at(-1)).toMatchObject({
    rule: "regression",
    metric: "latency",
    stat: "p99",
    scope: "checkout",
    value: 470,
    baseline: 400,
    noise: 0.02,
    limit: 468,
    outcome: "fail",
  })
  expect(failed.failures).toEqual([
    "regression: latency p99 (checkout): 400 ms -> 470 ms (+17.5%), allowed up to 468 ms",
  ])
  expect(run(0.05)).toMatchObject({ passed: true })
  expect(run(0.05).rules.at(-1)).toMatchObject({ outcome: "pass", limit: 480 })
  const verdict = {
    schema: "capacitylab.verdict/1",
    outcome: "fail",
    exit_code: 3,
    reason: "gate_failed",
    conditions: [],
    gate: failed.rules,
  } as const
  expect(junitXml(verdict)).toContain('name="regression latency p99 (checkout)"')
})

test("a rate that fell, points of errors, an absolute allowance", () => {
  const slower = summaryOf(400, { previous: base, rps_actual: 93, business_operations: 9300 })
  expect(evaluateGate(slower, gate({ metric: "iterations", stat: "rate", max: "5%" })).rules.at(-1)).toMatchObject({
    outcome: "fail",
    value: 93,
    baseline: 100,
    limit: 95,
  })
  expect(evaluateGate(slower, gate({ metric: "requests", stat: "rate", max: "10/s" })).passed).toBe(true)
  const failing = summaryOf(400, { previous: base, failed_rate: 0.009 })
  expect(evaluateGate(failing, gate({ metric: "errors", stat: "share", max: "0.5%" })).passed).toBe(false)
  expect(evaluateGate(failing, gate({ metric: "errors", stat: "share", max: "1%" })).passed).toBe(true)
  const tail = summaryOf(470, { previous: base })
  expect(evaluateGate(tail, gate({ metric: "latency", stat: "p99", max: "50ms" })).passed).toBe(false)
  expect(evaluateGate(tail, gate({ metric: "latency", stat: "p99", max: "100ms" })).passed).toBe(true)
})

test("another region, no baseline, few answers: a note, no row, code 0", () => {
  const cases: Array<[Summary, string]> = [
    [summaryOf(900, { previous: { ...base, other_region: "iad" } }), "not compared with the baseline"],
    [summaryOf(900), "no baseline yet: latency p99"],
    [
      summaryOf(900, { previous: { ...base, operations_requests: { checkout: 300 } } }),
      "too few answers (300, needs 381)",
    ],
    [summaryOf(900, { previous: { ...base, operations_p99: {} } }), "the baseline does not have it"],
  ]
  for (const [summary, note] of cases) {
    const result = evaluateGate(summary, gate(p99))
    expect(result.passed).toBe(true)
    expect(result.rules.some((row) => row.rule === "regression")).toBe(false)
    expect(result.notes.join("\n")).toContain(note)
  }
})

test("a rule that cannot apply is refused; an old profile is what it was", () => {
  for (const bad of [
    { ...p99, metric: "latncy" },
    { ...p99, stat: "p42" },
    { ...p99, operations: ["none"] },
    { ...p99, workflows: ["buy"] },
    { ...p99, max: "15" },
    { metric: "iteration", stat: "p95", max: "10%" },
    { metric: "first_event", stat: "p95", max: "200ms" },
    { metric: "first_event", stat: "p95", max: "200ms", operations: ["checkout"] },
  ])
    expect(Result.isFailure(profile({ regression: [bad] }))).toBe(true)
  expect(Result.isFailure(profile({ regression: Array.from({ length: 17 }, () => p99) }))).toBe(true)
  expect(Result.getOrThrow(profile(true))).toEqual(DEFAULT_GATE)
  expect(evaluateGate(summaryOf(470, { previous: base })).passed).toBe(true)
})
