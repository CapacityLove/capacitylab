import { describe, expect, it } from "vitest"
import { mergeSummaries } from "../src/merge"
import { histogramOf, histogramTotal } from "../shared/analysis/histogram"
import type { Summary } from "../shared/analysis/summary"

const base = (extra: Record<string, unknown>): Summary =>
  ({
    schema: "capacitylab.summary/2",
    precision: "exact",
    requests: 100,
    failed_rate: 0,
    rps_actual: 10,
    duration_s: 10,
    latency_ms: { avg: 20, min: 1, med: 20, p90: 30, p95: 40, p99: 50, max: 60 },
    statuses: { "2xx": 100 },
    unsent_dispatch: 0,
    unsent_slot: 0,
    ...extra,
  }) as Summary

describe("multi-region merge of new summary/2 fields", () => {
  it("keeps err_latency_hist when one healthy region has no errors and merges timing/bytes/in-flight", () => {
    const badErr = histogramOf([[3_000, 40]], 4)
    const fra = base({
      requests: 100,
      failed_rate: 0,
      new_conns: 2,
      bytes_in: 1000,
      timing_ms: { dns: { med: 10, p95: 12 }, wait: { med: 20, p95: 30 }, receive: { med: 5, p95: 10 } },
      timing_hist: {
        wait: histogramOf(
          [
            [20_000, 1],
            [30_000, 1],
          ],
          3,
        ),
      },
      timeline: [
        {
          t_s: 0,
          seconds: 10,
          sent: 100,
          failed: 0,
          rps: 10,
          med_ms: 20,
          p99_ms: 50,
          in_flight: 8,
          in_flight_avg: 5,
          latency_hist: histogramOf([[20_000, 100]], 4),
        },
      ],
      operations: [
        {
          operation: "op",
          method: "GET",
          path: "/",
          requests: 100,
          latency_ms: { med: 20, p95: 40, p99: 50 },
          latency_hist: histogramOf([[20_000, 100]], 4),
          timing_ms: { dns: { med: 10, p95: 12 }, wait: { med: 20, p95: 30 }, receive: { med: 5, p95: 10 } },
          new_conns: 2,
          bytes_in: 1000,
        },
      ],
    })
    const iad = base({
      requests: 100,
      failed_rate: 0.4,
      new_conns: 1,
      bytes_in: 500,
      failures: [{ operation: "op", method: "GET", path: "/", requests: 100, failed: 40, reasons: { "503": 40 } }],
      err_latency_hist: badErr,
      timing_ms: {
        dns: { med: 5, p95: 20 },
        send: { med: 3, p95: 7 },
        wait: { med: 20, p95: 40 },
        receive: { med: 5, p95: 15 },
      },
      timing_hist: {
        wait: histogramOf(
          [
            [20_000, 1],
            [40_000, 1],
          ],
          3,
        ),
      },
      timeline: [
        {
          t_s: 0,
          seconds: 10,
          sent: 100,
          failed: 40,
          rps: 10,
          med_ms: 20,
          p99_ms: 50,
          in_flight: 6,
          in_flight_avg: 7,
          latency_hist: histogramOf([[20_000, 100]], 4),
        },
      ],
      operations: [
        {
          operation: "op",
          method: "GET",
          path: "/",
          requests: 100,
          latency_ms: { med: 20, p95: 40, p99: 50 },
          latency_hist: histogramOf([[20_000, 100]], 4),
          err_latency_hist: badErr,
          timing_ms: { dns: { med: 5, p95: 20 }, wait: { med: 20, p95: 40 }, receive: { med: 5, p95: 15 } },
          new_conns: 1,
          bytes_in: 500,
        },
      ],
    })
    const merged = mergeSummaries([
      { region: "fra", weight: 1, summary: fra },
      { region: "iad", weight: 1, summary: iad },
    ])!
    expect(histogramTotal(merged.err_latency_hist!)).toBe(40)
    expect(histogramTotal(merged.operations![0]!.err_latency_hist!)).toBe(40)
    expect(merged.new_conns).toBe(3)
    expect(merged.bytes_in).toBe(1500)
    expect(merged.timing_ms!.dns!.p95).toBe(20)
    expect(merged.timing_ms!.wait.p95).toBeGreaterThan(20)
    expect(merged.timeline![0]!.in_flight_avg).toBe(12)
    expect(merged.operations![0]!.bytes_in).toBe(1500)
  })

  it("falls back to the slowest part for wait/receive when a part has no timing_hist", () => {
    const fast = base({
      requests: 100,
      timing_ms: { wait: { med: 20, p95: 30 }, receive: { med: 5, p95: 10 } },
      timing_hist: {
        wait: histogramOf(
          [
            [20_000, 50],
            [30_000, 50],
          ],
          3,
        ),
        receive: histogramOf([[5_000, 100]], 3),
      },
    })
    const slow = base({
      requests: 100,
      timing_ms: { wait: { med: 2000, p95: 2500 }, receive: { med: 100, p95: 150 } },
    })
    const merged = mergeSummaries([
      { region: "fra", weight: 1, summary: fast },
      { region: "sin", weight: 1, summary: slow },
    ])!
    expect(merged.timing_ms!.wait.p95).toBe(2500)
    expect(merged.timing_ms!.receive.p95).toBe(150)
    expect(merged.timing_hist?.wait).toBeUndefined()
  })

  it("compactTimeline weights in_flight_avg by seconds", () => {
    const points = Array.from({ length: 301 }, (_, i) => ({
      t_s: i,
      seconds: 1,
      sent: 10,
      failed: 0,
      rps: 10,
      med_ms: 20,
      p99_ms: 30,
      in_flight: 4,
      in_flight_avg: i,
      latency_hist: histogramOf([[20_000, 10]], 4),
    }))
    const merged = mergeSummaries([
      {
        region: "fra",
        weight: 1,
        summary: base({
          requests: 3010,
          duration_s: 301,
          timeline: points,
          latency_hist: histogramOf([[20_000, 3010]], 4),
        }),
      },
    ])!
    expect(merged.timeline!.length).toBeLessThanOrEqual(300)
    expect(merged.timeline![0]!.in_flight_avg).toBeCloseTo(0.5, 6)
    // wait: points 0 and 1 average (0+1)/2 = 0.5; second merged 2+3 = 2.5
    expect(merged.timeline![1]!.in_flight_avg).toBeCloseTo(2.5, 6)
  })
})
