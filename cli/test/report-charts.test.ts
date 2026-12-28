import { expect, it } from "bun:test"
import { histogramOf } from "../../shared/analysis/histogram.js"
import { renderReport } from "../../shared/analysis/report.js"
import { renderDistributions, renderLatencyVsLoad } from "../../shared/analysis/views/load-charts.js"
import viewScript from "../../public/report-view.js" with { type: "text" }

const SCALE = 7
type Values = ReadonlyArray<readonly [ms: number, count: number]>
const hist = (values: Values) =>
  histogramOf(
    values.map(([ms, count]) => [ms * 1000, count] as const),
    SCALE,
  )
const stage = (rps: number, p95: number, over: object = {}) => ({
  id: `at-${rps}`,
  duration_s: 60,
  start_rps: rps,
  target_rps: rps,
  requests: rps * 60,
  business_operations: rps * 60,
  failed_rate: 0,
  latency_ms: { med: p95 / 2, p95, p99: p95 * 2 },
  latency_hist: hist([[p95, rps * 60]]),
  ...over,
})
const operation = (name: string, ok: Values, failed: Values = []) => ({
  operation: name,
  requests: [...ok, ...failed].reduce((sum, [, count]) => sum + count, 0),
  failed_rate: 0,
  latency_ms: { avg: 1, med: 1, p90: 1, p95: 1, p99: 1, max: 1 },
  latency_hist: hist([...ok, ...failed]),
  ...(failed.length === 0 ? {} : { err_latency_hist: hist(failed) }),
})
const summaryOf = (over: object) => {
  const { stages = [] } = over as { stages?: ReadonlyArray<{ duration_s: number }> }
  return {
    schema: "capacitylab.summary/2",
    precision: "exact",
    requests: 1000,
    failed: 0,
    duration_s: stages.reduce((sum, { duration_s }) => sum + duration_s, 0) || 60,
    ...over,
  } as unknown as Parameters<typeof renderLatencyVsLoad>[0]
}
const points = (html: string, name: string) =>
  [...html.matchAll(new RegExp(`<path class="${name}" d="([^"]+)"`, "g"))].map((found) =>
    found[1]!
      .slice(1)
      .split("L")
      .map((pair) => pair.split(",").map(Number) as [number, number]),
  )

it("draws a ledge and two humps for a target that answers in 20 ms or in 2 s", () => {
  const html = renderDistributions(
    summaryOf({
      operations: [
        operation("checkout", [
          [20, 90_000],
          [2000, 10_000],
        ]),
      ],
    }),
  )
  const [curve] = points(html, "curve ok")
  const heights = new Set(curve!.map(([, y]) => Math.round(y)))
  expect(heights.size).toBeLessThanOrEqual(3)
  expect(Math.max(...heights) - Math.min(...heights)).toBeGreaterThan(100)
  expect(html.match(/<rect class="ok"/g)).toHaveLength(2)
})

it("shows timeouts as a row of their own", () => {
  const html = renderDistributions(summaryOf({ operations: [operation("pay", [[20, 9500]], [[30_000, 500]])] }))
  expect(html).toContain('<rect class="failed"')
  expect(html).toContain("500 answers")
  expect(points(html, "curve failed")).toHaveLength(1)
})

it("ends the percentile curve where the answers end", () => {
  const end = (count: number) => {
    const [curve] = points(renderDistributions(summaryOf({ operations: [operation("a", [[20, count]])] })), "curve ok")
    return curve!.at(-1)![0]
  }
  const axis = (p: number) => 68 + (-Math.log10(1 - p) / 4) * (640 - 24 - 68)
  expect(end(1000)).toBeLessThan(axis(0.999))
  expect(end(1000)).toBeGreaterThan(axis(0.99))
  expect(end(1_000_000)).toBeCloseTo(axis(0.9999), 0)
})

const CONDITIONS = [{ label: "p95 < 500 ms", bounds: [{ metric: "latency", percentile: 95, maxMs: 500 }] }] as const

it("marks the knee, the last held stage and the limit, and leaves the warm-up out of the line", () => {
  const html = renderLatencyVsLoad(
    summaryOf({
      stages: [
        stage(100, 40, { id: "warm", measure: false }),
        stage(400, 20),
        stage(600, 22),
        stage(800, 120),
        stage(1000, 900),
      ],
    }),
    CONDITIONS,
  )
  expect(html).toContain(">held 800/s, knee</text>")
  expect(html).toContain("limit 500 ms")
  expect(html.match(/class="aside"/g)).toHaveLength(1)
  expect(points(html, "curve")[0]).toHaveLength(4)
})

it("orders the stages of a search by load and explains a missing curve", () => {
  const order = points(
    renderLatencyVsLoad(summaryOf({ stages: [stage(400, 20), stage(800, 90), stage(600, 30)] }), undefined),
    "curve",
  )[0]!.map(([x]) => x)
  expect(order).toEqual(order.toSorted((a, b) => a - b))
  const short = renderLatencyVsLoad(summaryOf({ stages: [stage(400, 20), stage(800, 90)] }), undefined)
  expect(short).toContain("at least 3 stages")
  expect(short).not.toContain("<svg")
})

it("keeps the whole report in one file with escaped names and repeated table heads", () => {
  const name = `<img src=x onerror="alert(1)">`
  const html = renderReport(
    {
      id: "run_x",
      status: "done",
      error: null,
      price: 0,
      refunded: 0,
      createdAt: 0,
      startedAt: 1_700_000_000_000,
      spec: JSON.stringify({
        target_origin: "https://t.test",
        digest: "d",
        workflows: [],
        rps: 1,
        duration_s: 60,
        local: true,
      }),
      summary: JSON.stringify({
        schema: "capacitylab.summary/2",
        precision: "exact",
        requests: 100,
        requests_sent: 100,
        failed: 0,
        failed_rate: 0,
        rps_actual: 1,
        latency_ms: { avg: 1, med: 1, p90: 1, p95: 1, p99: 1, max: 1 },
        statuses: { "2xx": 100 },
        unsent: 0,
        unsent_dispatch: 0,
        unsent_slot: 0,
        duration_s: 60,
        operations: [operation(name, [[20, 60]]), operation("two", [[30, 40]])],
      }),
    },
    "",
    { script: viewScript },
  )
  expect(html).not.toContain("<img")
  expect(html).toContain('<div class="report-tools" hidden>')
  expect(html).toContain('data-started="1700000000000"')
  expect(html).toContain("<thead><tr><th>Metric</th>")
  expect(html.replaceAll("http://www.w3.org/2000/svg", "").match(/https?:\/\/[^<]+/g)).toEqual(["https://t.test"])
  expect(html.match(/<script/g)).toHaveLength(1)
})
