// Помощники сценария: блок `helpers`, `requires`, отказы и строки отчёта.
import { afterAll, expect, test } from "bun:test"
import { helperLines, outcomeLines, warningLines } from "../../shared/analysis/run-notes.js"
import { requirementsOf } from "../../shared/requirements.js"
import { Result } from "effect"
import { formatLoadFolderRefusal } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"
import { flowFolder, removeFlowFolders, request, type FlowParts } from "./flow-folder.js"

afterAll(removeFlowFolders)

const sign = { ...request("sign"), operationPath: "{$sourceDescriptions.signer.url}#/paths/~1sign/get" }
const shop = (parts: FlowParts = {}): FlowParts => ({
  sources: ["shop", "signer"],
  steps: [sign, request("home")],
  load: { helpers: { signer: { concurrency: 8 } } },
  ...parts,
})
const compiled = (parts: FlowParts) => {
  const read = flowFolder(parts)
  if (Result.isFailure(read)) return formatLoadFolderRefusal(read.failure)
  const plan = compileExecutionSpec(read.success, {
    targets: { shop: "https://shop.example.com", signer: "https://signer.example.com" },
    rps: 2,
    durationSeconds: 60,
  })
  return Result.isFailure(plan) ? JSON.stringify(plan.failure) : plan.success.plan
}

test("помощник в плане, его шаг — вне итогов", () => {
  const plan = compiled(shop())
  if (typeof plan === "string") throw new Error(plan)
  expect(plan.helpers).toEqual({ signer: { concurrency: 8 } })
  expect(plan.workflows[0]!.program.steps.map((step) => ("measure" in step ? step.measure : undefined))).toEqual([
    "off",
    undefined,
  ])
  expect([...requirementsOf(plan).keys()]).toContain("scripting.helper-step")
})

test("отказы: нет такого источника, никто не ходит, мерить нечего, условие на шаг помощника", () => {
  expect(compiled(shop({ load: { helpers: { other: {} } } }))).toContain("`other` is no sourceDescription")
  expect(compiled(shop({ steps: [request("home")] }))).toContain("No step asks the helper `signer`")
  expect(compiled(shop({ steps: [sign] }))).toContain("or asks a helper")
  expect(
    compiled(shop({ load: { helpers: { signer: {} }, stop: { p95: { operations: ["sign"], max: "1s" } } } })),
  ).toBeString()
  expect(compiled(shop({ load: { helpers: { signer: { concurrency: 1001 } } } }))).toBeString()
})

test("строки отчёта", () => {
  const triple = { med: 200, p95: 210, p99: 220 }
  expect(
    helperLines({ helpers: [{ name: "signer", requests: 1200, failed: 3, latency_ms: triple, busy_share: 0.954 }] }),
  ).toEqual(["signer  1 200 requests · 3 failed · 200 ms median, 210 ms p95 · busy 95 %"])
  expect(warningLines({ warnings: [{ code: "helper_busy", workflow: "signer", count: 95 }] })[0]).toContain(
    "held up by the helper",
  )
  const outcomes = { completed: 1, failed: 0, refused: 0, interrupted: 0, helper_failed: 2 }
  expect(outcomeLines({ workflows: [{ workflow: "buy", outcomes }] } as never)[0]).toContain("2 failed by a helper")
})
