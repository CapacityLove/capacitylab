import { expect, test } from "bun:test"
import { histogramOf } from "../../shared/analysis/histogram.js"
import { nextStepDiagnosis } from "../../shared/analysis/next-step.js"
import { capacityVerdict, renderDiagnostics, renderStages } from "../../shared/analysis/report.js"
import { lastHeldStage } from "../../shared/analysis/staircase.js"
import { snapshotOfBase } from "../../shared/analysis/snapshot.js"
import { insightLineEn } from "../../shared/analysis/views/insight-text.js"
import { heldEveryStage } from "../next-step.js"
import { insightsOf, selectInsights, triggeredInsightsOf } from "../../shared/analysis/views/insights.js"
import { verdictOf } from "../../shared/analysis/views/verdict.js"
import { evaluateGate } from "../gate.js"
import type { CloudRunSummary } from "../cloud-runner.js"
import { describeRunFindings } from "../next-step.js"

// Один прогон — один ответ: вердикт кабинета, отчёт, выводы, терминал и следующий шаг считают одинаково (#751, #752).
const base: CloudRunSummary = {
  requests: 6000,
  failed_rate: 0,
  schema: "capacitylab.summary/2",
  precision: "exact",
  unsent_dispatch: 0,
  unsent_slot: 0,
  rps_actual: 20,
  duration_s: 60,
  latency_ms: { avg: 1, min: 1, med: 100, p90: 100, p95: 100, p99: 100, max: 100 },
  statuses: { "2xx": 6000 },
}
type Stage = NonNullable<CloudRunSummary["stages"]>[number]
const stage = (id: string, from: number, to: number, over: { failed?: number; p95?: number } = {}): Stage => {
  const requests = ((from + to) / 2) * 60
  const p95 = over.p95 ?? 100
  return {
    id,
    duration_s: 60,
    start_rps: from,
    target_rps: to,
    requests,
    business_operations: requests,
    failed_rate: over.failed ?? 0,
    latency_ms: { med: p95, p95, p99: p95 },
    latency_hist: histogramOf([[p95 * 1000, requests]], 7),
  }
}
const run = (stages: Stage[], over: Partial<CloudRunSummary> = {}): CloudRunSummary => ({
  ...base,
  duration_s: stages.length * 60,
  stages,
  ...over,
})
const P95_800 = [
  { label: "p95 < 800 ms", bounds: [{ metric: "latency" as const, percentile: 95 as const, maxMs: 800 }] },
]
const steady = Array.from({ length: 60 }, (_, i) => ({
  t_s: i * 10,
  seconds: 10,
  sent: 100,
  failed: 0,
  rps: 10,
  med_ms: 100,
  p99_ms: 100,
  in_flight: 50,
  latency_hist: histogramOf([[100_000, 100]], 4),
}))

test("a one-off dip on the second stage: the verdict and the finding hold the same stage", () => {
  const dip = run(
    [
      stage("a", 10, 10),
      stage("b", 20, 20, { failed: 0.02 }),
      stage("c", 30, 30),
      stage("d", 40, 40, { failed: 0.2, p95: 900 }),
    ],
    { slo_stop: { stage_id: "d", breached: ["errors 20%"] } },
  )
  expect(verdictOf(dip, undefined)).toMatchObject({ kind: "slo", stopped: true, held: 30, stoppedAt: 40 })
  expect(insightsOf(dip)).toContainEqual({ rule: "slo_stop", severity: "warn", stage: "d", held: "c" })
})

test("a stop at 20 it/s after a ramp to it: the finding does not name the ramp as held", () => {
  const stopped = run([stage("hold10", 10, 10), stage("ramp", 10, 20), stage("hold20", 20, 20, { p95: 900 })], {
    slo_stop: { stage_id: "hold20", breached: ["p95 900 ms"] },
  })
  expect(verdictOf(stopped, P95_800)).toMatchObject({ kind: "slo", stopped: true, held: 10, stoppedAt: 20 })
  expect(insightsOf(stopped, undefined, { conditions: P95_800 })).toContainEqual({
    rule: "slo_stop",
    severity: "warn",
    stage: "hold20",
    held: "hold10",
  })
})

