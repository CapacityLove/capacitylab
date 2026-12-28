// 3.54 report.rebuild, report.filters: the outputs of a finished run from its file, and which rows they show.
import { afterAll, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { rowNames, selectRows, shownPart } from "../../shared/analysis/selection.js"
import type { Summary } from "../../shared/analysis/summary.js"
import type { CloudRunState } from "../cloud-runner.js"
import { renderMarkdown } from "../gate.js"
import { renderRunHtmlReport } from "../report.js"
import { readSavedRun, summaryFileOf } from "../saved-run.js"

const dir = mkdtempSync(join(tmpdir(), "capacitylab-report-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const sample = JSON.parse(
  readFileSync(
    new URL("../../generator/engine/internal/summary/testdata/summary2-sample.json", import.meta.url).pathname,
    "utf8",
  ),
)
const operation = (name: string) => ({
  operation: name,
  method: "GET",
  path: `/${name}`,
  requests: 1000,
  latency_ms: { med: 5, p95: 10, p99: 20 },
})
const failure = (name: string) => ({
  operation: name,
  method: "GET",
  path: `/${name}`,
  requests: 1000,
  failed: 10,
  reasons: { http_5xx: 10 },
})
const NAMES = ["checkout", "checkout-pay", "browse", "search"]
const summary = { ...sample, operations: NAMES.map(operation), failures: NAMES.map(failure) } as Summary
const run = {
  id: "run_1",
  status: "done",
  price: 0,
  tags: ["release"],
  summary,
  error: null,
  created_at: "2026-12-01T10:00:00.000Z",
  started_at: "2026-12-01T10:00:05.000Z",
  status_url: "",
  report_url: null,
  target: {
    origin: "https://shop.example.com",
    digest: "sha256:abc",
    rps: 10,
    duration_s: 60,
    planned_iterations: 600,
    workflows: [{ id: "buy", name: "Buy", steps: 4 }],
    stop_conditions: {
      windowSeconds: 10,
      conditions: [{ label: "p95", bounds: [{ metric: "latency", percentile: 95, maxMs: 60_000 }] }],
    },
  },
} as unknown as CloudRunState
const saved = JSON.stringify(summaryFileOf(run))

/** The CLI with an address nobody answers at: a command over a file must not notice. */
const cli = (...args: string[]) => {
  const done = Bun.spawnSync([process.execPath, join(import.meta.dir, "../cli.ts"), "report", ...args], {
    env: { ...process.env, CAPACITYLAB_API_URL: "http://127.0.0.1:9", CAPACITYLAB_KEY: "", HOME: dir },
  })
  return { code: done.exitCode, out: done.stdout.toString(), err: done.stderr.toString() }
}
const file = (name: string, content: string) => {
  const path = join(dir, name)
  writeFileSync(path, content)
  return path
}

test("the report of the saved file is the report of the run", () => {
  const read = readSavedRun(saved, "summary.json", 0)
  if (Result.isFailure(read)) throw new Error(read.failure)
  expect(read.success.incomplete).toBe(false)
  expect(renderRunHtmlReport(read.success.run)).toBe(renderRunHtmlReport(run))
})

test("a name selects rows, never totals", () => {
  const chosen = selectRows({ only: ["checkout*"], skip: ["*-pay"], stages: [] }, rowNames(summary))
  if (Result.isFailure(chosen)) throw new Error(chosen.failure)
  const shown = shownPart(summary, chosen.success)
  expect(shown.operations?.map((row) => row.operation)).toEqual(["checkout"])
  expect(shown.failures?.map((row) => row.operation)).toEqual(["checkout"])
  expect([shown.requests, shown.failed_rate, shown.latency_ms]).toEqual([
    summary.requests,
    summary.failed_rate,
    summary.latency_ms,
  ])
  const html = renderRunHtmlReport(run, { selected: chosen.success })
  expect(html).toContain("Shown: 1 of 4 steps;")
  expect(html).not.toContain("/search")
  const markdown = renderMarkdown(run, undefined, undefined, false, undefined, chosen.success)
  expect(markdown).toContain("GET /checkout`")
  expect(markdown).not.toContain("/browse")
})

test("a name that matches nothing, and a selection of nothing, are refused", () => {
  const refused = (selection: Partial<Parameters<typeof selectRows>[0]>) => {
    const chosen = selectRows({ only: [], skip: [], stages: [], ...selection }, rowNames(summary))
    return Result.isFailure(chosen) ? chosen.failure : ""
  }
  expect(refused({ only: ["chekout"] })).toContain("did you mean checkout")
  expect(refused({ skip: ["*"] })).toContain("leave no steps")
  expect(refused({ stages: ["nope"] })).toContain("no such stage")
})

test("report over a file: outputs, the gate's code, a misspelt step", () => {
  const source = file("summary.json", saved)
  const [html, markdown, verdict] = ["r.html", "r.md", "v.json"].map((name) => join(dir, name)) as [
    string,
    string,
    string,
  ]
  const passed = cli(source, "--html", html, "--markdown", markdown, "--verdict", verdict)
  expect([passed.err, passed.code]).toEqual([expect.any(String), 0])
  expect(passed.out).toContain("Verdict: ")
  expect(existsSync(html)).toBe(true)
  expect(readFileSync(markdown, "utf8")).toContain("CapacityLab run")
  expect(JSON.parse(readFileSync(verdict, "utf8"))).toMatchObject({ schema: "capacitylab.verdict/1", run_id: "run_1" })
  const strict = cli(source, "--gate-errors", "0.001%")
  expect(strict.out).toContain("Gate: FAILED")
  expect(strict.code).toBe(3)
  const typo = cli(source, "--only-steps", "chekout")
  expect(typo.code).toBe(2)
  expect(typo.err).toContain("checkout")
}, 60_000)

test("a baseline file, an unfinished run, another schema, a missing file", () => {
  const source = file("now.json", saved)
  const compared = cli(source, "--baseline", file("old.json", JSON.stringify(sample)), "--markdown", join(dir, "c.md"))
  expect(compared.code).toBe(0)
  expect(readFileSync(join(dir, "c.md"), "utf8")).toContain("Baseline (")
  const cut = file("cut.json", JSON.stringify({ ...run, status: "running" }))
  const incomplete = cli(cut, "--gate", "--html", join(dir, "cut.html"))
  expect(incomplete.code).toBe(10)
  expect(readFileSync(join(dir, "cut.html"), "utf8")).toContain("<strong>Incomplete:</strong>")
  const old = cli(file("v1.json", JSON.stringify({ ...sample, schema: "capacitylab.summary/1" })))
  expect(old.code).toBe(2)
  expect(old.err).toContain("capacitylab.summary/1")
  expect(cli("./nothing.json").code).toBe(2)
}, 60_000)
