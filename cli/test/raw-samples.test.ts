import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { sampleFileLines } from "../../shared/analysis/run-notes.js"
import { readLoadFolder } from "../folder.js"
import { initLoadFolder } from "../init.js"
import { samplesEstimate, samplesSetting } from "../raw-samples.js"
import { compileExecutionSpec } from "../spec.js"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})
const folderWith = (block: string) => {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-samples-"))
  dirs.push(dir)
  initLoadFolder(dir, { application: "staging.example.com" })
  const path = join(dir, "scenario.arazzo.yaml")
  writeFileSync(path, readFileSync(path, "utf8").replace("  runs:", `${block}  runs:`), "utf8")
  return readLoadFolder(dir)
}
const target = { target: "https://staging.example.com", engine: "blood" as const }
const none = {
  samples: undefined,
  samplesOnly: undefined,
  samplesSteps: undefined,
  samplesShare: undefined,
  samplesMax: undefined,
}

describe("the file of raw requests", () => {
  test("the block reaches the plan with its capabilities, and the scenario digest does not change", () => {
    const folder = Result.getOrThrow(folderWith("  samples: {share: 0.5, only: errors, maxBytes: 2097152}\n"))
    const { plan } = Result.getOrThrow(compileExecutionSpec(folder, target))
    expect(plan.samples).toEqual({ share: 0.5, only: "errors", maxBytes: 2097152 })
    expect(plan.requires?.filter((name) => name.startsWith("output.raw"))).toEqual([
      "output.raw-files",
      "output.raw-samples",
      "output.raw-selection",
    ])
    const bare = Result.getOrThrow(folderWith(""))
    expect(folder.digest).toBe(bare.digest)
    expect(Result.getOrThrow(compileExecutionSpec(bare, target)).plan.samples).toBeUndefined()
    expect(
      Result.getOrThrow(compileExecutionSpec(Result.getOrThrow(folderWith("  samples: true\n")), target)).plan.samples,
    ).toEqual({})
  })

  test("a wrong field or step is refused with the list", () => {
    expect(JSON.stringify(folderWith("  samples: {fields: [mss]}\n"))).toContain("intended_ms")
    const folder = Result.getOrThrow(folderWith(""))
    const refused = compileExecutionSpec(folder, { ...target, samples: { steps: ["zzz"] } })
    expect(Result.isFailure(refused) && refused.failure).toMatch(/there is no step "zzz": \w+/u)
    const step = Result.getOrThrow(compileExecutionSpec(folder, target)).plan.workflows[0]!.program.steps[0]!
    const { plan } = Result.getOrThrow(compileExecutionSpec(folder, { ...target, samples: { steps: [step.stepId] } }))
    expect(plan.samples?.steps).toEqual([step.operationId])
  })

  test("flags change one field each and need the file", () => {
    const setting = (flags: object, own?: object) => samplesSetting(own, { ...none, ...flags })
    expect(Result.getOrThrow(setting({}))).toBeUndefined()
    expect(
      Result.getOrThrow(
        setting({ samples: "a.csv", samplesOnly: ">500ms", samplesSteps: "a, b", samplesMax: "2GiB" }, { share: 0.1 }),
      ),
    ).toEqual({ share: 0.1, only: { slowerThanMs: 500 }, steps: ["a", "b"], maxBytes: 2 * 1024 ** 3 })
    for (const flags of [
      { samplesOnly: "errors" },
      { samples: "a.csv", samplesOnly: "slow" },
      { samples: "a.csv", samplesShare: "2" },
      { samples: "a.csv", samplesMax: "1KiB" },
    ])
      expect(Result.isFailure(setting(flags))).toBe(true)
  })

  test("the estimate follows the plan and says when the limit is too low", () => {
    const folder = Result.getOrThrow(folderWith(""))
    const load = { ...target, rps: 1500, durationSeconds: 3600 }
    const estimate = (samples: object, path: string) => {
      const compiled = compileExecutionSpec(folder, { ...load, samples })
      return samplesEstimate(Result.getOrThrow(compiled).plan, path)!
    }
    expect(estimate({}, "a.jsonl").over).toBe(true)
    expect(estimate({ share: 0.1 }, "a.jsonl.zst").over).toBe(false)
    expect(estimate({ only: "errors" }, "a.jsonl").text).toStartWith("at most ")
  })

  test("the report names the files, the share, the lost rows and the early end", () => {
    const files = [{ path: "a.jsonl", bytes: 1234, sha256: "", rows: 10 }]
    expect(sampleFileLines({ samples: { written: 10, dropped: 0, share: 1, files } })).toEqual([
      "a.jsonl  10 rows · 1 234 bytes",
    ])
    const cut = sampleFileLines({ samples: { written: 10, dropped: 5, share: 0.1, stopped: "disk_full", files } })
    expect(cut[1]).toContain("5 rows are not in the files · the writing stopped early: the disk is full")
  })
})
