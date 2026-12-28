import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { Result, Schema } from "effect"
import { detailTotals, parseDetail } from "../../shared/analysis/detail.js"
import { detailLines } from "../../shared/analysis/run-notes.js"
import { Summary } from "../../shared/analysis/summary.js"
import { readLoadFolder } from "../folder.js"
import { initLoadFolder } from "../init.js"
import { readSavedFile } from "../saved-run.js"
import { compileExecutionSpec } from "../spec.js"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const head = {
  schema: "capacitylab.detail/1",
  run_id: "local_1",
  part: "",
  started_at: "2026-12-26T10:00:00.000Z",
  steps: ["home"],
  stages: ["main"],
}
const row = (s: number, us: number, more: object = {}) => ({
  s,
  step: "home",
  stage: "main",
  n: 10,
  sum: us * 10,
  min: us,
  max: us,
  hist: { scale: 7, offset: Math.ceil(Math.log2(us) * 128) - 1, counts: [10] },
  ...more,
})
const lines = (...rows: object[]) => rows.map((one) => `${JSON.stringify(one)}\n`).join("")

describe("the file of details", () => {
  test("`detail: true` reaches the plan, and the scenario digest does not change", () => {
    const folder = (block: string) => {
      const dir = mkdtempSync(join(tmpdir(), "capacitylab-detail-"))
      dirs.push(dir)
      initLoadFolder(dir, { application: "staging.example.com" })
      const path = join(dir, "scenario.arazzo.yaml")
      writeFileSync(path, readFileSync(path, "utf8").replace("  runs:", `${block}  runs:`), "utf8")
      return Result.getOrThrow(readLoadFolder(dir))
    }
    const target = { target: "https://staging.example.com", engine: "blood" as const }
    const asked = folder("  detail: true\n")
    const { plan } = Result.getOrThrow(compileExecutionSpec(asked, target))
    expect([plan.detail, plan.requires?.includes("report.summary-detail-file")]).toEqual([true, true])
    expect(asked.digest).toBe(folder("").digest)
    expect(Result.getOrThrow(compileExecutionSpec(folder(""), target)).plan.detail).toBeUndefined()
    expect(Result.getOrThrow(compileExecutionSpec(folder(""), { ...target, detail: true })).plan.detail).toBe(true)
  })

  test("percentiles come from the sum of the histograms, never from their mean", () => {
    const { rows } = parseDetail(lines(head, ...Array.from({ length: 19 }, (_, s) => row(s, 1000)), row(19, 100_000)))!
    const { requests, latency } = detailTotals(rows)
    expect(requests).toBe(200)
    expect(latency.med).toBeCloseTo(1, 1)
    expect(latency.p95).toBeCloseTo(1, 1)
    expect(latency.p99).toBeCloseTo(100, 0)
    expect(latency.avg).toBeCloseTo(5.95, 2)
  })

  test("a file cut anywhere is read up to the cut and called incomplete", () => {
    const first = gzipSync(lines(head, row(0, 1000), row(1, 1000, { failed: 5 })))
    const second = gzipSync(lines(row(2, 1000), { end: true, rows: 3 }))
    const read = (bytes: Buffer) => Result.getOrThrow(readSavedFile(bytes, "d.gz", 0)).run
    const whole = read(Buffer.concat([first, second]))
    expect(whole.summary).toMatchObject({ requests: 30, duration_s: 3, detail: { complete: true } })
    expect(Schema.decodeUnknownResult(Summary)(whole.summary)).toMatchObject({ _tag: "Success" })
    const cut = read(Buffer.concat([first, second.subarray(0, 12)]))
    expect(cut.summary).toMatchObject({ requests: 20, failed_rate: 0.25, detail: { complete: false } })
    expect(cut.error).toContain("ends at second 1")
    expect(detailLines(cut.summary!)[0]).toContain("incomplete")
    expect(Result.isFailure(readSavedFile(gzipSync("{}\n"), "x.gz", 0))).toBe(true)
  })
})