test("a stage that failed the SLO without a stop is the limit everywhere", () => {
  const failed = run([stage("s1", 20, 20), stage("s2", 40, 40, { p95: 900 }), stage("s3", 60, 60, { p95: 1000 })])
  expect(verdictOf(failed, P95_800)).toMatchObject({ kind: "slo", stopped: false, held: 20, stoppedAt: 40 })
  const report = renderStages(failed, { windowSeconds: 20, conditions: P95_800 })
  expect(report).not.toContain("No limit was reached")
  expect(report).toContain("The target met the SLO up to 20 it/s (stage s1")
  expect(report).toContain("first that failed: s2")
  expect(insightsOf(failed, undefined, { conditions: P95_800 }).map((i) => i.rule)).not.toContain("holds")
  expect(lastHeldStage(failed, P95_800)?.id).toBe("s1")
  // Without an SLO the same numbers hold: the reader judges latency from the table.
  expect(verdictOf(failed, undefined)).toMatchObject({ kind: "holds", held: 60 })
  expect(capacityVerdict(failed, undefined)).toContain("No limit was reached")
})

test("low connection reuse knows how many addresses the run calls: the same answer in the terminal and next_step", () => {
  // 150 connections for 50 slots: a leak with one address, normal with four.
  const pooled = { ...base, requests: 400, new_conns: 150, duration_s: 600, timeline: steady } as CloudRunSummary
  const line = (targetOriginsCount: number) =>
    describeRunFindings(pooled, { targetOriginsCount }).filter((text) => text.startsWith("Connection reuse"))
  expect(line(1)).toHaveLength(1)
  expect(line(4)).toEqual([])
  expect(nextStepDiagnosis(pooled, { targetOriginsCount: 1 })?.message).toContain("connection reuse is 75%")
  expect(nextStepDiagnosis(pooled, { targetOriginsCount: 4 })).toBeUndefined()
})

test("one drift line, though both the timeline and the soak quarters show it", () => {
  const at = (ms: number) => ({ requests: 1500, failed_rate: 0, latency_ms: { med: ms, p95: ms, p99: ms } })
  const drifting = {
    ...base,
    duration_s: 600,
    timeline: Array.from({ length: 119 }, (_, i) => {
      const ms = 100 + i + [-15, -7, 0, 7, 15][i % 5]!
      return { ...steady[0]!, t_s: 5 + i * 5, seconds: 5, latency_hist: histogramOf([[ms * 1000, 100]], 4) }
    }),
    soak_quarters: [100, 130, 170, 220].map((ms, i) => ({ quarter: `q${i + 1}`, ...at(ms) })),
  } as unknown as CloudRunSummary
  const lines = describeRunFindings(drifting, {}).filter((text) => /drift/iu.test(text))
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain("ms/min")
  // Without a timeline the quarters still tell.
  const { timeline: _timeline, ...quartersOnly } = drifting
  expect(describeRunFindings(quartersOnly, {}).filter((text) => /drift/iu.test(text))).toHaveLength(1)
})

test("the report's quota counts only what it shows: findings the verdict names do not push others out", () => {
  const busy = run(
    [
      stage("s1", 10, 10),
      stage("s2", 20, 20, { p95: 400 }),
      { ...stage("s3", 40, 40), business_operations: 10, requests: 10 },
    ],
    {
      slo_stop: { stage_id: "s3", breached: ["p95"] },
      cache_hits: [{ operation: "list", method: "GET", path: "/list", requests: 100, hits: 90, sources: { x: 90 } }],
      operations: ["a", "b"].map((operation) => ({
        operation,
        method: "GET",
        path: `/${operation}`,
        requests: 1000,
        latency_ms: { med: 10, p95: 20, p99: 30 },
      })),
      failures: ["a", "b"].map((operation) => ({
        operation,
        method: "GET",
        path: `/${operation}`,
        requests: 1000,
        failed: 100,
        reasons: { "503": 100 },
      })),
    } as Partial<CloudRunSummary>,
  )
  const shownByVerdict = new Set(["not_delivered", "slo_stop"])
  const expected = selectInsights(triggeredInsightsOf(busy).filter((i) => !shownByVerdict.has(i.rule)))
  const html = renderDiagnostics(busy as never)
  expect(expected.map((i) => i.rule)).toContain("knee")
  expect(html.match(/<li>/gu)).toHaveLength(expected.length)
  expect(html).toContain("Knee at s2")
  // The terminal and the report say it in the same words.
  const knee = expected.find((i) => i.rule === "knee")!
  expect(describeRunFindings(busy, {})).toContain(insightLineEn(knee))
})

