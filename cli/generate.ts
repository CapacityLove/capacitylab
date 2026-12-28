// Порождение LOAD/ из кода (authoring.code-dsl): типы проверены, файл исполнен один раз, папка записана целиком.
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { createHash } from "node:crypto"
import { Effect, Result, Schema } from "effect"
import { Document, isMap, isSeq, parseDocument } from "yaml"
import type { Scenario, Workflow } from "../sdk/load/index.js"
// @ts-expect-error здесь нужен текст модуля, а TypeScript видит сам модуль
import SDK from "../sdk/load/index.ts" with { type: "text" }
// @ts-expect-error то же
import SCHEMA from "../sdk/load/schema.d.ts" with { type: "text" }
import { ARAZZO_FILE, csvCell, SCHEMA_LINE, yamlText } from "./import/emit.js"
import { formatLoadFolderRefusal, readLoadFolder } from "./folder.js"

const PACKAGE = "@capacitylab/load"
/** Столько шагов в одном workflow; дальше порождение начинает следующий. */
const STEPS_MAX = 64

type Fields = Record<string, unknown>
export class GenerateError extends Schema.TaggedError<GenerateError>()("GenerateError", {
  message: Schema.String,
}) {}
const refuse = (message: string): never => {
  throw new GenerateError({ message })
}

/** `tsc` проекта: рядом с файлом и выше. */
function compilerFor(file: string): string | undefined {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const path = join(dir, "node_modules/.bin/tsc")
    if (existsSync(path)) return path
    if (dirname(dir) === dir) return undefined
  }
}

/** Ошибки типов файла против пакета этого CLI, или undefined: проверять нечем. */
export async function typeErrors(file: string): Promise<string | undefined> {
  const compiler = compilerFor(file)
  if (compiler === undefined) return undefined
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-types-"))
  try {
    writeFileSync(join(dir, "index.ts"), String(SDK))
    writeFileSync(join(dir, "schema.d.ts"), String(SCHEMA))
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          target: "es2024",
          lib: ["es2024"],
          module: "esnext",
          moduleResolution: "bundler",
          allowImportingTsExtensions: true,
          types: [],
          paths: { [PACKAGE]: [join(dir, "index.ts")] },
        },
        files: [file],
      }),
    )
    const child = Bun.spawn([compiler, "-p", join(dir, "tsconfig.json"), "--pretty", "false"], {
      cwd: dirname(file),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return code === 0 ? "" : (out + err).trim()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Пока файл исполняется, часы и случай отвечают ошибкой: папка обязана повторяться. */
async function withoutChance<A>(body: () => Promise<A>): Promise<A> {
  const forbid = (name: string) => () =>
    refuse(
      `${name} gives another folder every time. Write the value itself, or use an input of the scenario that changes during the run (kind: generated)`,
    )
  const RealDate = Date
  const real = { random: Math.random, uuid: crypto.randomUUID, values: crypto.getRandomValues, now: performance.now }
  const Fixed = new Proxy(RealDate, {
    construct: (target, args: unknown[]) =>
      args.length === 0 ? forbid("new Date()")() : new target(...(args as [number])),
    apply: forbid("Date()"),
    get: (target, key) => (key === "now" ? forbid("Date.now()") : Reflect.get(target, key)),
  })
  try {
    globalThis.Date = Fixed
    Math.random = forbid("Math.random()")
    crypto.randomUUID = forbid("crypto.randomUUID()")
    crypto.getRandomValues = forbid("crypto.getRandomValues()")
    performance.now = forbid("performance.now()")
    return await body()
  } finally {
    globalThis.Date = RealDate
    Math.random = real.random
    crypto.randomUUID = real.uuid
    crypto.getRandomValues = real.values
    performance.now = real.now
  }
}

type Sdk = typeof import("../sdk/load/index.js")
/** Пакет этого CLI под именем, по которому его зовёт файл пользователя: ставить его не нужно. */
async function sdkOf(): Promise<Sdk> {
  Bun.plugin({
    name: PACKAGE,
    setup: (build) => void build.module(PACKAGE, () => ({ contents: String(SDK), loader: "ts" })),
  })
  return (await import(PACKAGE as string)) as Sdk
}

/** Исполняет файл в этом же Bun и берёт его `export default`. */
async function scenarioOf(sdk: Sdk, file: string): Promise<Scenario> {
  const { default: value } = (await withoutChance(() => import(pathToFileURL(file).href))) as { default?: unknown }
  return value instanceof sdk.Scenario
    ? value
    : refuse(`${basename(file)} exports no scenario: end it with \`export default load({…}, […])\``)
}

type Placed = Readonly<{ document: Fields; at?: string }>
type Flow = Readonly<{ document: Fields; at?: string; steps: readonly Placed[]; inputs: Fields; from: string }>

/** Workflow файла; длиннее 64 шагов — несколько, с тем же весом и теми же входами. */
function flowsOf(sdk: Sdk, { id, summary, description, inputs, steps, at }: Workflow, source: string): readonly Flow[] {
  if (steps.length === 0) refuse(`The workflow \`${id}\` has no steps`)
  const placed = steps.map((step): Placed => {
    if (!(step instanceof sdk.StepNode))
      return refuse(`A step of \`${id}\` is not finished: call .get(), .post() or another method on step(…)`)
    const document = sdk.resolved(step.document) as Fields
    const path = document["operationPath"]
    return {
      document: {
        ...document,
        ...(typeof path === "string"
          ? { operationPath: path.replace("{$sourceDescriptions..url}", `{$sourceDescriptions.${source}.url}`) }
          : {}),
      },
      ...(step.at === undefined ? {} : { at: step.at }),
    }
  })
  const documents = Object.entries(inputs)
  const schema = Object.fromEntries(documents.map(([name, { type }]) => [name, { type }]))
  return Array.from({ length: Math.ceil(placed.length / STEPS_MAX) }, (_, index) => {
    const part = placed.slice(index * STEPS_MAX, (index + 1) * STEPS_MAX)
    return {
      document: {
        workflowId: index === 0 ? id : `${id}_${index + 1}`,
        ...(summary === undefined ? {} : { summary }),
        ...(description === undefined ? {} : { description }),
        ...(documents.length === 0 ? {} : { inputs: { type: "object", properties: schema } }),
      },
      steps: part,
      inputs: Object.fromEntries(documents.map(([name, { document }]) => [name, sdk.resolved(document)])),
      from: id,
      ...(at === undefined ? {} : { at }),
    }
  })
}

type Rows = readonly Readonly<Record<string, string | number | boolean>>[]
const isRows = (value: unknown): value is Rows => Array.isArray(value)
function csvOf(name: string, rows: Rows): string {
  if (rows.length === 0) refuse(`The table \`${name}\` has no rows`)
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))]
  return [columns, ...rows.map((row) => columns.map((column) => String(row[column] ?? "")))]
    .map((cells) => `${cells.map(csvCell).join(",")}\n`)
    .join("")
}

