// Папка LOAD/ с шагами не по HTTP: `endpoints` и шаги — YAML-вставки, остальное одинаково у всех тестов протоколов.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { stepsOf } from "../../shared/requirements.js"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { compileExecutionSpec, type CompileSpecOptions } from "../spec.js"

export type WireParts = Readonly<{
  /** `cache: {url: "redis://127.0.0.1:6379"}` построчно. */
  endpoints: string
  /** Шаги workflow: YAML без отступа. */
  steps: string
  document?: string
  secrets?: readonly string[]
  inputs?: string
  data?: Readonly<Record<string, string>>
  /** Блок нагрузки самого workflow и модель, YAML в одну строку. */
  workflow?: string
  model?: string
}>
const indent = (text: string, by: number) =>
  text
    .trim()
    .split("\n")
    .map((line) => `${" ".repeat(by)}${line}`)
    .join("\n")

export function writeWireFolder(dir: string, parts: WireParts): void {
  const secrets = JSON.stringify(parts.secrets ?? [])
  const inputs = [...(parts.inputs ?? "").matchAll(/^(\w+):/gmu)].map(([, name]) => name)
  const data = Object.keys(parts.data ?? {})
  const manifest =
    data.length === 0 ? "" : `data: {${data.map((file) => `${file.split(".")[0]}: data/${file}`).join(", ")}}\n`
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "wire.example.com"\narazzo: "wire.arazzo.yaml"\nopenapi: {kind: "none"}\nsecrets: ${secrets}\n${manifest}---\nx\n`,
  )
  writeFileSync(
    join(dir, "wire.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: wire, version: "1"}
workflows:
  - workflowId: main
    summary: main
    inputs: {type: object, properties: {${inputs.map((name) => `${name}: {}`).join(", ")}}}
${parts.workflow === undefined ? "" : `    x-capacitylab-load: ${parts.workflow}\n`}    steps:
${indent(parts.steps, 6)}
x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model: ${parts.model ?? "{kind: open, nominalRate: 2}"}
  mix: {main: 1}
  objective: {kind: none}
  units: {main: {one: call, many: calls}}
  correlation: {loadRunIdHeader: x-capacitylab-load-run-id, profile: capacitylab_target_telemetry, traceContext: w3c}
  secrets: ${secrets}
  endpoints:
${indent(parts.endpoints, 4)}
${parts.inputs === undefined ? "" : `  inputs:\n    main:\n${indent(parts.inputs, 6)}\n`}${parts.document === undefined ? "" : indent(parts.document, 2)}
`,
  )
}
export function wireFolder(parts: WireParts) {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-wire-"))
  try {
    writeWireFolder(dir, parts)
    return readLoadFolder(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
export const wireRefusal = (parts: WireParts): string => {
  const read = wireFolder(parts)
  return Result.isFailure(read) ? formatLoadFolderRefusal(read.failure) : "accepted"
}
export const wirePlan = (parts: WireParts, options: CompileSpecOptions = {}) => {
  const read = wireFolder(parts)
  if (Result.isFailure(read)) throw new Error(formatLoadFolderRefusal(read.failure))
  return Result.getOrThrow(compileExecutionSpec(read.success, { rps: 2, durationSeconds: 10, ...options })).plan
}
/** Шаг плана по имени. */
export const wireStepOf = (plan: ReturnType<typeof wirePlan>, id: string) =>
  stepsOf(plan.workflows).find(({ stepId }) => stepId === id)!
