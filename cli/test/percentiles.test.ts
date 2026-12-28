import { expect, test } from "bun:test"
import { join } from "node:path"
import { Result } from "effect"
import { histogramOf } from "../../shared/analysis/histogram.js"
import type { Summary } from "../../shared/analysis/summary.js"
import { parsePercentiles, timesTable, timeText } from "../../shared/analysis/views/percentile-table.js"
import { renderMarkdown } from "../gate.js"
import { renderRunHtmlReport } from "../report.js"
import { parseRunProfiles } from "../profiles.js"

// 3.16: chosen percentiles come from the histogram of the summary, or say why they do not.
const hist = (answers: number, scale = 7) =>
  histogramOf(
    Array.from({ length: answers }, (_, i) => [((i + 1) * 1_000_000) / answers, 1] as const),
    scale,
  )
const summaryOf = (answers: number, scale?: number): Summary => ({
  schema: "capacitylab.summary/2",
  precision: "exact",
  requests: answers,
  failed_rate: 0,
  rps_actual: 30,
  duration_s: 10,
  latency_ms: { avg: 500, min: 0.1, med: 500, p90: 900, p95: 950, p99: 990, max: 1000 },
  latency_hist: hist(answers, scale),
  statuses: { "200": answers },
  unsent_dispatch: 0,
  unsent_slot: 0,
  stages: [
    {
      id: "hold",
      duration_s: 10,
      start_rps: 30,
      target_rps: 30,
      requests: answers,
      business_operations: answers,
      failed_rate: 0,
      latency_ms: { med: 500, p95: 950, p99: 990 },
    },
  ],
})
const percentiles = Result.getOrThrow(parsePercentiles([50, "99", "99.9", "max"]))
const table = (summary: Summary) =>
  timesTable(summary, { percentiles, unit: "ms", columns: ["requests", "errors", "latency"] })

test("p99.9 of ten thousand answers, too few of a thousand, a gone histogram, a coarse one", () => {
  const [head, run, stage] = table(summaryOf(10_000))
  expect(head).toEqual(["", "Requests", "Errors", "p50", "p99", "p99.9", "max"])
  expect(run).toEqual(["run", "10000", "0.00%", "500 ms", "990 ms", expect.any(String), "1000 ms"])
  expect(Math.abs(Number(run![5]!.split(" ")[0]) / 999 - 1)).toBeLessThan(0.006)
  expect(stage!.slice(3)).toEqual(["500 ms", "990 ms", "not in the summary", "not in the summary"])
  expect(table(summaryOf(1000))[1]!.slice(4, 6)).toEqual(["990 ms", "too few answers (needs 3838)"])
  expect(table(summaryOf(10_000, 3))[1]![5]).toEndWith(" ±4%")
})

test("what --percentiles takes", () => {
  for (const bad of [["101"], ["abc"], [""], ["-1"], ["99.9999"], [], [1, 2, 3, 4, 5, 6, 7, 8, 9]])
    expect(Result.isFailure(parsePercentiles(bad))).toBe(true)
  expect(Result.getOrThrow(parsePercentiles(["0", "100", "99.99"])).map((one) => [one.q, one.name])).toEqual([
    [0, "p0"],
    [1, "max"],
    [0.9999, "p99.99"],
  ])
  expect([0.25, 12.34, 950, 12_345].map((ms) => timeText(ms, "auto"))).toEqual([
    "250 µs",
    "12.3 ms",
    "950 ms",
    "12.35 s",
  ])
  expect(timeText(950, "s")).toBe("0.95 s")
})

test("Markdown and the report take the table; without the flag they stay as they were", () => {
  const run = {
    id: "run_1",
    status: "done",
    price: 0,
    summary: summaryOf(10_000),
    error: null,
    status_url: "",
    report_url: null,
    created_at: "2026-01-01T00:00:00Z",
  }
  const view = { percentiles, unit: "ms", columns: ["latency"] } as const
  const markdown = renderMarkdown(run)
  const chosen = renderMarkdown(run, undefined, undefined, false, view)
  expect(chosen).toStartWith(markdown)
  expect(chosen).toContain("|  | p50 | p99 | p99.9 | max |")
  expect(renderRunHtmlReport(run, { view })).toContain("<th>p99.9</th>")
  expect(renderRunHtmlReport(run)).not.toContain("<th>p99.9</th>")
})

test("a profile keeps its view; a wrong list is refused before the run", () => {
  const scope = { workflows: new Set<string>(), operations: new Set<string>() }
  const parse = (view: unknown) => parseRunProfiles({ a: { view } }, scope as never, "/runs")
  expect(Result.getOrThrow(parse({ percentiles: [50, 99.9], unit: "s", columns: ["latency"] }))["a"]!.view).toEqual({
    percentiles: [
      { q: 0.5, name: "p50" },
      { q: 0.999, name: "p99.9" },
    ],
    unit: "s",
    columns: ["latency"],
  })
  expect(Result.isFailure(parse({ percentiles: [101] }))).toBe(true)
  for (const list of ["101", "abc", ""]) {
    const args = ["bun", join(import.meta.dir, "..", "cli.ts"), "status", "run_1", "--percentiles", list]
    expect(
      Bun.spawnSync(args, { env: { ...process.env, CAPACITYLAB_KEY: "x", CAPACITYLAB_API_URL: "http://127.0.0.1:9" } })
        .exitCode,
    ).toBe(2)
  }
})
