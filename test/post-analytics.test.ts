import { describe, expect, it } from "vitest"
import {
  analyzeBimodality,
  analyzeErrorLatencySplit,
  analyzeRegionalTailSpread,
  analyzeTailShape,
  analyzeTimelineDynamics,
  analyzeTimingPhaseGrowth,
  classifyFailureOnset,
  compareDistributions,
  detectBimodality,
  detectCoordinatedOmission,
  detectLowConnectionReuse,
  detectPayloadAnomaly,
  detectRetrogradeThroughput,
  detectStageCarryover,
  sloP95MsOf,
} from "../shared/analysis/analytics"
import {
  histogramKsDistance,
  histogramOf,
  histogramQuantile,
  histogramTotal,
  subtractHistograms,
  type Histogram,
} from "../shared/analysis/histogram"
import {
  renderComparison,
  renderDiagnostics,
  renderBreakdown,
  renderHttpTiming,
  renderLatencyHeatmap,
  renderReport,
} from "../shared/analysis/report"
import { insightsOf } from "../shared/analysis/views/insights"
import type { Summary, TimelinePoint } from "../shared/analysis/summary"

const histAt = (ms: number, count: number, scale = 4): Histogram => histogramOf([[ms * 1000, count]], scale)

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

function normalSamples(count: number, medianMs: number, sigma: number, seed = 7): number[] {
  let state = seed >>> 0
  const next = () => {
    state = (1664525 * state + 1013904223) >>> 0
    return (state + 1) / 4294967296
  }
  const out: number[] = []
  for (let i = 0; i < count; i++) {
    const u = Math.max(1e-12, next())
    const v = next()
    const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
    out.push(medianMs * Math.exp(sigma * z) * 1000)
  }
  return out
}

describe("histogram primitives", () => {
  it("KS distance: same 0, shifted positive, empty undefined, mixed scale comparable", () => {
    const a = histogramOf(
      [
        [10_000, 100],
        [20_000, 100],
      ],
      3,
    )
    const b = histogramOf(
      [
        [10_000, 200],
        [20_000, 0],
      ],
      3,
    )
    expect(histogramKsDistance(a, a)).toBe(0)
    expect(histogramKsDistance(a, b)!).toBeGreaterThan(0.4)
    expect(histogramKsDistance(histogramOf([], 3), a)).toBeUndefined()
    const coarse = histogramOf(
      [
        [10_000, 100],
        [20_000, 100],
      ],
      1,
    )
    expect(histogramKsDistance(a, coarse)).toBeGreaterThanOrEqual(0)
    expect(histogramKsDistance(a, coarse)!).toBeLessThanOrEqual(1)
  })

  it("subtractHistograms restores OK counts exactly at equal scale and clamps at zero", () => {
    const total = histogramOf(
      [
        [15_000, 1560],
        [240_000, 440],
      ],
      3,
    )
    const err = histogramOf([[3_000, 200]], 3)
    const ok = subtractHistograms(total, err)
    expect(histogramTotal(ok)).toBe(2000)
    expect(histogramTotal(subtractHistograms(histAt(10, 5), histAt(10, 20)))).toBe(0)
    expect(histogramTotal(subtractHistograms(err, total))).toBe(200)
  })
})

