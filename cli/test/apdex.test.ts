// 8.19 report.apdex, report.html-bodies: доли и индекс из гистограммы, порог в воротах, тела только в файле на диске.
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { apdexLines, apdexOf, apdexRules } from "../../shared/analysis/apdex.js"
import { addHistograms, downscale, histogramOf } from "../../shared/analysis/histogram.js"
import type { Summary } from "../../shared/analysis/summary.js"
import { runVerdict } from "../../shared/analysis/verdict-file.js"
import { apdexFlag } from "../apdex.js"
import type { CloudRunState } from "../cloud-runner.js"
import { failuresHtml } from "../debug-html.js"
import { readLoadFolder } from "../folder.js"
import { evaluateGate } from "../gate.js"
import { initLoadFolder } from "../init.js"
import { renderRunHtmlReport } from "../report.js"
import { readSavedRun, summaryFileOf } from "../saved-run.js"
import { compileExecutionSpec } from "../spec.js"

const sample = JSON.parse(
  readFileSync(
    new URL("../../generator/engine/internal/summary/testdata/summary2-sample.json", import.meta.url).pathname,
    "utf8",
  ),
)
const { stages: _stages, failures: _failures, measured: _measured, slo_stop: _stop, ...base } = sample
const errors = histogramOf([[10_000, 10]], 7)
const answers = histogramOf(
  [
    [100_000, 60],
    [1_000_000, 30],
    [10_000, 10],
  ],
  7,
) // prettier-ignore
const summary = {
  ...base,
  requests: 100,
  failed_rate: 0.1,
  latency_hist: answers,
  err_latency_hist: errors,
  operations: [],
} as Summary
const target = { satisfied_ms: 500, tolerated_ms: 2000 }

describe("apdex", () => {
  test("60 fast, 30 bearable and 10 quick errors are 60/30/0/10 and 0.75", () => {
    const { rows, notMeasured } = apdexOf(summary, target)
    expect(notMeasured).toEqual([])
    expect(rows).toEqual([
      { ...target, satisfied: 60, tolerated: 30, slow: 0, errors: 10, total: 100, index: 0.75, margin: 0 },
    ])
    expect(apdexLines(summary, target)).toEqual([
      "the run  60 % within 500 ms · 30 % within 2000 ms · 0 % slower · 10 % errors · Apdex 0.75",
    ])
  })

  test("the histograms of two machines give the index of one", () => {
    const half = histogramOf(
      [
        [100_000, 30],
        [1_000_000, 15],
        [10_000, 5],
      ],
      7,
    ) // prettier-ignore
    const merged = { ...summary, latency_hist: addHistograms([half, half])! }
    expect(apdexOf(merged, target)).toEqual(apdexOf(summary, target))
  })

  test("a bound inside a bucket shows its error, a coarse summary has no index", () => {
    const near = { ...summary, failed_rate: 0, latency_hist: histogramOf([[500_500, 100]], 7) } as Summary
    const [row] = apdexOf(near, target).rows
    expect(row!.margin).toBeCloseTo(0.25)
    expect(apdexLines(near, target)[0]).toContain("± 0.25")
    expect(apdexRules(near, { ...target, at_least: 0.8 })[0]!.outcome).toBe("inconclusive")
    const coarse = { ...summary, latency_hist: downscale(answers, 3) } as Summary
    expect(apdexOf(coarse, target)).toEqual({ rows: [], notMeasured: ["the run"] })
    expect(apdexRules(coarse, { ...target, at_least: 0.5 })[0]!.outcome).toBe("inconclusive")
  })

  test("a lost histogram of errors is not counted as fast answers", () => {
    const { err_latency_hist: _hist, ...rest } = summary
    expect(apdexOf(rest as Summary, target).notMeasured).toEqual(["the run"])
  })

  test("at_least fails the gate and the verdict", () => {
    const failing = evaluateGate(summary, { maxErrorRatio: 1, maxP95Regression: 0.2 }, undefined, {
      ...target,
      at_least: 0.9,
    })
    expect(failing.failures.join()).toContain("Apdex 0.75 against at least 0.9")
    const rules = (at_least: number) =>
      runVerdict({ id: "r", status: "done", summary }, undefined, { ...target, at_least }).gate
    expect(rules(0.9).find(({ rule }) => rule === "apdex")).toMatchObject({ value: 0.75, outcome: "fail" })
    expect(rules(0.75).find(({ rule }) => rule === "apdex")).toMatchObject({ outcome: "pass" })
  })
})

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})
const folderWith = (block: string, onStep = "") => {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-apdex-"))
  dirs.push(dir)
  initLoadFolder(dir, { application: "staging.example.com" })
  const path = join(dir, "scenario.arazzo.yaml")
  const text = readFileSync(path, "utf8").replace("  runs:", `${block}  runs:`)
  writeFileSync(
    path,
    text.replace(/^( +)- stepId: .*$/mu, (line, pad: string) =>
      onStep === "" ? line : `${line}\n${pad}  x-capacitylab-load: ${onStep}`,
    ),
  )
  return readLoadFolder(dir)
}
const options = { target: "https://staging.example.com" }

