// Темп, обрыв после расписания и занятые слоты: план, отказы, строки отчёта.
import { afterAll, expect, test } from "bun:test"
import { Result } from "effect"
import { endLines } from "../../shared/analysis/run-notes.js"
import { engineDrainS } from "../../shared/engine-load.js"
import { formatLoadFolderRefusal } from "../folder.js"
import { pauseNotes } from "../pause.js"
import { compileExecutionSpec, endKeys } from "../spec.js"
import { flowFolder, removeFlowFolders, request, type FlowParts } from "./flow-folder.js"

afterAll(removeFlowFolders)
const read = (parts: FlowParts) =>
  Result.mapError(flowFolder({ steps: [request("one")], ...parts }), formatLoadFolderRefusal)
const compiled = (parts: FlowParts) =>
  Result.flatMap(read(parts), (folder) => {
    const profile = folder.profiles?.["p"]
    return compileExecutionSpec(folder, {
      target: "https://shop.example.com",
      durationSeconds: 60,
      ...(profile === undefined ? {} : endKeys(profile)),
    })
  })
const plan = (parts: FlowParts) => Result.getOrThrow(compiled(parts)).plan
const refusal = (parts: FlowParts) => {
  const result = compiled(parts)
  return Result.isFailure(result) ? result.failure : "accepted"
}
const closed = (pace: string, maxRate = 100) => ({ model: { kind: "closed", users: 40, maxRate, pace } })

test("темп модели и блока", () => {
  const paced = plan({ load: closed("5m-7m") })
  expect(paced.requires).toEqual(["load-model.pacing"])
  expect(paced.workflows[0]!.arrivals).toMatchObject({ paceMinMs: 300_000, paceMaxMs: 420_000 })
  const block = plan({ steps: [{ stepId: "all", "x-capacitylab-load": { pace: "10s", steps: [request("one")] } }] })
  expect(block.requires).toEqual(["flow.block", "load-model.pacing"])
  expect(block.workflows[0]!.program.program!.workflows["buy"]!.steps[0]!.controls).toMatchObject({ paceMinMs: 10_000 })
  expect(refusal({ load: closed("0ms") })).toContain("pace is from 1ms to 24h")
  expect(refusal({ steps: [request("one", { "x-capacitylab-load": { pace: "1s" } })] })).toContain("belongs to a loop")
})

test("потолок ниже темпа людей — совет", () => {
  const notes = (maxRate: number) => pauseNotes(Result.getOrThrow(read({ load: closed("1s", maxRate) })).workload)
  expect(notes(40)).toEqual([])
  expect(notes(5)[0]).toContain("40 users every 1s make 40 iterations/s, above maxRate 5")
})

test("обрыв и занятый слот", () => {
  const release = plan({ load: { runs: { p: { rps: 50, duration: "10m", drain: "0s", onBusy: "skip" } } } })
  expect(release.requires).toEqual(["load-model.busy-policy", "load-model.graceful-stop"])
  expect(release.workflows[0]).toMatchObject({ hardDrainSeconds: 0, arrivals: { kind: "open", onBusy: "skip" } })
  expect(engineDrainS(release)).toBe(0)
  expect(plan({ load: { runs: { p: { rps: 50, onBusy: "wait" } } } }).requires).toBeUndefined()
  expect(refusal({ load: { runs: { p: { rps: 50, drain: "2h" } } } })).toContain("drain is at most 1h")
  expect(refusal({ load: { ...closed("1s"), runs: { p: { users: 4, onBusy: "skip" } } } })).toContain("open model")
})

test("отчёт называет оборванные и длинные итерации", () => {
  const row = { workflow: "work", iterations: 200, duration_ms: { med: 1, p95: 1, p99: 1 } }
  expect(endLines({ iterations_cut: 3, workflows: [{ ...row, pace_missed: 190 }] })).toEqual([
    "3 iterations still ran when `drain` ended and were cut: neither an error nor a success",
    "work  190 of 200 iterations took longer than `pace`: the next one started at once",
  ])
  expect(endLines({ workflows: [row] })).toEqual([])
})