describe("distribution shape", () => {
  it("finds a bimodal operation and not the unimodal neighbours", () => {
    const opMe = {
      operation: "GET /me",
      method: "GET",
      path: "/me",
      requests: 3000,
      latency_ms: { med: 12, p95: 20, p99: 30 },
      latency_hist: histAt(12, 3000),
    }
    const bimodal = histogramOf(
      [
        [15_000, 1560],
        [240_000, 440],
      ],
      7,
    )
    const opItem = {
      operation: "GET /item",
      method: "GET",
      path: "/item",
      requests: 2000,
      latency_ms: { med: 15, p95: 240, p99: 250 },
      latency_hist: bimodal,
    }
    const summary = baseSummary({
      requests: 5000,
      operations: [opMe, opItem],
      failures: [
        { operation: "GET /item", method: "GET", path: "/item", requests: 2000, failed: 4, reasons: { "500": 4 } },
      ],
    })
    const found = analyzeBimodality(summary)
    expect(found?.operation).toBe("GET /item")
    expect(found?.modes[0].center_ms).toBeGreaterThan(10)
    expect(found?.modes[0].center_ms).toBeLessThan(25)
    expect(found?.modes[1].center_ms).toBeGreaterThan(200)
    expect(found?.modes[1].center_ms).toBeLessThan(280)
    expect(found?.modes[0].share).toBeCloseTo(0.78, 1)
    expect(found?.modes[1].share).toBeCloseTo(0.22, 1)
    // Two unimodal operations with different medians must not mix into a bimodal operation.
    const opCheckout = {
      operation: "POST /checkout",
      method: "POST",
      path: "/checkout",
      requests: 3000,
      latency_ms: { med: 240, p95: 260, p99: 300 },
      latency_hist: histAt(240, 3000),
    }
    expect(analyzeBimodality(baseSummary({ requests: 6000, operations: [opMe, opCheckout] }))).toBeUndefined()
  })

  it("unimodal skewed lognormal, small sample, zero mass and high error rate do not trigger", () => {
    const values = normalSamples(4000, 25, 0.9)
    const hist = histogramOf(
      values.map((us) => [us, 1] as const),
      4,
    )
    expect(detectBimodality(hist)).toBeUndefined()
    expect(detectBimodality(histAt(15, 1999))).toBeUndefined()
    expect(
      detectBimodality(
        histogramOf(
          [
            [15_000, 1560],
            [240_000, 440],
          ],
          7,
        ),
        { failedRate: 0.06 },
      ),
    ).toBeUndefined()
    const withZero = histogramOf(
      [
        [15_000, 1000],
        [240_000, 1000],
      ],
      3,
    )
    expect(detectBimodality({ ...withZero, zero: 100 })).toBeDefined()
  })

  it("uses ok_latency_hist when err_latency_hist exists and classifies tail vs uniform degradation", () => {
    const mixed = histogramOf(
      [
        [3_000, 350],
        [180_000, 650],
      ],
      7,
    )
    const err = histAt(3, 350, 7)
    const op = {
      operation: "GET /x",
      method: "GET",
      path: "/x",
      requests: 1000,
      latency_ms: { med: 180, p95: 190, p99: 200 },
      latency_hist: mixed,
      err_latency_hist: err,
    }
    expect(
      analyzeBimodality(
        baseSummary({
          requests: 1000,
          failed_rate: 0.35,
          operations: [op],
          latency_hist: mixed,
          err_latency_hist: err,
        }),
      ),
    ).toBeUndefined()
    const ok = subtractHistograms(mixed, err)
    expect(histogramQuantile(ok, 0.5)).toBeCloseTo(180, 0)
    expect(
      analyzeTailShape([
        stageOf("s1", 10, 10, { latency_ms: { med: 20, p95: 45, p99: 70 } }),
        stageOf("s2", 20, 10, { latency_ms: { med: 21, p95: 130, p99: 320 } }),
      ] as never)?.kind,
    ).toBe("tail_only")
    expect(
      analyzeTailShape([
        stageOf("s1", 10, 10, { latency_ms: { med: 20, p95: 50, p99: 70 } }),
        stageOf("s2", 20, 10, { latency_ms: { med: 40, p95: 120, p99: 170 } }),
      ] as never)?.kind,
    ).toBe("uniform_shift")
  })
})

