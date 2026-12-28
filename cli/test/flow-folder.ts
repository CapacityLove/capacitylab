// Папка LOAD/ с одним источником `shop` для тестов структуры сценария: шаги и блок x-capacitylab-load — обычные объекты.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"

type Fields = Readonly<Record<string, unknown>>
export type FlowParts = Readonly<{
  steps?: readonly Fields[]
  /** Поля workflow `buy` кроме шагов. */
  workflow?: Fields
  /** Ещё workflow: в смесь не входят. */
  others?: readonly Fields[]
  load?: Fields
  /** Имена sourceDescriptions. */
  sources?: readonly string[]
  /** Их адреса; без них — `./a.yaml`. */
  urls?: readonly string[]
  /** Таблицы data/<имя>.csv. */
  tables?: Readonly<Record<string, string>>
  secrets?: readonly string[]
}>

const dirs: string[] = []
export const removeFlowFolders = () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
}

/** Запрос `<метод> /<id>`; `extra` заменяет поля. */
export const request = (stepId: string, extra: Fields = {}, method = "get") => ({
  stepId,
  operationPath: `{$sourceDescriptions.shop.url}#/paths/~1${stepId}/${method}`,
  successCriteria: [{ condition: "$statusCode == 200" }],
  ...extra,
})
export const block = (stepId: string, steps: readonly Fields[], extra: Fields = {}, load: Fields = {}) => ({
  stepId,
  "x-capacitylab-load": { steps, ...load },
  ...extra,
})

export function flowFolder({
  steps = [request("home")],
  workflow = {},
  others = [],
  load = {},
  sources = ["shop"],
  urls = [],
  tables = {},
  secrets = [],
}: FlowParts) {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-flow-"))
  dirs.push(dir)
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi: {kind: "none"}\ndata: ${JSON.stringify(Object.fromEntries(Object.keys(tables).map((name) => [name, `data/${name}.csv`])))}\nsecrets: ${JSON.stringify(secrets)}\n---\nx\n`,
  )
  for (const [name, text] of Object.entries(tables)) {
    mkdirSync(join(dir, "data"), { recursive: true })
    writeFileSync(join(dir, "data", `${name}.csv`), text)
  }
  const document = {
    arazzo: "1.1.0",
    info: { title: "shop", version: "1" },
    sourceDescriptions: sources.map((name, index) => ({ name, url: urls[index] ?? "./a.yaml", type: "openapi" })),
    workflows: [{ workflowId: "buy", summary: "buy", ...workflow, steps }, ...others],
    "x-capacitylab-load": {
      schema: "capacitylab.workload-arazzo/1",
      model: { kind: "open", nominalRate: 2 },
      mix: { buy: 1 },
      objective: { kind: "none" },
      units: { buy: { one: "order", many: "orders" } },
      correlation: {
        loadRunIdHeader: "x-capacitylab-load-run-id",
        profile: "capacitylab_target_telemetry",
        traceContext: "w3c",
      },
      ...load,
    },
  }
  writeFileSync(join(dir, "shop.arazzo.yaml"), JSON.stringify(document, undefined, 2))
  return readLoadFolder(dir)
}

/** Отказ `check` или "accepted". */
export const flowRefusal = (parts: FlowParts): string => {
  const read = flowFolder(parts)
  return Result.isFailure(read) ? formatLoadFolderRefusal(read.failure) : "accepted"
}
export const flowPlan = (parts: FlowParts) => {
  const read = flowFolder(parts)
  if (Result.isFailure(read)) throw new Error(formatLoadFolderRefusal(read.failure))
  return Result.getOrThrow(
    compileExecutionSpec(read.success, {
      targets: Object.fromEntries((parts.sources ?? ["shop"]).map((name) => [name, `https://${name}.example.com`])),
      rps: 2,
      durationSeconds: 60,
    }),
  ).plan
}
/** Узлы `buy` в плане. */
export const flowNodes = (parts: FlowParts) => {
  const { program } = flowPlan(parts).workflows[0]!.program
  return program === undefined ? undefined : program.workflows[program.entry]!.steps
}