test("a cold ramp slower than the SLO is a dip when the hold after it met the SLO; a hold is not", () => {
  const cold = run([
    stage("ramp50", 0, 50, { p95: 900 }),
    stage("hold50", 50, 50),
    stage("ramp100", 50, 100, { p95: 900 }),
    stage("hold100", 100, 100),
    stage("hold200", 200, 200, { failed: 0.3 }),
  ])
  expect(verdictOf(cold, P95_800)).toMatchObject({ kind: "limit", held: 100, failed: 200 })
  expect(capacityVerdict(cold, P95_800)).toContain("a one-off spike at ramp50, ramp100 (the next stage held)")
  const dip = run([stage("a", 10, 10), stage("b", 20, 20, { p95: 900 }), stage("c", 30, 30)])
  expect(verdictOf(dip, P95_800)).toMatchObject({ kind: "slo", held: 10, stoppedAt: 20 })
})

test("the SLO of the run judges its baseline too: the same numbers are the same limit", () => {
  const same = run([stage("s1", 20, 20), stage("s2", 40, 40, { p95: 900 }), stage("s3", 60, 60, { p95: 1000 })])
  const facts = {
    run_id: "base",
    created_at: "",
    explicit: true,
    same_scenario: true,
    same_schedule: true,
    reasons: [],
  }
  const previous = snapshotOfBase(facts, same, P95_800)
  expect(previous).toMatchObject({ held_rps: 20, limit_fail_rps: 40 })
  const gate = evaluateGate({ ...same, previous }, undefined, P95_800)
  expect(gate.failures.filter((failure) => failure.includes("limit"))).toEqual([])
})

test("within the SLO is said only of a measured SLO, and an unmeasured one is not named as the reason", () => {
  const firstEvent = [
    {
      label: "first_event p95 < 800 ms",
      bounds: [{ metric: "first_event" as const, percentile: 95 as const, maxMs: 800 }],
    },
  ]
  const healthy = run([stage("s1", 20, 20), stage("s2", 40, 40)])
  expect(capacityVerdict(healthy, P95_800)).toContain("within the SLO")
  expect(capacityVerdict(healthy, firstEvent)).not.toContain("within the SLO")
  const failing = run([stage("s1", 20, 20), stage("s2", 40, 40, { failed: 0.05 })])
  expect(capacityVerdict(failing, firstEvent)).toContain("5.0% errors.")
})

test("a search that found its limit is not told to raise the load", () => {
  const search = {
    from: 10,
    to: 40,
    precision: 0.1,
    end: "precision",
    last_pass: 10,
    first_fail: 20,
    decisions: [
      { stage: "s1", start_s: 0, rps: 10, outcome: "pass" },
      { stage: "s2", start_s: 60, rps: 20, outcome: "fail" },
    ],
  } as unknown as NonNullable<CloudRunSummary["search"]>
  const stages = [stage("s1", 10, 10), stage("s2", 20, 20)]
  expect(insightsOf(run(stages, { search }))).toEqual([])
  const { first_fail: _fail, ...open } = search
  expect(insightsOf(run(stages, { search: open })).map((i) => i.rule)).toEqual(["holds"])
})

test("after live thrashing the soak is taken from the stage below the collapse", () => {
  const collapsed = {
    ...stage("s2", 100, 100),
    adaptive_hold: { unstable_reason: "live_thrashing" },
  } as unknown as Stage
  expect(nextStepDiagnosis(run([stage("s1", 50, 50), collapsed]), {})?.message).toContain("held (40 it/s)")
})

test("a run that cannot be judged is not said to hold (#780)", () => {
  // 0.2 it/s for a minute: a dozen answers cannot prove or refute the SLO.
  const few = run([stage("s1", 0.2, 0.2), stage("s2", 0.4, 0.4)])
  expect(insightsOf(few, undefined, { conditions: P95_800 }).map((i) => i.rule)).not.toContain("holds")
  expect(capacityVerdict(few, P95_800)).toContain("too little data")
  expect(verdictOf(few, P95_800)).toMatchObject({ kind: "holds", unjudged: true })
  expect(heldEveryStage(few, P95_800)).toBe(false)
  // Few answers on the way up do not matter when the top stage is measured.
  const climbed = run([stage("s1", 0.2, 0.2), stage("s2", 40, 40)])
  expect(insightsOf(climbed, undefined, { conditions: P95_800 }).map((i) => i.rule)).toContain("holds")
  expect(capacityVerdict(climbed, P95_800)).toContain("Every stage held")
  const setupFailed = { ...run([]), requests: 0, setup: { ok: false } } as CloudRunSummary
  expect(insightsOf(setupFailed)).toEqual([])
})