describe("timeline dynamics", () => {
  const stage = stageOf("h", 10, 600)
  it("classifies a step changepoint around 300 s and ignores noise", () => {
    const timeline: TimelinePoint[] = []
    for (let t = 5; t < 600; t += 5) {
      const ms = t < 300 ? 60 + (((t / 5) % 3) - 1) * 4 : 145 + (((t / 5) % 3) - 1) * 5
      timeline.push(point(t, ms))
    }
    const found = analyzeTimelineDynamics(timeline, { stages: [stage] as never, duration_s: 600, sloP95Ms: 500 })
    expect(found?.kind).toBe("changepoint")
    if (found?.kind === "changepoint") {
      expect(found.at_s).toBeGreaterThan(285)
      expect(found.at_s).toBeLessThan(315)
      expect(found.ks).toBeGreaterThanOrEqual(0.3)
    }
  })

  it("keeps a clean changepoint when a shelf half has sub-1% rank noise", () => {
    const timeline: TimelinePoint[] = []
    for (let t = 5; t < 75; t++) {
      const ms = t < 30 ? 22 + (t % 7) * 0.18 : 325 + (t % 5) * 0.1
      timeline.push({ ...point(t, ms, { seconds: 1, sent: 20 }), latency_hist: histogramOf([[ms * 1000, 20]], 7) })
    }
    const found = analyzeTimelineDynamics(timeline, { stages: [stageOf("h", 20, 70)] as never, duration_s: 70 })
    expect(found?.kind).toBe("changepoint")
    if (found?.kind === "changepoint") {
      expect(found.at_s).toBeGreaterThan(25)
      expect(found.at_s).toBeLessThan(35)
    }
  })

  it("classifies noisy linear growth as drift with rate and eta, not a midpoint step", () => {
    const timeline: TimelinePoint[] = []
    const noise = [-15, -7, 0, 7, 15]
    let i = 0
    for (let t = 5; t < 600; t += 5) {
      const ms = 100 + (120 / 600) * t + noise[i++ % noise.length]!
      timeline.push(point(t, ms))
    }
    const found = analyzeTimelineDynamics(timeline, { stages: [stage] as never, duration_s: 600, sloP95Ms: 500 })
    expect(found?.kind).toBe("drift")
    if (found?.kind === "drift") {
      expect(found.slope_ms_per_min).toBeGreaterThan(9)
      expect(found.slope_ms_per_min).toBeLessThan(15)
      expect(found.end_p95_ms).toBeGreaterThan(180)
      expect(found.eta_to_slo_min).toBeGreaterThan(15)
      expect(found.eta_to_slo_min).toBeLessThan(35)
    }
  })

  it("detects periodic spikes on a 30-minute compressed soak", () => {
    const timeline: TimelinePoint[] = []
    for (let i = 0; i < 300; i++) {
      const t = i * 6
      const spike = t > 0 && t % 120 === 0
      timeline.push({ ...point(t, 12, { seconds: 6, p99_ms: spike ? 420 : 40 }), latency_hist: histAt(12, 100) })
    }
    const found = analyzeTimelineDynamics(timeline, { stages: [stageOf("soak", 10, 1800)] as never, duration_s: 1800 })
    expect(found?.kind).toBe("periodic_spikes")
    if (found?.kind === "periodic_spikes") {
      expect(found.period_s).toBeCloseTo(120, 1)
      expect(found.count).toBe(14)
    }
  })
})

describe("omission, regions, comparison", () => {
  it("surfaces coordinated omission on delivered stages and ignores not_delivered and generator lag", () => {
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
    const undelivered = stageOf("s2", 10, 60, {
      planned: 100,
      unsent_dispatch: 10,
      dispatch_delay_p99_ms: 250,
      steps: [
        {
          operation: "GET /x",
          requests: 500,
          failed: 0,
          latency_ms: { med: 50, p95: 90 },
          latency_hist: histAt(90, 500),
          intended_hist: histAt(800, 500),
        },
      ],
    })
    const summary = baseSummary({ stages: [delivered, undelivered], duration_s: 120 })
    const found = detectCoordinatedOmission(summary)
    expect(found?.stage_id).toBe("s1")
    expect(found?.queue_delay_p95_ms).toBeGreaterThan(150)
    const lag = baseSummary({
      stages: [delivered],
      duration_s: 60,
      unsent_slot: 0,
      generator: { lag_p99_ms: 12, sched_p99_max_ms: 1, cpu_pct_max: 1, rss_max_mb: 1, invalid_seconds: 0 },
      operations: [
        {
          operation: "GET /x",
          method: "GET",
          path: "/x",
          requests: 500,
          latency_ms: { med: 50, p95: 90, p99: 100 },
          latency_hist: histAt(90, 500),
          intended_hist: histAt(310, 500),
        },
      ],
    })
    expect(detectCoordinatedOmission(lag)).toBeUndefined()
  })

  it("regional tail spread ignores high baseline RTT", () => {
    const summary = baseSummary({
      regions: [
        { region: "fra", weight: 1, share: 0.33, requests: 1000, latency_ms: { med: 15, p95: 30, p99: 40 } },
        { region: "iad", weight: 1, share: 0.33, requests: 1000, latency_ms: { med: 90, p95: 110, p99: 120 } },
        { region: "sin", weight: 1, share: 0.33, requests: 1000, latency_ms: { med: 160, p95: 300, p99: 520 } },
      ],
    })
    const found = analyzeRegionalTailSpread(summary.regions)
    expect(found?.region).toBe("sin")
    expect(found?.spread_ms).toBe(360)
  })

  it("comparison classifies tail_only vs uniform_shift and similar", () => {
    const prev = histAt(20, 500)
    const tail = histogramOf(
      [
        [21_000, 480],
        [130_000, 100],
        [320_000, 20],
      ],
      4,
    )
    const cmp = compareDistributions(prev, tail)
    expect(cmp?.shape).toBe("tail_only")
    const shifted = histogramOf(
      [
        [30_000, 500],
        [67_000, 50],
      ],
      4,
    )
    expect(compareDistributions(prev, shifted)?.shape).not.toBe("tail_only")
    expect(compareDistributions(prev, prev)?.shape).toBe("similar")
  })
})

