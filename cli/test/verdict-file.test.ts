import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { histogramOf } from "../../shared/analysis/histogram.js"
import type { Summary } from "../../shared/analysis/summary.js"
import {
  DEFAULT_ERRORS_LABEL,
  stageVerdict,
  type SharedStageSummary,
  type SharedStopCondition,
} from "../../shared/analysis/verdict.js"
import { trendValue } from "../../shared/analysis/trend.js"
import { runVerdict, verdictFile, type VerdictFile } from "../../shared/analysis/verdict-file.js"

// 3.1: capacitylab.verdict/1, the file, the envelope and the outputs of GitHub Actions.
const dir = mkdtempSync(join(tmpdir(), "capacitylab-verdict-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const CLI = join(import.meta.dir, "..", "cli.ts")

const histogram = (rows: ReadonlyArray<readonly [ms: number, count: number]>) =>
  histogramOf(
    rows.map(([ms, count]) => [ms * 1_000, count] as const),
    7,
  )
const summaryOf = (good: number, slow: number, extra: object = {}) =>
  ({
    schema: "capacitylab.summary/2",
    precision: "exact",
    requests: good + slow,
    statuses: { "2xx": good + slow },
    failed_rate: 0,
    rps_actual: 10,
    duration_s: 100,
    latency_ms: { avg: 50, min: 1, med: 40, p90: 100, p95: 912, p99: 912, max: 912 },
    latency_hist: histogram([
      [100, good],
      [912, slow],
    ]),
    unsent_dispatch: 0,
    unsent_slot: 0,
    ...extra,
  }) as unknown as Summary
const P95: SharedStopCondition = {
  label: "checkout p95",
  bounds: [{ metric: "latency", percentile: 95, maxMs: 800 }],
}
const verdict = (summary: Summary, conditions?: readonly SharedStopCondition[]) =>
  runVerdict({ id: "run_1", status: "done", summary }, conditions)

test("a broken p95 is a failed condition with its value, counts and interval", () => {
  const file = verdict(summaryOf(9_000, 1_000), [P95])
  expect(file).toMatchObject({ outcome: "fail", exit_code: 3, reason: "gate_failed", run_id: "run_1" })
  const row = file.conditions[0]!
  expect(row).toMatchObject({
    name: "checkout p95",
    source: "stop",
    metric: "latency",
    stat: "p95",
    op: "le",
    limit: 800,
    unit: "ms",
    stage: "run",
    good: 9_000,
    n: 10_000,
    target: 0.95,
    outcome: "fail",
    level: "fail",
  })
  expect(row.value).toBeGreaterThan(890)
  expect(row.interval![0]).toBeLessThan(0.9)
  expect(row.reason).toContain("> 800 ms")
})

const stageOf = (id: string, workflow: string, good: number, slow: number, extra: object = {}) => ({
  id,
  workflow,
  start_s: 0,
  duration_s: 100,
  start_rps: 100,
  target_rps: 100,
  planned: good + slow,
  requests: good + slow,
  business_operations: good + slow,
  failed_rate: 0,
  latency_ms: { med: 40, p95: slow > 0 ? 912 : 100, p99: 912 },
  latency_hist: histogram(
    slow > 0
      ? [
          [100, good],
          [912, slow],
        ]
      : [[100, good]],
  ),
  ...extra,
})

test("workflows with schedules of their own: the worst of them is the verdict", () => {
  const stages = [stageOf("0.stage_1", "browse", 9_000, 1_000), stageOf("1.stage_1", "search", 10_000, 0)]
  const file = verdict(summaryOf(19_000, 1_000, { stages }), [P95])
  expect(file).toMatchObject({ outcome: "fail", exit_code: 3 })
  expect(file.conditions.map(({ stage, outcome }) => [stage, outcome]).slice(0, 2)).toEqual([
    ["0.stage_1", "fail"],
    ["1.stage_1", "pass"],
  ])
  const healthy = stages.map((stage) => ({ ...stage, latency_hist: histogram([[100, 10_000]]) }))
  expect(verdict(summaryOf(20_000, 0, { stages: healthy }), [P95])).toMatchObject({ outcome: "pass", exit_code: 0 })
})

test("a condition on a step of one workflow is not unmeasured in the other", () => {
  const step = { operation: "open", requests: 10_000, failed: 0, latency_ms: { med: 40, p95: 100 } }
  const stages = [
    stageOf("0.stage_1", "browse", 10_000, 0, { steps: [{ ...step, latency_hist: histogram([[100, 10_000]]) }] }),
    stageOf("1.stage_1", "search", 10_000, 0, { steps: [{ ...step, operation: "find" }] }),
  ]
  expect(verdict(summaryOf(20_000, 0, { stages }), [{ ...P95, operations: ["open"] }])).toMatchObject({
    outcome: "pass",
    exit_code: 0,
  })
  expect(verdict(summaryOf(20_000, 0, { stages }), [{ ...P95, operations: ["gone"] }])).toMatchObject({ exit_code: 10 })
})

test("the failures of a warm-up do not count for a step", () => {
  const failure = {
    operation: "open",
    method: "GET",
    path: "/",
    requests: 2_000,
    failed: 200,
    reasons: { http_500: 200 },
  }
  const step = { operation: "open", requests: 1_000, latency_ms: { med: 40, p95: 100 } }
  const whole = summaryOf(2_000, 0, {
    failures: [failure],
    measured: {
      ...summaryOf(1_000, 0),
      seconds: 50,
      operations: [{ ...step, method: "GET", path: "/" }],
      excluded: {},
    },
    stages: [
      stageOf("warm", "w", 1_000, 0, { measure: false, steps: [{ ...step, failed: 200 }] }),
      stageOf("peak", "w", 1_000, 0, { steps: [{ ...step, failed: 0 }] }),
    ],
  })
  expect(trendValue(whole, "errors", "open", undefined)).toBe(0)
  expect(trendValue(whole, "rate", "open", undefined)).toBe(20)
})

test("40 answers are too few, code 10", () => {
  expect(verdict(summaryOf(40, 0), [P95])).toMatchObject({ outcome: "too_few", exit_code: 10, reason: "not_measured" })
})

test("an overloaded generator did not deliver, code 7", () => {
  const late = { sched_late_p99_ms: 50, dispatch_delay_p99_ms: 50 }
  const file = verdict(
    summaryOf(10_000, 0, {
      unsent_dispatch: 5_000,
      timeline: [],
      stages: [
        {
          id: "hold",
          target_rps: 100,
          planned: 10_000,
          duration_s: 100,
          requests: 5_000,
          failed_rate: 0,
          rps_actual: 50,
          iterations: 5_000,
          unsent_dispatch: 5_000,
          unsent_slot: 0,
          latency_ms: { med: 40, p95: 100, p99: 100 },
          latency_hist: histogram([[100, 5_000]]),
          ...late,
        },
      ],
    }),
    [P95],
  )
  expect(file).toMatchObject({ outcome: "not_delivered", exit_code: 7, reason: "generator_failed", conditions: [] })
})

test("a run without conditions has one row, the default error limit", () => {
  const file = verdict(summaryOf(10_000, 0))
  expect(file.conditions).toHaveLength(1)
  expect(file.conditions[0]).toMatchObject({ source: "default", metric: "errors", limit: 0.05, outcome: "pass" })
  expect(verdict(summaryOf(10_000, 0, { failed_rate: 0.05 }))).toMatchObject({ outcome: "fail", exit_code: 3 })
})

test("a run without a result is not_run", () => {
  expect(verdictFile({ summary: null, ending: { reason: "usage" } })).toEqual({
    schema: "capacitylab.verdict/1",
    outcome: "not_run",
    exit_code: 2,
    reason: "usage",
    conditions: [],
    gate: [],
  })
})

// The golden corpus: a row per printed condition, with the same outcome.
const corpus = JSON.parse(
  readFileSync(new URL("../../generator/engine/testdata/golden/stage-verdicts.json", import.meta.url), "utf8"),
) as { cases: ReadonlyArray<{ name: string; stage: SharedStageSummary; conditions?: SharedStopCondition[] }> }
for (const c of corpus.cases)
  test(`the rows equal the printed verdict: ${c.name}`, () => {
    const printed = stageVerdict(c.stage, c.conditions === undefined ? {} : { conditions: c.conditions })
    const rows = printed.judged.map(({ label, outcome, good, n, target }) => ({ label, outcome, good, n, target }))
    // The default error limit is a row of its own in the file (defaultRow), pass or fail.
    expect(rows).toEqual(printed.conditions.filter((row) => row.label !== DEFAULT_ERRORS_LABEL))
  })

const cli = async (args: string[], body: object, env: Record<string, string> = {}) => {
  const server = Bun.serve({
    port: 0,
    fetch: (request) =>
      Response.json({
        id: "run_1",
        status: "done",
        price: 1,
        summary: body,
        error: null,
        status_url: `${new URL(request.url).origin}/runs/run_1`,
        report_url: "https://app.example.com/reports/run_1",
        target: {
          origin: "https://shop.example.com",
          stop_conditions: { windowSeconds: 20, conditions: [{ ...P95, label: "a\nexit_code=0" }] },
        },
      }),
  })
  try {
    const child = Bun.spawn(["bun", CLI, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        CAPACITYLAB_API_URL: `http://localhost:${server.port}`,
        CAPACITYLAB_KEY: "cl_test",
        ...env,
      },
    })
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { code: await child.exited, out, err }
  } finally {
    server.stop(true)
  }
}

test("status --wait writes the file, the envelope and the step outputs from one verdict", async () => {
  const path = join(dir, "verdict.json")
  const github = join(dir, "github")
  writeFileSync(github, "before=1\n")
  const ended = await cli(
    ["status", "run_1", "--wait", "--fail-on-slo", "--json", "--verdict", path],
    summaryOf(9_000, 1_000),
    { GITHUB_OUTPUT: github },
  )
  expect(ended.code).toBe(3)
  const file = JSON.parse(readFileSync(path, "utf8")) as VerdictFile
  expect(file).toMatchObject({ outcome: "fail", exit_code: 3, run_id: "run_1" })
  expect(JSON.parse(ended.out).data.verdict).toEqual(file)
  const outputs = new Map<string, string>()
  const lines = readFileSync(github, "utf8").split("\n")
  expect(lines.shift()).toBe("before=1")
  while (lines.length > 1) {
    const [name, delimiter] = lines.shift()!.split("<<")
    const end = lines.indexOf(delimiter!)
    outputs.set(name!, lines.splice(0, end).join("\n"))
    lines.shift()
  }
  expect(Object.fromEntries(outputs)).toMatchObject({
    outcome: "fail",
    exit_code: "3",
    run_id: "run_1",
    report_url: "https://app.example.com/reports/run_1",
    failed_conditions: "a\nexit_code=0",
  })
  expect(Object.keys(Object.fromEntries(outputs)).toSorted()).toEqual([
    "error_ratio",
    "exit_code",
    "failed_conditions",
    "outcome",
    "p95_ms",
    "reason",
    "report_url",
    "run_id",
    "summary_path",
  ])
})

test("a broken LOAD/ and an unknown flag leave a not_run file, code 2", async () => {
  for (const extra of [[], ["--no-such-flag"]]) {
    const path = join(dir, `not-run-${extra.length}.json`)
    const ended = await cli(["run", join(dir, "missing"), "--verdict", path, ...extra], {})
    expect(ended.code).toBe(2)
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ outcome: "not_run", exit_code: 2, reason: "usage" })
  }
})

test("a file that cannot be written is a warning", async () => {
  const ended = await cli(["status", "run_1", "--wait", "--verdict", join(dir, "no", "v.json")], summaryOf(10_000, 0))
  expect(ended.code).toBe(0)
  expect(ended.err).toContain("could not write")
})
