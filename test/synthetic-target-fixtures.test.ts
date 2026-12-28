import { describe, expect, it } from "vitest"
import {
  analyzeTailShape,
  detectCoordinatedOmission,
  detectLowConnectionReuse,
  detectStageCarryover,
} from "../shared/analysis/analytics"
import { histogramOf, type Histogram } from "../shared/analysis/histogram"
import { analyzeStreams } from "../shared/analysis/streams"
import { insightsOf } from "../shared/analysis/views/insights"
import type { Summary, TimelinePoint } from "../shared/analysis/summary"

// Offline fixtures for the rules that do not have a dedicated network scenario
// in openspec/changes/archive/2026-12-21-synthetic-target (design §4, task 5). The network stand
// tests live in cli/e2e/synthetic-target.test.ts; these fixtures pin the
// analyzer/report side without any network, timers or engine.

const histAt = (ms: number, count: number, scale = 4): Histogram => histogramOf([[ms * 1000, count]], scale)

const stageOf = (id: string, rate: number, duration = 10, extra: Record<string, unknown> = {}) => ({
  id,
  duration_s: duration,
  start_rps: rate,
  target_rps: rate,
  requests: rate * duration,
  business_operations: rate * duration,
  failed_rate: 0,
  latency_ms: { med: 20, p95: 50, p99: 80 },
  ...extra,
})

const baseSummary = (extra: Record<string, unknown>): Summary =>
  ({
    schema: "capacitylab.summary/2",
    precision: "exact",
    requests: 0,
    failed_rate: 0,
    rps_actual: 1,
    duration_s: 60,
    latency_ms: { avg: 1, min: 1, med: 1, p90: 1, p95: 1, p99: 1, max: 1 },
    statuses: {},
    unsent_dispatch: 0,
    unsent_slot: 0,
    ...extra,
  }) as Summary

const rulesOf = (summary: Summary, opts?: Parameters<typeof insightsOf>[2]) =>
  insightsOf(summary, undefined, opts).map((i) => i.rule)

