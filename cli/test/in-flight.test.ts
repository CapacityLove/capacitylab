import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { admitPlan } from "../../shared/admission.js"
import { engineLoadOf } from "../../shared/engine-load.js"
import { rescaleConstantPlan } from "../../shared/open-plan.js"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { parseSlo } from "../search.js"
import { type CompileSpecOptions, compileExecutionSpec } from "../spec.js"
import { roomsFolder } from "./rooms-fixture.js"

// #765: the iterations in flight have one owner — rate × (the workflow's own pauses and holds + a slack) × room size.
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const t = "{$sourceDescriptions.target.url}"
const ok = `successCriteria: [{condition: "$statusCode == 200"}]`
const get = (id: string, pause = "") => `
      - stepId: "${id}"
        operationPath: "${t}#/paths/~1${id}/get"
        ${ok}${pause === "" ? "" : `\n        x-capacitylab-client: {pause: {after: "${pause}"}}`}`
const socket = (hold: string, pause = "") => `
      - stepId: "chat"
        operationPath: "${t}#/paths/~1ws/get"
        successCriteria: [{condition: "$statusCode == 101"}]
        x-capacitylab-websocket: {messages: [{hold: "${hold}"}]}${
          pause === "" ? "" : `\n        x-capacitylab-client: {pause: {after: "${pause}"}}`
        }`

function folderOf(workflows: Readonly<Record<string, { weight: number; steps: string }>>): string {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-in-flight-"))
  dirs.push(dir)
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi:\n  kind: "none"\nsecrets: []\n---\nFixture.\n`,
  )
  const ids = Object.keys(workflows)
  writeFileSync(
    join(dir, "shop.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: "Shop", version: "1"}
sourceDescriptions:
  - {name: "target", url: "./openapi.yaml", type: "openapi"}
workflows:${ids.map((id) => `\n  - workflowId: "${id}"\n    summary: "${id}"\n    steps:${workflows[id]!.steps}`).join("")}
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  model: {kind: open, nominalRate: 5}
  mix: {${ids.map((id) => `${id}: ${workflows[id]!.weight}`).join(", ")}}
  objective: {kind: none}
  units: {${ids.map((id) => `${id}: {one: "visit", many: "visits"}`).join(", ")}}
  correlation: {loadRunIdHeader: "x-capacitylab-load-run-id", profile: "capacitylab_target_telemetry", traceContext: "w3c"}
`,
  )
  return dir
}

const compile = (dir: string, options: Omit<CompileSpecOptions, "target">) => {
  const folder = readLoadFolder(dir)
  if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
  const compiled = compileExecutionSpec(folder.success, { target: "https://shop.example.com", ...options })
  if (Result.isFailure(compiled)) throw new Error(compiled.failure)
  return compiled.success
}
const inFlight = (dir: string, options: Omit<CompileSpecOptions, "target">) =>
  Object.fromEntries(compile(dir, options).plan.workflows.map((workflow) => [workflow.id, workflow.maxInFlight]))