describe("timing phases, reuse, error split and payload", () => {
  it("low connection reuse respects warmup and per-iteration capability", () => {
    const base = baseSummary({
      requests: 200,
      new_conns: 80,
      timeline: [{ ...point(0, 10), in_flight: 80 }],
    })
    expect(detectLowConnectionReuse(base)).toBeUndefined()
    const big = baseSummary({
      requests: 2000,
      new_conns: 900,
      timeline: [{ ...point(0, 10), in_flight: 50 }],
    })
    expect(detectLowConnectionReuse(big)?.reuse_rate).toBeLessThan(0.6)
    expect(detectLowConnectionReuse({ ...big, capabilities_used: ["connections.per-iteration"] })).toBeUndefined()
    const drop = baseSummary({
      requests: 2000,
      new_conns: 100,
      timeline: [
        { ...point(0, 10, { seconds: 10 }), in_flight: 20, in_flight_avg: 20 },
        { ...point(10, 10, { seconds: 10 }), in_flight: 20, in_flight_avg: 20 },
      ],
      stages: [
        stageOf("s1", 10, 10, { requests: 200, new_conns: 20 }),
        stageOf("s2", 10, 10, { requests: 1000, new_conns: 500 }),
      ],
      duration_s: 20,
    })
    expect(detectLowConnectionReuse(drop)?.stage_drop?.to_stage).toBe("s2")
  })

  it("timing phase growth names the dominant phase and error split detects fast-fail", () => {
    const stages = [
      stageOf("s1", 10, 10, {
        latency_ms: { med: 40, p95: 100, p99: 120 },
        timing_ms: { wait: { med: 20, p95: 50 }, receive: { med: 10, p95: 20 }, dial: { med: 5, p95: 10 } },
        requests: 500,
        new_conns: 20,
      }),
      stageOf("s2", 20, 10, {
        latency_ms: { med: 50, p95: 250, p99: 300 },
        timing_ms: { wait: { med: 40, p95: 190 }, receive: { med: 10, p95: 30 }, dial: { med: 5, p95: 20 } },
        requests: 500,
        new_conns: 20,
      }),
    ]
    expect(analyzeTimingPhaseGrowth(stages as never)?.phase).toBe("wait")
    const mixed = histogramOf(
      [
        [3_000, 350],
        [180_000, 650],
      ],
      4,
    )
    const err = histAt(3, 350, 4)
    const split = analyzeErrorLatencySplit(
      baseSummary({ requests: 1000, failed_rate: 0.35, latency_hist: mixed, err_latency_hist: err }),
    )
    expect(split?.fast_fail_distortion).toBeDefined()
    expect(split?.fast_fail_distortion?.ok_p50_ms).toBeGreaterThan(150)
    const timeout = analyzeErrorLatencySplit(
      baseSummary({
        requests: 1000,
        failed_rate: 0.02,
        latency_hist: histogramOf(
          [
            [100_000, 980],
            [900_000, 20],
          ],
          4,
        ),
        err_latency_hist: histAt(900, 20, 4),
      }),
    )
    expect(timeout?.timeout_distortion).toBeDefined()
  })

  it("carryover after search pause fires, ordinary rising staircase does not", () => {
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
    const staircase = baseSummary({
      duration_s: 40,
      timeline,
      stages: [stageOf("s1", 50, 10), stageOf("s2", 100, 10), stageOf("s3", 200, 10), stageOf("s4", 400, 10)],
    })
    expect(detectStageCarryover(staircase)).toBeUndefined()
  })

  it("retrograde throughput uses goodput and in-flight average", () => {
    const summary = baseSummary({
      duration_s: 20,
      stages: [stageOf("s1", 50, 10, { requests: 500 }), stageOf("s2", 100, 10, { requests: 400 })],
      timeline: [
        { ...point(0, 20, { seconds: 10 }), in_flight_avg: 10 },
        { ...point(10, 20, { seconds: 10 }), in_flight_avg: 13 },
      ],
    })
    expect(detectRetrogradeThroughput(summary)?.to_stage).toBe("s2")
  })

  it("failure onset separates queue-before-errors from immediate errors and ignores previous stage", () => {
    const mk = (p95At10: number, failAt20: number) => {
      const timeline: TimelinePoint[] = [
        point(0, 20, { seconds: 5 }),
        point(5, 20, { seconds: 5 }),
        point(10, p95At10, { seconds: 5 }),
        point(15, p95At10, { seconds: 5 }),
        point(20, 20, { seconds: 5, sent: 100, failed: failAt20 }),
      ]
      return baseSummary({ duration_s: 30, stages: [stageOf("s1", 10, 30)], timeline })
    }
    expect(classifyFailureOnset(mk(80, 10))?.kind).toBe("queue_before_errors")
    expect(classifyFailureOnset(mk(20, 10))?.kind).toBe("immediate_errors")
    const change = baseSummary({
      duration_s: 30,
      stages: [stageOf("s1", 10, 10), stageOf("s2", 20, 20)],
      timeline: [point(0, 20, { seconds: 5 }), point(5, 20, { seconds: 5 }), point(15, 20, { seconds: 5, failed: 10 })],
    })
    expect(classifyFailureOnset(change)).toBeUndefined()
  })

  it("payload anomaly finds stage growth and previous-run shrinkage", () => {
    const summary = baseSummary({
      stages: [
        stageOf("s1", 10, 10, {
          steps: [{ operation: "op", requests: 100, failed: 0, latency_ms: { med: 1, p95: 2 }, bytes_in: 100_000 }],
        }),
        stageOf("s2", 20, 10, {
          steps: [{ operation: "op", requests: 100, failed: 0, latency_ms: { med: 1, p95: 2 }, bytes_in: 500_000 }],
        }),
      ],
    })
    expect(detectPayloadAnomaly(summary)?.kind).toBe("growth")
    const prev = baseSummary({
      requests: 100,
      operations: [
        {
          operation: "op",
          method: "GET",
          path: "/",
          requests: 100,
          latency_ms: { med: 1, p95: 2, p99: 3 },
          bytes_in: 20_000,
        },
      ],
      previous: {
        run_id: "r",
        created_at: "2026-01-01",
        explicit: true,
        same_scenario: true,
        same_schedule: true,
        rps_actual: 10,
        failed_rate: 0,
        latency_ms: { med: 1, p95: 2, p99: 3 },
        operations_avg_bytes: { op: 1000 },
      },
    })
    expect(detectPayloadAnomaly(prev)?.kind).toBe("drop")
  })
})

