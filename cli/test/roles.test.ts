import { afterAll, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { Result } from "effect"
import { readLoadFolder, formatLoadFolderRefusal } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"
import { rolesFolder } from "./roles-fixture.js"

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})
const folderOf = (options: Parameters<typeof rolesFolder>[0] = {}) => {
  const dir = rolesFolder(options)
  dirs.push(dir)
  return readLoadFolder(dir)
}
const refusal = (options: Parameters<typeof rolesFolder>[0]) => {
  const folder = folderOf(options)
  return Result.isFailure(folder) ? formatLoadFolderRefusal(folder.failure) : ""
}
const target = "https://shop.example.com"

test("setup and teardown compile to once-only entries; a background workflow gets its own workflow and rate", () => {
  const folder = folderOf()
  if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
  const compiled = compileExecutionSpec(folder.success, { target, rps: 20, durationSeconds: 60 })
  if (Result.isFailure(compiled)) throw new Error(compiled.failure)
  const { plan } = compiled.success
  expect(plan.setup).toMatchObject({ id: "seed", deploymentId: "target", program: { id: "seed" } })
  expect(plan.teardown).toMatchObject({ id: "cleanup", program: { id: "cleanup" } })
  // The load's rate is the mix workflows' alone; the background keeps its own 0.5 it/s.
  expect(plan.workflows.map((workflow) => [workflow.id, workflow.role, workflow.phases[0]!.startRateMilli])).toEqual([
    ["browse", "load", 20_000],
    ["refresh", "background", 500],
  ])
  expect(plan.workflows[1]).toMatchObject({
    phases: [{ id: "background", durationSeconds: 60, rateMilli: 500 }],
  })
  expect(compiled.success.workflows.map((workflow) => workflow.id)).toEqual(["browse"])
  expect(compiled.success).toMatchObject({
    setup: "seed",
    teardown: "cleanup",
    background: [{ id: "refresh", rate: 0.5 }],
  })
  const inputs = (plan.workflows[0]!.program as unknown as { inputs: Record<string, unknown> }).inputs
  expect(inputs["product"]).toEqual({ kind: "setup", from: "$steps.create.outputs.ids", pick: true })

  // A smoke runs one background iteration too; setup and teardown stay.
  const smoke = compileExecutionSpec(folder.success, { target, smoke: true })
  if (Result.isFailure(smoke)) throw new Error(smoke.failure)
  expect(smoke.success.plan.workflows[1]).toMatchObject({
    id: "refresh",
    role: "background",
    arrivals: { kind: "once" },
  })
  expect(smoke.success.plan.setup).toBeDefined()

  // The background has a limit of its own (here 15: 0.5 it/s × 30 s): it takes nothing from --max-vus.
  const explicit = compileExecutionSpec(folder.success, { target, rps: 20, maxVUs: 2500 })
  if (Result.isFailure(explicit)) throw new Error(explicit.failure)
  expect(explicit.success.plan.workflows.map((workflow) => workflow.maxInFlight)).toEqual([2500, 15])
  // Without --max-vus every workflow gets its own: 4 s of answers at the mix's rate, 30 s in the background.
  const auto = compileExecutionSpec(folder.success, { target, rps: 1000, durationSeconds: 60 })
  if (Result.isFailure(auto)) throw new Error(auto.failure)
  expect(auto.success.plan.workflows.map((workflow) => workflow.maxInFlight)).toEqual([4000, 15])
})

test("roles are checked: outside the mix, distinct, declared; a setup input reads a declared setup output", () => {
  expect(refusal({ mix: "{browse: 1, refresh: 1}" })).toContain("runs outside the mix; remove its weight")
  expect(
    refusal({
      roles: "  setup: seed\n  teardown: seed\n  background:\n    refresh: {rate: 0.5}\n    cleanup: {rate: 1}",
    }),
  ).toContain("has two roles")
  expect(
    refusal({
      roles: "  setup: nope\n  teardown: cleanup\n  background:\n    refresh: {rate: 0.5}\n    seed: {rate: 1}",
    }),
  ).toContain("is not a workflow of the document")
  expect(
    refusal({ roles: "  teardown: cleanup\n  background:\n    refresh: {rate: 0.5}\n    seed: {rate: 1}" }),
  ).toContain("A setup input needs x-capacitylab-load.setup")
  expect(
    refusal({
      inputs: `    browse:
      product: {kind: setup, from: "$steps.create.outputs.nope"}
    cleanup:
      ids: {kind: setup, from: "$steps.create.outputs.ids"}`,
    }),
  ).toContain("is not an output the setup workflow `seed` declares")
  // A setup input reads a whole output; a pointer belongs to where the input is used.
  expect(
    refusal({
      inputs: `    browse:
      product: {kind: setup, from: "$steps.create.outputs.ids#/0"}
    cleanup:
      ids: {kind: setup, from: "$steps.create.outputs.ids"}`,
    }),
  ).toContain("A setup input reads a whole output of the setup workflow")
  // Stop conditions cannot name a background workflow: its requests never reach them.
  const stop = folderOf({
    roles:
      "  setup: seed\n  teardown: cleanup\n  background:\n    refresh: {rate: 0.5}\n  stop:\n    when:\n      - errors: 5%\n        workflows: [refresh]",
  })
  expect(Result.isFailure(stop) ? formatLoadFolderRefusal(stop.failure) : "").toContain("refresh")
  // A workflow with neither a role nor a weight still needs its weight (and its unit).
  expect(refusal({ roles: "  setup: seed\n  teardown: cleanup" })).toContain("units/refresh")
})