describe("iterations in flight", () => {
  test("a pause between two GETs holds the iteration: 30 it/s × 10 s", () => {
    const dir = folderOf({ visit: { weight: 1, steps: get("cart", "10s") + get("pay") } })
    expect(inFlight(dir, { rps: 30, durationSeconds: 20 })).toEqual({ visit: 30 * (10 + 4) })
  })

  test("a session's hold and pause are both in the plan itself: the offline run needs nothing from the service", () => {
    const dir = folderOf({ chat: { weight: 1, steps: socket("1s", "10s") } })
    expect(inFlight(dir, { rps: 30, durationSeconds: 20 })).toEqual({ chat: 30 * (1 + 10 + 4) })
  })

  test("a workflow pays for its own hold: 1% of 600 s sessions leaves 99% of plain GETs as they are", () => {
    const dir = folderOf({
      chat: { weight: 1, steps: socket("600s") },
      browse: { weight: 99, steps: get("home") },
    })
    const { plan } = compile(dir, { rps: 100, durationSeconds: 60 })
    expect(engineLoadOf(plan).load.sessions).toBe(600)
    expect(plan.workflows.map((workflow) => [workflow.id, workflow.maxInFlight])).toEqual([
      ["chat", 604],
      ["browse", 396],
    ])
  })

  test("a program step at a new rate keeps the room size", () => {
    const dir = roomsFolder()
    dirs.push(dir)
    const at = (rps: number) => compile(dir, { rps, durationSeconds: 600 })
    const template = at(0.02)
    const mix = Object.fromEntries(template.workflows.map((workflow) => [workflow.id, workflow.weight]))
    expect(rescaleConstantPlan(template.plan, 0.05, mix)).toEqual(at(0.05).plan)
  })

  test("a search of rooms holds `to` rooms in play", () => {
    const dir = roomsFolder()
    dirs.push(dir)
    const { plan } = compile(dir, {
      search: { fromRps: 2, toRps: 16, holdMinSeconds: 20, holdMaxSeconds: 120, precision: 0.1, holdDefaulted: true },
      slo: Result.getOrThrow(parseSlo("reply_p95<800ms,errors<5%")),
    })
    expect(plan.workflows[0]!.maxInFlight).toBe(16 * 10)
  })

  test("--max-vus stays what the user gave: split by weight, in all exactly the given number", () => {
    const dir = folderOf({ chat: { weight: 1, steps: socket("600s") }, browse: { weight: 3, steps: get("home") } })
    expect(inFlight(dir, { rps: 100, durationSeconds: 60, maxVUs: 400 })).toEqual({ chat: 101, browse: 299 })
  })
})

test("a room on a pause is in flight with every member, as the engine counts it", () => {
  const dir = roomsFolder((arazzo) => arazzo)
  dirs.push(dir)
  const { plan } = compile(dir, { rps: 1, durationSeconds: 20 })
  const [room] = plan.workflows
  const paused = {
    ...room!,
    program: {
      ...room!.program,
      program: undefined,
      steps: [{ stepId: "wait", operationId: "op", client: { pause: { afterMinMs: 10_000, afterMaxMs: 10_000 } } }],
    },
  }
  expect(engineLoadOf({ ...plan, workflows: [paused] } as unknown as typeof plan).inFlight).toBe(100)
})

describe("connections of a key with a static egress IP", () => {
  const admitted = (dir: string, options: Omit<CompileSpecOptions, "target">) => {
    const result = admitPlan(compile(dir, options).plan, { staticEgress: true })
    return Result.isFailure(result) ? result.failure.code : "admitted"
  }

  test("an iteration keeps its connection through a pause: 60 it/s × (10 s + 4 s) is 840 of 1,000", () => {
    const dir = folderOf({ visit: { weight: 1, steps: get("cart", "10s") + get("pay") } })
    expect(admitted(dir, { rps: 60, durationSeconds: 20 })).toBe("admitted")
    expect(admitted(dir, { rps: 100, durationSeconds: 20 })).toBe("static_egress_capacity")
  })

  test("a session counts once: 10/s × (10 s hold + 50 s pause) is 600 sessions and 40 more in flight", () => {
    const dir = folderOf({ chat: { weight: 1, steps: socket("10s", "50s") } })
    expect(admitted(dir, { rps: 10, durationSeconds: 20 })).toBe("admitted")
    expect(admitted(dir, { rps: 17, durationSeconds: 20 })).toBe("static_egress_capacity")
  })

  test("a WebSocket session beside HTTP steps keeps two connections: 10/s × 60 s is 600 sessions and 640 in flight", () => {
    const dir = folderOf({ chat: { weight: 1, steps: get("login") + socket("60s") } })
    expect(admitted(dir, { rps: 5, durationSeconds: 20 })).toBe("admitted")
    expect(admitted(dir, { rps: 10, durationSeconds: 20 })).toBe("static_egress_capacity")
  })

  test("an explicit --max-vus is taken whole: 1,001 plain iterations are refused", () => {
    const dir = folderOf({ visit: { weight: 1, steps: get("home") } })
    expect(admitted(dir, { rps: 20, durationSeconds: 20, maxVUs: 1000 })).toBe("admitted")
    expect(admitted(dir, { rps: 20, durationSeconds: 20, maxVUs: 1001 })).toBe("static_egress_capacity")
  })
})