describe("report output and shared priority", () => {
  it("renders bounded latency heatmap SVG and diagnostics while skipping holds", () => {
    const timeline: TimelinePoint[] = Array.from({ length: 300 }, (_, i) => ({
      ...point(i * 6, 20 + (i % 5) * 40, { seconds: 6 }),
      p99_ms: 20 + (i % 5) * 40,
    }))
    const svg = renderLatencyHeatmap(timeline)
    expect(svg).toContain("<svg")
    expect(svg).toContain("Latency Heatmap")
    const cols = Number(/data-columns="([0-9]+)"/.exec(svg)?.[1])
    const rows = Number(/data-rows="([0-9]+)"/.exec(svg)?.[1])
    expect(cols).toBeLessThanOrEqual(120)
    expect(rows).toBeLessThanOrEqual(32)
    expect(svg).not.toMatch(/<script/i)

    const summary = baseSummary({
      stages: [stageOf("s1", 10)],
      latency_hist: histogramOf(
        [
          [3_000, 350],
          [180_000, 650],
        ],
        4,
      ),
      err_latency_hist: histAt(3, 350, 4),
      failed_rate: 0.35,
      requests: 1000,
      timing_ms: {
        dns: { med: 1, p95: 2 },
        connect: { med: 2, p95: 3 },
        tls: { med: 3, p95: 4 },
        dial: { med: 6, p95: 9 },
        wait: { med: 50, p95: 90 },
        receive: { med: 10, p95: 20 },
      },
      new_conns: 20,
      bytes_in: 2_000_000,
      duration_s: 20,
      timeline: Array.from({ length: 8 }, (_, i) => point(i * 2, 20 + i * 5, { seconds: 2 })),
    })
    const diag = renderDiagnostics(summary as Summary)
    expect(diag).toContain("Errors are faster than OK answers")
    const timing = renderHttpTiming(summary as Summary)
    expect(timing).toContain("Connection reuse:")
    expect(timing).toContain("OK vs Error latency")
    expect(timing).toContain("MB/s")
    const report = renderReport(
      {
        id: "r",
        status: "done",
        error: null,
        price: 1,
        refunded: 0,
        createdAt: 0,
        spec: JSON.stringify({
          target_origin: "https://example.com",
          digest: "d",
          workflows: [],
          rps: 1,
          duration_s: 20,
          planned_iterations: 20,
          smoke: false,
        }),
        summary: JSON.stringify(summary),
      },
      ":root{--token:1}",
    )
    expect(report).toContain("Latency Heatmap")
    // Дизайн-система встроена текстом, своих стилей страницы нет: только переданный CSS и блок сравнения.
    expect(report).toContain(":root{--token:1}")
    expect(report).toContain("<main>")
    expect(report).not.toContain("font:16px/1.5 system-ui")
    expect(report).toContain("HTTP timing and payload")
  })

  it("keeps heatmap Y labels for scale-2 histograms", () => {
    const values = [10, 50, 200, 1000, 300]
    const timeline = values.map((ms, i) => point(i * 5, ms, { seconds: 5, latency_hist: histAt(ms, 100, 2) }))
    const svg = renderLatencyHeatmap(timeline)
    const labels = [...svg.matchAll(/<text x="2"[^>]*>([^<]+)<\/text>/g)].map((m) => m[1])
    expect(labels).toEqual(expect.arrayContaining(["10 ms", "50 ms", "200 ms", "1 s"]))
  })

  it("comparison report shows distribution shift shape and KS", () => {
    const prevHist = histAt(20, 500, 4)
    const summary = baseSummary({
      latency_hist: histogramOf(
        [
          [21_000, 480],
          [130_000, 100],
          [320_000, 20],
        ],
        4,
      ),
      previous: {
        run_id: "prev",
        created_at: "2026-01-01T00:00:00Z",
        explicit: false,
        same_scenario: true,
        same_schedule: true,
        rps_actual: 10,
        failed_rate: 0,
        latency_ms: { med: 20, p95: 45, p99: 70 },
        latency_hist: prevHist,
      },
    })
    const html = renderComparison(summary as Summary, undefined)
    expect(html).toContain("tail_only")
    expect(html).toMatch(/KS [0-9.]+/)
    expect(html).toContain("median did not change")
  })

  it("calls a faster tail an improvement, not a degradation", () => {
    const summary = baseSummary({
      latency_ms: { med: 20, p95: 40, p99: 90 },
      latency_hist: histogramOf(
        [
          [20_000, 600],
          [40_000, 380],
          [90_000, 20],
        ],
        4,
      ),
      previous: {
        run_id: "prev",
        created_at: "2026-01-01T00:00:00Z",
        explicit: false,
        same_scenario: true,
        same_schedule: true,
        rps_actual: 10,
        failed_rate: 0,
        latency_ms: { med: 20, p95: 130, p99: 320 },
        latency_hist: histogramOf(
          [
            [20_000, 500],
            [130_000, 480],
            [320_000, 20],
          ],
          4,
        ),
      },
    })
    const html = renderComparison(summary as Summary, undefined)
    expect(html).toContain("tail_only")
    expect(html).toContain("only the tail improved")
    expect(html).not.toContain("only the tail degraded")
  })

  it("slo threshold helper prefers general p95", () => {
    expect(
      sloP95MsOf([
        { label: "SLO", bounds: [{ metric: "latency", percentile: 99, maxMs: 900 }] },
        { label: "SLO", bounds: [{ metric: "latency", percentile: 95, maxMs: 500 }] },
      ]),
    ).toBe(500)
    expect(
      sloP95MsOf([{ label: "SLO", bounds: [{ metric: "latency", percentile: 95, maxMs: 500 }], workflows: ["a"] }]),
    ).toBeUndefined()
  })
})

