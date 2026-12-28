// #541: the offline --baseline snapshot is the Worker's: the same collector, the same reasons and differences.
import { afterAll, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { runComparisonOf } from "../../shared/analysis/views/diff.js"
import type { CloudRunSummary } from "../cloud-runner.js"
import { loadOfflineBaseline } from "../report.js"

const dir = mkdtempSync(join(tmpdir(), "cl-offline-baseline-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

// The engine's own sample summary: a staircase with histograms, stopped on its SLO.
const sample: CloudRunSummary = JSON.parse(
  readFileSync(
    new URL("../../generator/engine/internal/summary/testdata/summary2-sample.json", import.meta.url),
    "utf8",
  ),
)
const { slo_stop: _stop, stages: _stages, ...steady } = sample
const createdAt = Date.parse("2026-12-20T12:00:00.000Z")
const current = {
  digest: "d1",
  rps: 10,
  duration_s: 30,
  smoke: false,
  origins: ["https://10.0.0.5:8443"],
  tags: ["release=2", "nightly"],
  conditions: undefined,
  createdAt,
}
const target = { origin: "https://10.0.0.5:8443", digest: "d1", rps: 10, duration_s: 30, smoke: false }

function previousFrom(file: unknown) {
  const path = join(dir, "base.json")
  writeFileSync(path, JSON.stringify(file))
  const loaded = loadOfflineBaseline(path, current)
  if (Result.isFailure(loaded)) throw new Error(loaded.failure)
  return loaded.success
}

describe("offline --baseline", () => {
  it("takes the histogram and the bytes per step from the baseline's summary", () => {
    const [step, ...others] = steady.operations!
    const measured = { ...step!, bytes_in: step!.requests * 512 }
    const previous = previousFrom({ ...steady, operations: [measured, ...others] })
    expect(previous.latency_hist?.scale).toBe(4)
    expect(previous.operations_avg_bytes).toEqual({ [step!.operation]: 512 })
  })

  it("a summary without a histogram or bytes gives a snapshot without them, and a bare one names no difference", () => {
    const { latency_hist: _hist, ...old } = steady
    const previous = previousFrom(old)
    for (const key of ["latency_hist", "operations_avg_bytes", "reasons", "differs"])
      expect(previous).not.toHaveProperty(key)
  })

  it("a summary measured against a baseline is itself a baseline, however long the first one's path", () => {
    const previous = previousFrom(steady)
    expect(previous.run_id).toBe("base.json")
    const deep = join(dir, "a".repeat(80))
    mkdirSync(deep)
    const path = join(deep, `${"b".repeat(80)}.json`)
    writeFileSync(path, JSON.stringify(steady))
    const first = loadOfflineBaseline(path, current)
    if (Result.isFailure(first)) throw new Error(first.failure)
    expect(first.success.run_id).toBe("b".repeat(64))
    expect(previousFrom({ ...steady, previous: first.success }).requests).toBe(steady.requests)
  })

  it("a smoke or overloaded baseline is not compared, and says why", () => {
    const smoke = previousFrom({ id: "run_1", summary: steady, target: { ...target, smoke: true } })
    expect(smoke.reasons).toEqual(["smoke"])
    expect(runComparisonOf({ ...steady, previous: smoke }, { conditions: undefined })?.factors).toContainEqual(
      expect.objectContaining({ kind: "not_comparable", side: "base", reason: "smoke", effect: "blocks" }),
    )
    expect(previousFrom({ ...steady, unsent_dispatch: steady.requests }).reasons).toEqual(["overloaded"])
    expect(previousFrom(sample).reasons).toEqual(["slo_stop"])
  })

  it("another target, an overlap and an unfinished run are reasons; the same target is none", () => {
    expect(previousFrom({ id: "run_1", status: "done", summary: steady, target })).not.toHaveProperty("reasons")
    const other = { ...target, origin: "https://other.corp", overlapped: true }
    expect(previousFrom({ id: "run_1", status: "stopped", summary: steady, target: other }).reasons).toEqual([
      "unfinished",
      "overlapped",
      "other_origin",
    ])
  })

  it("names the tags and the hours that differ when the baseline is a run", () => {
    const run = { id: "run_1", created_at: "2026-12-19T04:00:00.000Z", tags: ["release=1", "nightly"], summary: steady }
    expect(previousFrom(run).differs).toEqual({
      tags: [{ key: "release", base: "1", run: "2" }],
      hours_apart: 8,
    })
  })
})