/** Файлы папки: README.md, сценарий и таблицы, записанные в самом коде. */
function generatedFiles(
  sdk: Sdk,
  scenario: Scenario,
  file: string,
  out: string,
): Readonly<{ files: Readonly<Record<string, string>>; split: readonly string[] }> {
  const {
    target,
    title,
    readme,
    origins = ["target"],
    data = {},
    mix,
    model,
    objective,
    units,
    ...block
  } = scenario.settings
  const place = (at: string | undefined) => {
    const [, path, line] = /^(?:file:\/\/)?(.*):(\d+)$/u.exec(at ?? "") ?? []
    if (path === undefined) return undefined
    const name = relative(dirname(file), realOf(path)).split(sep).join("/")
    return name.startsWith("..") ? undefined : ` ${name}:${line}`
  }
  const flows = scenario.workflows.flatMap((flow) => flowsOf(sdk, flow, origins[0] ?? "target"))
  const inputs = Object.fromEntries(
    flows.flatMap((flow) =>
      Object.keys(flow.inputs).length === 0 ? [] : [[String(flow.document["workflowId"]), flow.inputs]],
    ),
  )
  const secrets = [
    ...new Set([
      ...flows.flatMap((flow) =>
        Object.values(flow.inputs).flatMap((input) => {
          const { kind, name } = input as Fields
          return kind === "secret" ? [String(name)] : []
        }),
      ),
      ...((block.secrets ?? []) as readonly string[]),
    ]),
  ]
  const each = <A>(value: (flow: Flow) => A | undefined) =>
    Object.fromEntries(
      flows.flatMap((flow) => {
        const found = value(flow)
        return found === undefined ? [] : [[String(flow.document["workflowId"]), found] as const]
      }),
    )
  const root = {
    arazzo: "1.1.0",
    info: { title: title ?? target, version: "1" },
    sourceDescriptions: origins.map((name) => ({
      name,
      url: name === "target" ? "./openapi.yaml" : `./${name}-openapi.yaml`,
      type: "openapi",
    })),
    workflows: flows.map(({ document, steps }) => ({ ...document, steps: steps.map((step) => step.document) })),
    "x-capacitylab-load": {
      schema: "capacitylab.workload-arazzo/1",
      model: model ?? { kind: "open", nominalRate: 1 },
      mix: { ...each(({ from }) => mix[from]), ...unknownOf(mix, scenario) },
      objective: objective ?? { kind: "none" },
      units: each(({ from }) => (units as Fields | undefined)?.[from] ?? { one: from, many: from }),
      ...(Object.keys(inputs).length === 0 ? {} : { inputs }),
      ...(secrets.length === 0 ? {} : { secrets }),
      ...(sdk.resolved({ ...block, secrets: undefined }) as Fields),
      correlation: {
        loadRunIdHeader: "x-capacitylab-load-run-id",
        profile: "capacitylab_target_telemetry",
        traceContext: "w3c",
      },
    },
  }
  // Место каждого сценария и шага — комментарием: по нему `check` называет строку кода.
  const document = parseDocument(yamlText(root))
  const nodes = document.getIn(["workflows"], true)
  const comment = (node: unknown, at: string | undefined) => {
    const text = place(at)
    if (isMap(node) && text !== undefined) node.commentBefore = text
  }
  if (isSeq(nodes))
    nodes.items.forEach((node, index) => {
      comment(node, flows[index]!.at)
      const steps = isMap(node) ? node.get("steps", true) : undefined
      if (isSeq(steps)) steps.items.forEach((step, at) => comment(step, flows[index]!.steps[at]!.at))
    })
  const tables = Object.entries(data).flatMap(([name, value]) => (isRows(value) ? [[name, value] as const] : []))
  const front = {
    capacitylab: "load-folder/1",
    application: target,
    arazzo: ARAZZO_FILE,
    openapi: { kind: "none" },
    ...(Object.keys(data).length === 0
      ? {}
      : {
          data: Object.fromEntries(
            Object.entries(data).map(([name, value]) => [name, isRows(value) ? `data/${name}.csv` : value]),
          ),
        }),
    secrets,
    generatedFrom: {
      file: relative(resolve(out), file).split(sep).join("/"),
      sha256: sha256Of(readFileSync(file)),
    },
  }
  return {
    files: {
      "README.md": `---\n${yamlText(front)}---\n\n${readme ?? `Generated from \`${basename(file)}\`: change it there and run \`capacitylab-load generate\` again.`}\n`,
      [ARAZZO_FILE]: SCHEMA_LINE + printed(document),
      ...Object.fromEntries(tables.map(([name, rows]) => [`data/${name}.csv`, csvOf(name, rows)])),
    },
    split: [...new Set(flows.filter((flow) => flow.document["workflowId"] !== flow.from).map(({ from }) => from))],
  }
}
/** Веса без сценария остаются: о них скажет `check`. */
const unknownOf = (mix: Readonly<Record<string, number>>, { workflows }: Scenario) =>
  Object.fromEntries(Object.entries(mix).filter(([name]) => !workflows.some(({ id }) => id === name)))
const printed = (document: Document.Parsed) => document.toString({ lineWidth: 0 })
const realOf = (path: string) => (existsSync(path) ? realpathSync(path) : path)
const sha256Of = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex")

/** Папка рядом, проверка как у `check`, замена разом. `data/` и прочее, что в ней уже есть, остаётся. */
export function writeGenerated(out: string, files: Readonly<Record<string, string>>, force: boolean): void {
  const dir = resolve(out)
  const readme = join(dir, "README.md")
  if (existsSync(dir) && !force && !(existsSync(readme) && /^generatedFrom:/mu.test(readFileSync(readme, "utf8"))))
    refuse(`${out} is not a generated folder: choose another --out, or replace its README.md and scenario with --force`)
  mkdirSync(dirname(dir), { recursive: true })
  // Рядом и на той же глубине: путь `generatedFrom` верен и здесь.
  const temporary = join(dirname(dir), `.${basename(dir)}.generate-${process.pid}`)
  const before = `${temporary}.before`
  rmSync(temporary, { recursive: true, force: true })
  try {
    if (existsSync(dir)) cpSync(dir, temporary, { recursive: true })
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(temporary, path)), { recursive: true })
      writeFileSync(join(temporary, path), content)
    }
    const read = readLoadFolder(temporary)
    // Программы и адреса папки порождение не запускает: их разрешает `check --allow-commands`.
    if (Result.isFailure(read) && read.failure.code !== "commands_not_allowed")
      refuse(formatLoadFolderRefusal(read.failure))
    if (existsSync(dir)) renameSync(dir, before)
    try {
      renameSync(temporary, dir)
    } catch (error) {
      if (existsSync(before)) renameSync(before, dir)
      throw error
    }
    rmSync(before, { recursive: true, force: true })
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

/** Папка порождена, а код с тех пор другой; undefined — всё сходится или папка написана руками. */
export function staleWarning(dir: string, from: Readonly<{ file: string; sha256: string }> | undefined) {
  if (from === undefined) return undefined
  const path = resolve(dir, from.file)
  const again = `run \`capacitylab-load generate ${from.file} --out ${basename(resolve(dir))}\` next to it`
  if (!existsSync(path))
    return `The folder was generated from ${from.file}, which is not there: change that file, not the folder`
  return sha256Of(readFileSync(path)) === from.sha256
    ? undefined
    : `${from.file} changed after the folder was generated from it: ${again}`
}

export const generate = (file: string, out: string) =>
  Effect.tryPromise({
    try: async () => {
      const sdk = await sdkOf()
      return generatedFiles(sdk, await scenarioOf(sdk, file), file, out)
    },
    catch: (error) =>
      error instanceof GenerateError
        ? error
        : new GenerateError({
            message: `${file} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
          }),
  })