describe("review regression fixes", () => {
  it("does not treat a fractional new-stage second as part of the pause", () => {
    const timeline = [
      { ...point(24, 20, { seconds: 1 }), in_flight_avg: 0 },
      ...Array.from({ length: 10 }, (_, i) => ({
        ...point(25 + i, 20, { seconds: 1 }),
        in_flight_avg: 32,
        in_flight: 32,
      })),
    ]
    const summary = baseSummary({
      duration_s: 40,
      timeline,
      stages: [stageOf("s3", 10, 25), stageOf("s4", 10, 10)],
      search: {
        from: 10,
        to: 100,
        precision: 0.1,
        end: "stopped",
        decisions: [
          { stage: "s3", start_s: 0, rps: 10, outcome: "fail", pause_s: 5 },
          { stage: "s4", start_s: 25.4, rps: 10, outcome: "pass" },
        ],
      },
    })
    expect(detectStageCarryover(summary)).toBeUndefined()
  })

  it("ignores aggregate operations for coordinated omission when a stage is not_delivered", () => {
    const delivered = stageOf("s1", 10, 60)
    const undelivered = stageOf("s2", 10, 60, { planned: 100, unsent_dispatch: 10 })
    const summary = baseSummary({
      duration_s: 120,
      stages: [delivered, undelivered],
      operations: [
        {
          operation: "op",
          method: "GET",
          path: "/",
          requests: 500,
          latency_ms: { med: 50, p95: 90, p99: 100 },
          latency_hist: histAt(90, 500),
          intended_hist: histAt(310, 500),
        },
      ],
    })
    expect(detectCoordinatedOmission(summary)).toBeUndefined()
  })

  it("excludes not_delivered stages from tail shape comparison", () => {
    const healthy = stageOf("s1", 10, 10, { latency_ms: { med: 20, p95: 45, p99: 70 } })
    const undelivered = stageOf("s2", 20, 10, {
      planned: 100,
      unsent_dispatch: 10,
      latency_ms: { med: 21, p95: 130, p99: 320 },
    })
    expect(analyzeTailShape([healthy, undelivered] as never)).toBeUndefined()
  })

  it("does not leak previous-run payload diagnostics in a shared report", () => {
    const summary = baseSummary({
      requests: 100,
      operations: [
        {
          operation: "op",
          method: "GET",
          path: "/",
          requests: 100,
          latency_ms: { med: 1, p95: 2, p99: 3 },
          bytes_in: 1_000_000,
        },
      ],
      previous: {
        run_id: "prev",
        created_at: "2026-01-01",
        explicit: false,
        same_scenario: true,
        same_schedule: true,
        rps_actual: 10,
        failed_rate: 0,
        latency_ms: { med: 1, p95: 2, p99: 3 },
        operations_avg_bytes: { op: 1000 },
      },
    })
    const spec = {
      target_origin: "https://example.com",
      target_origins: ["https://example.com"],
      stop_conditions: undefined,
    }
    expect(renderDiagnostics(summary, spec)).toContain("Response size of op changed")
    expect(renderDiagnostics(summary, spec, { shared: true })).not.toContain("Response size of op changed")
  })

  it("places heatmap Y labels inside the plot and without overlap", () => {
    const values = [10, 50, 200, 1000, 300]
    const timeline = values.map((ms, i) => point(i * 5, ms, { seconds: 5 }))
    const svg = renderLatencyHeatmap(timeline)
    const ys = [...svg.matchAll(/<text x="2" y="([0-9.]+)"/g)].map((m) => Number(m[1]))
    expect(ys.length).toBeGreaterThan(0)
    expect(new Set(ys).size).toBe(ys.length)
    const height = Number(/viewBox="0 0 [0-9.]+ ([0-9.]+)"/.exec(svg)?.[1])
    expect(ys.every((y) => y > 0 && y < height)).toBe(true)
  })

  it("passes target origins count to connection reuse insights consistently with the report", () => {
    const summary = baseSummary({
      requests: 100,
      new_conns: 50,
      timeline: [{ ...point(0, 10), in_flight: 10 }],
    })
    expect(insightsOf(summary).some((i) => i.rule === "low_connection_reuse")).toBe(true)
    expect(
      insightsOf(summary, undefined, { targetOriginsCount: 3 }).some((i) => i.rule === "low_connection_reuse"),
    ).toBe(false)
    const spec = {
      target_origin: "https://a.example",
      target_origins: ["https://a.example", "https://b.example", "https://c.example"],
    }
    expect(renderDiagnostics(summary, spec)).not.toContain("Connection reuse")
  })

  it("describes a downward changepoint as an improvement without a double sign", () => {
    const summary = baseSummary({
      duration_s: 600,
      stages: [stageOf("h", 10, 600)],
      timeline: Array.from({ length: 119 }, (_, i) => {
        const t = 5 + i * 5
        return point(t, t < 300 ? 145 : 60)
      }),
    })
    const html = renderDiagnostics(summary)
    expect(html).toContain("p95 step down")
    expect(html).toContain("(-89 ms)")
    expect(html).not.toContain("+-")
  })
})