describe("x-capacitylab-load.apdex", () => {
  test("goes beside the plan, not into it, and leaves the digest", () => {
    const folder = Result.getOrThrow(
      folderWith("  apdex: {satisfied: 500ms, at_least: 0.9}\n", "{apdex: {satisfied: 1s, tolerated: 3s}}"),
    )
    const compiled = Result.getOrThrow(compileExecutionSpec(folder, options))
    const { operationId } = compiled.plan.workflows[0]!.program.steps[0]!
    expect(compiled.apdex).toEqual({
      satisfied_ms: 500,
      tolerated_ms: 2000,
      at_least: 0.9,
      steps: { [operationId]: { satisfied_ms: 1000, tolerated_ms: 3000 } },
    })
    expect(JSON.stringify(compiled.plan)).not.toContain("apdex")
    expect(folder.digest).toBe(Result.getOrThrow(folderWith("")).digest)
  })

  test("wrong bounds, a step alone and the metric in stop are refused", () => {
    expect(JSON.stringify(folderWith("  apdex: {satisfied: 2s, tolerated: 1s}\n"))).toContain("tolerated is not below")
    expect(JSON.stringify(folderWith("", "{apdex: {satisfied: 1s}}"))).toContain("beside apdex of the document")
    expect(JSON.stringify(folderWith("  stop: {when: [{metric: apdex, at_least: 0.9}]}\n"))).toContain(
      "counted after the run",
    )
  })

  test("report --apdex changes the bounds, not the limit", () => {
    expect(Result.getOrThrow(apdexFlag("100ms", { ...target, at_least: 0.9 }))).toEqual({
      satisfied_ms: 100,
      tolerated_ms: 400,
      at_least: 0.9,
    })
    expect(Result.isFailure(apdexFlag("1s,2s,3s", undefined))).toBe(true)
  })
})

test("the report has the shares after a round trip; bodies only where they were asked for", () => {
  const run = {
    id: "run_1",
    status: "done",
    price: 0,
    summary,
    error: null,
    created_at: "2026-12-01T10:00:00.000Z",
    status_url: "",
    report_url: null,
    target: { origin: "https://shop.example.com", apdex: target },
  } as unknown as CloudRunState // prettier-ignore
  const saved = Result.getOrThrow(readSavedRun(JSON.stringify(summaryFileOf(run)), "s.json", 0)).run
  const bare = renderRunHtmlReport(saved)
  expect(bare).toContain("60 % within 500 ms")
  expect(bare).not.toContain("Failed requests with their bodies")
  const samples = JSON.stringify({
    type: "request",
    t_ms: 5,
    workflow: "buy",
    step: "pay",
    method: "POST",
    url: "https://shop.example.com/pay",
    status: 500,
    outcome: "failed",
    timing: { total: 12 },
    received: { headers: [["x-a", "***"]], body: { bytes: 30, text: "<script>alert(1)</script>" } },
  }) // prettier-ignore
  const whole = renderRunHtmlReport(saved, { tail: failuresHtml(samples) })
  expect(whole).toContain("Failed requests with their bodies")
  expect(whole).toContain("iframe sandbox")
  expect(whole).not.toContain("<script>alert(1)")
})