describe("synthetic-target offline fixtures (rules outside the network matrix)", () => {
  it("faster: operation growth faster than the load and the rest of operations", () => {
    const summary = baseSummary({
      duration_s: 20,
      stages: [
        stageOf("s1", 10, 10, {
          steps: [
            { operation: "search", requests: 100, failed: 0, latency_ms: { med: 60, p95: 120 } },
            { operation: "home", requests: 100, failed: 0, latency_ms: { med: 50, p95: 100 } },
          ],
        }),
        stageOf("s2", 20, 10, {
          steps: [
            { operation: "search", requests: 200, failed: 0, latency_ms: { med: 180, p95: 360 } },
            { operation: "home", requests: 200, failed: 0, latency_ms: { med: 60, p95: 120 } },
          ],
        }),
      ],
    })
    const found = insightsOf(summary).find((i) => i.rule === "faster")
    expect(found).toMatchObject({ rule: "faster", operation: "search", from: 120, to: 360 })
  })

  it("tail_shape: tail_only and uniform_shift are both raised from two healthy stages", () => {
    const tailOnly = baseSummary({
      duration_s: 20,
      stages: [
        stageOf("s1", 10, 10, { latency_ms: { med: 20, p95: 45, p99: 70 } }),
        stageOf("s2", 20, 10, { latency_ms: { med: 21, p95: 130, p99: 320 } }),
      ],
    })
    expect(analyzeTailShape(tailOnly.stages!)?.kind).toBe("tail_only")
    const tailInsight = insightsOf(tailOnly).find((i) => i.rule === "tail_shape")
    expect(tailInsight).toMatchObject({ rule: "tail_shape", kind: "tail_only" })

    const uniform = baseSummary({
      duration_s: 20,
      stages: [
        stageOf("s1", 10, 10, { latency_ms: { med: 20, p95: 50, p99: 70 } }),
        stageOf("s2", 20, 10, { latency_ms: { med: 40, p95: 120, p99: 170 } }),
      ],
    })
    expect(analyzeTailShape(uniform.stages!)?.kind).toBe("uniform_shift")
    expect(insightsOf(uniform).some((i) => i.rule === "tail_shape" && i.kind === "uniform_shift")).toBe(true)
  })

  it("coordinated_omission: intended vs actual histogram on a delivered stage", () => {
    const delivered = stageOf("s1", 10, 60, {
      steps: [
        {
          operation: "GET /x",
          requests: 500,
          failed: 0,
          latency_ms: { med: 50, p95: 90 },
          latency_hist: histAt(90, 500),
          intended_hist: histAt(310, 500),
        },
      ],
    })
    const summary = baseSummary({ duration_s: 60, stages: [delivered] })
    expect(detectCoordinatedOmission(summary)?.operation).toBe("GET /x")
    expect(rulesOf(summary)).toContain("coordinated_omission")
    expect(insightsOf(summary).find((i) => i.rule === "coordinated_omission")).toMatchObject({
      rule: "coordinated_omission",
      operation: "GET /x",
    })
  })

  it("low_connection_reuse: fires above the single-origin threshold and disappears for multi-origin runs", () => {
    const point = (t_s: number, ms: number, extra: Partial<TimelinePoint> = {}): TimelinePoint => ({
      t_s,
      seconds: 5,
      sent: 100,
      failed: 0,
      rps: 20,
      med_ms: ms,
      p99_ms: ms,
      in_flight: 5,
      latency_hist: histAt(ms, 100),
      ...extra,
    })
    const summary = baseSummary({
      requests: 100,
      new_conns: 60,
      timeline: [{ ...point(0, 10), in_flight: 10 }],
    })
    expect(detectLowConnectionReuse(summary)?.reuse_rate).toBeLessThan(0.6)
    expect(rulesOf(summary)).toContain("low_connection_reuse")
    expect(rulesOf(summary, { targetOriginsCount: 3 })).not.toContain("low_connection_reuse")
  })

  it("attribution and regional_tail_spread: multi-region summary fields reach insightsOf", () => {
    const attr = baseSummary({
      duration_s: 10,
      stages: [stageOf("s1", 10, 10)],
      attribution: { scope: "region", region: "iad", delta_p95_ms: 45 },
    })
    expect(rulesOf(attr)).toContain("attribution")
    expect(insightsOf(attr).find((i) => i.rule === "attribution")).toMatchObject({
      rule: "attribution",
      scope: "region",
      region: "iad",
      delta_p95_ms: 45,
    })

    const regional = baseSummary({
      duration_s: 10,
      stages: [stageOf("s1", 10, 10)],
      regions: [
        { region: "fra", weight: 1, share: 0.33, requests: 1000, latency_ms: { med: 15, p95: 30, p99: 40 } },
        { region: "iad", weight: 1, share: 0.33, requests: 1000, latency_ms: { med: 90, p95: 110, p99: 120 } },
        { region: "sin", weight: 1, share: 0.33, requests: 1000, latency_ms: { med: 160, p95: 300, p99: 520 } },
      ],
    })
    expect(rulesOf(regional)).toContain("regional_tail_spread")
    expect(insightsOf(regional).find((i) => i.rule === "regional_tail_spread")).toMatchObject({
      rule: "regional_tail_spread",
      region: "sin",
      spread_ms: 360,
    })
  })

  it("stage_carryover: search pause leaves in-flight work at the next stage start", () => {
    const point = (t_s: number, ms: number, extra: Partial<TimelinePoint> = {}): TimelinePoint => ({
      t_s,
      seconds: 5,
      sent: 100,
      failed: 0,
      rps: 20,
      med_ms: ms,
      p99_ms: ms,
      in_flight: 5,
      latency_hist: histAt(ms, 100),
      ...extra,
    })
    const timeline = [
      { ...point(0, 20, { seconds: 5 }), in_flight_avg: 20 },
      { ...point(20, 20, { seconds: 5 }), in_flight_avg: 32, in_flight: 32 },
      { ...point(25, 20, { seconds: 5 }), in_flight_avg: 12 },
      { ...point(30, 20, { seconds: 5 }), in_flight_avg: 4 },
    ]
    const search = baseSummary({
      duration_s: 40,
      timeline,
      stages: [stageOf("s3", 10, 20), stageOf("s4", 10, 15)],
      search: {
        from: 10,
        to: 100,
        precision: 0.1,
        end: "stopped",
        decisions: [
          { stage: "s3", start_s: 0, rps: 10, outcome: "fail", pause_s: 5 },
          { stage: "s4", start_s: 25, rps: 10, outcome: "pass" },
        ],
      },
    })
    expect(detectStageCarryover(search)?.stage).toBe("s4")
    expect(rulesOf(search)).toContain("stage_carryover")
    expect(insightsOf(search).find((i) => i.rule === "stage_carryover")).toMatchObject({
      rule: "stage_carryover",
      stage: "s4",
    })
  })

  it("tokenPlateau: offered streams grow but tokens/s stalls in the offline fixture", () => {
    const streamStage = (id: string, requests: number, outputTokens: number) => ({
      id,
      duration_s: 10,
      start_rps: 10,
      target_rps: 10,
      requests,
      business_operations: requests,
      failed_rate: 0,
      latency_ms: { med: 100, p95: 120, p99: 150 },
      stream: {
        requests,
        events: outputTokens,
        output_tokens: outputTokens,
        first_event_ms: { med: 50, p95: 60, p99: 70 },
        duration_ms: { avg: 500, med: 500, p95: 600 },
      },
    })
    const stages = [streamStage("s1", 100, 1000), streamStage("s2", 150, 1050)]
    const analysis = analyzeStreams(stages as never, [10, 10])
    expect(analysis.tokenPlateau?.at.stage.id).toBe("s2")
    expect(analysis.tokenPlateau?.before.stage.id).toBe("s1")
    // Proportional growth (tokens/s also grows >= 10%) must not form a plateau.
    const increasing = analyzeStreams([streamStage("s1", 100, 1000), streamStage("s2", 150, 1500)] as never, [10, 10])
    expect(increasing.tokenPlateau).toBeUndefined()
  })
})