describe("коды и фазы по секундам в отчёте", () => {
  const point = (t_s: number, status: number[]) => ({
    ...{ t_s, seconds: 1, sent: 10, failed: status[3]!, rps: 10, med_ms: 5, p99_ms: 9, in_flight: 1 },
    more: {
      status,
      reasons: (status[3] ? { "503": status[3] } : {}) as Record<string, number>,
      phases: { wait: [5, 9], receive: [1, 2] },
    },
  })
  it("столбик 5xx только в своей секунде, с причиной; без места — фраза", () => {
    const html = renderBreakdown({ timeline: [point(0, [10, 0, 0, 0, 0]), point(1, [6, 0, 0, 4, 0])] })
    expect(html).toContain("1 s: 2xx 6, 5xx 4 · 503 ×4")
    expect(html.match(/<rect/g)!.length).toBe(3)
    expect(renderBreakdown({ timeline: [], reduced: [{ what: "timeline_more", level: 0 }] })).toContain("did not fit")
    expect(renderBreakdown({ timeline: [] })).toBe("")
  })
  it("адреса цели видны владельцу, но не по публичной ссылке", () => {
    const row = { opened: 1, refused: 0, reset: 0, requests: 5 }
    const summary = {
      requests: 10,
      duration_s: 1,
      connections: {
        ...{ open_max: 412, opened: 1903, closed_local: 11, closed_remote: 1480, reset: 3, refused: 0, timeout: 0 },
        ...{ reused_requests: 84_597, tls_full: 1683, tls_resumed: 220, tls_ms: { med: 20, p95: 41 } },
        ...{ dns: 2, dns_failed: 0, dns_ms: { med: 5, p95: 8 } },
        by_address: [
          { ...row, address: "10.0.0.1", host: "api" },
          { ...row, address: "10.0.0.2", host: "api" },
        ],
      },
    } as unknown as Summary
    const own = renderHttpTiming(summary)
    expect(own).toContain(
      "open 412 at peak, 1 903 opened, reused by 97.8% of requests; closed by server 1 480, by us 11",
    )
    expect(own).toContain("TLS 1 903 handshakes (220 resumed), p95 41 ms; DNS 2 lookups, p95 8 ms")
    expect(own).toContain("10.0.0.1")
    expect(renderHttpTiming(summary, undefined, { shared: true })).not.toContain("10.0.0.")
  })
})
