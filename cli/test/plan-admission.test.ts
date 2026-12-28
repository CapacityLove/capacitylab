// `check` и `compile` отказывают тому же плану, что сервис, и тем же кодом (#769): одна схема и один допуск.
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result, Schema } from "effect"
import { readLoadFolder } from "../folder.js"
import { compileExecutionSpec, planRefusals, type CompileSpecOptions } from "../spec.js"
import { LoadPlan } from "../../shared/load-plan.js"

const step = (index: number) => `      - stepId: s${index}
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1a${index}/get"
        successCriteria: [{ condition: "$statusCode == 200" }]`

function folderOf(steps: number, runs = "") {
  const dir = join(mkdtempSync(join(tmpdir(), "capacitylab-admission-")), "LOAD")
  mkdirSync(dir)
  writeFileSync(
    join(dir, "README.md"),
    `---
capacitylab: "load-folder/1"
application: "shop.example.com"
arazzo: "scenario.arazzo.yaml"
openapi: { kind: "none" }
secrets: []
---
`,
  )
  writeFileSync(
    join(dir, "scenario.arazzo.yaml"),
    `arazzo: "1.1.0"
info: { title: "Shop", version: "1" }
sourceDescriptions:
  - { name: "target", url: "https://shop.example.com", type: "openapi" }
workflows:
  - workflowId: "main"
    summary: "main"
    steps:
${Array.from({ length: steps }, (_, index) => step(index)).join("\n")}
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  model: { kind: "open", nominalRate: 1 }
  mix: { main: 1 }
  objective: { kind: "none" }
${runs}  units: { main: { one: "iteration", many: "iterations" } }
  correlation: { profile: "capacitylab_target_telemetry", traceContext: "w3c", loadRunIdHeader: "x-capacitylab-load-run-id" }
`,
  )
  return readLoadFolder(dir)
}

function refusal(steps: number, options: CompileSpecOptions): string | undefined {
  const folder = folderOf(steps)
  if (Result.isFailure(folder)) return JSON.stringify(folder.failure)
  const compiled = compileExecutionSpec(folder.success, { target: "https://shop.example.com", ...options })
  return Result.isFailure(compiled) ? compiled.failure : undefined
}

test("65 шагов: отказывает уже проверка папки, 64 проходят", () => {
  expect(refusal(64, { rps: 1, durationSeconds: 30 })).toBeUndefined()
  expect(refusal(65, { rps: 1, durationSeconds: 30 })).toContain("64")
})

test("65 ступеней: invalid_request, как у сервиса", () => {
  const stages = (count: number) => Array.from({ length: count }, () => ({ targetRps: 1, durationSeconds: 10 }))
  expect(refusal(1, { stages: stages(64) })).toBeUndefined()
  expect(refusal(1, { stages: stages(65) })).toStartWith("invalid_request")
})

test("90 000 с: invalid_request, как у сервиса", () => {
  expect(refusal(1, { rps: 1, durationSeconds: 86_400 })).toBeUndefined()
  expect(refusal(1, { rps: 1, durationSeconds: 90_000 })).toStartWith("invalid_request")
})

test("схема плана не пускает то, что раньше отказывало только на машине", () => {
  const folder = Result.getOrThrow(folderOf(1))
  const { plan } = Result.getOrThrow(
    compileExecutionSpec(folder, { target: "https://shop.example.com", rps: 1, durationSeconds: 30 }),
  )
  const withStep = (over: object) => {
    const workflow = plan.workflows[0]!
    const program = { ...workflow.program, steps: [{ ...workflow.program.steps[0]!, ...over }] }
    return Result.isSuccess(
      Schema.decodeUnknownResult(LoadPlan, { onExcessProperty: "error" })({
        ...plan,
        workflows: [{ ...workflow, program }],
      }),
    )
  }
  expect(withStep({})).toBe(true)
  expect(withStep({ websocket: { messages: [] } })).toBe(false)
  expect(withStep({ parameters: [{ in: "nowhere", name: "q", value: "1" }] })).toBe(false)
  expect(withStep({ unknown: 1 })).toBe(false)
})

test("check прогоняет через допуск smoke и каждый профиль", () => {
  const folder = Result.getOrThrow(
    folderOf(
      1,
      `  runs:
    fine: { rps: 10, duration: 60s }
    heavy: { rps: 20000, duration: 60s }
`,
    ),
  )
  const refused = planRefusals(folder)
  expect(refused).toHaveLength(1)
  expect(refused[0]).toStartWith("profile heavy: engine_rate_over_limit:")
})
