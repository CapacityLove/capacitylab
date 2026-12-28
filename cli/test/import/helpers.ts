// Общее тестов импорта: представление, собранное руками, проходит все проходы и ложится на диск.
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parse } from "yaml"
import { innerSteps } from "../../arazzo/disabled.js"
import { capabilityTable, type CapabilityTable } from "../../import/capabilities.js"
import { NO_FORMAT_OPTIONS, type FormatName, type FormatOptions, type SourceFile } from "../../import/format.js"
import { formats } from "../../import/formats.js"
import { fieldsOf, get, listOf } from "../../import/limits.js"
import { emptyPlan, literal, type Node, type Plan, type Request } from "../../import/model.js"
import { finishPlan, runImport, type Imported } from "../../import/pipeline.js"
import { Reporter, type ReportItem } from "../../import/report.js"
import { Secrets } from "../../import/secrets.js"
import { writeFolder, type Checked } from "../../import/write.js"

export const at = { file: "hand", pointer: "" }
export const SERVER = "https://shop.example.com"

export const request = (fields: Partial<Request> = {}): Request => ({
  _tag: "Request",
  name: "GET /",
  method: "GET",
  server: SERVER,
  path: literal("/"),
  query: [],
  headers: [],
  cookies: [],
  checks: [],
  extracts: [],
  expect: [200],
  origin: at,
  ...fields,
})

export const plan = (nodes: readonly Node[], fields: Partial<Plan> = {}): Plan => ({
  ...emptyPlan("hand-made"),
  scenarios: [{ name: "buy", weight: 1, nodes, origin: at }],
  ...fields,
})

export const temporary = () => mkdtempSync(join(tmpdir(), "import-"))

export type Written = Imported &
  Readonly<{ dir: string; checked: Checked; document: unknown; items: readonly ReportItem[] }>

function written(imported: Imported): Written {
  const dir = join(temporary(), "LOAD")
  const checked = writeFolder(dir, imported.files, "new")
  return {
    ...imported,
    dir,
    checked,
    document: parse(String(imported.files["scenario.arazzo.yaml"])),
    items: imported.report.items,
  }
}

export const importPlan = (source: Plan, table: CapabilityTable = capabilityTable): Written =>
  written(
    finishPlan(source, {
      table,
      filter: { hosts: [], include: [], exclude: [], withStatic: false },
      keepUserAgent: false,
      replacements: [],
      recording: false,
      grouping: NO_FORMAT_OPTIONS,
      source: { format: "hand", files: [{ name: "hand", sha256: "0".repeat(64), bytes: 1 }] },
      report: new Reporter(),
      secrets: new Secrets(),
    }),
  )

export const sourceFile = (name: string, content: string | Uint8Array): SourceFile => {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content
  return { name, bytes, text: new TextDecoder().decode(bytes) }
}

export type SourceOptions = Partial<
  FormatOptions & {
    neighbours: Readonly<Record<string, string | Uint8Array>>
    hosts: readonly string[]
    exclude: readonly string[]
    replace: readonly Readonly<{ value: string; table: string; column: string }>[]
    keepUserAgent: boolean
  }
>

/** Импорт текста одного формата с соседними файлами из памяти. */
export function importText(
  format: FormatName,
  files: Readonly<Record<string, string | Uint8Array>>,
  options: SourceOptions = {},
): Written {
  const { neighbours = {}, hosts = [], exclude = [], replace = [], keepUserAgent = false, ...own } = options
  return written(
    runImport(
      Object.entries(files).map(([name, content]) => ({
        file: sourceFile(name, content),
        format,
        neighbours: {
          read: (reference) => {
            const found = neighbours[reference.replace(/^\.\//u, "")]
            return found === undefined ? undefined : sourceFile(reference, found).bytes
          },
        },
      })),
      {
        formats,
        table: capabilityTable,
        format: { ...NO_FORMAT_OPTIONS, ...own },
        filter: { hosts, include: [], exclude, withStatic: false },
        keepUserAgent,
        replacements: replace,
      },
    ),
  )
}

/** Шаги workflow записанного документа. */
export const stepsOf = (document: unknown, workflow = 0) =>
  listOf(get(document, "workflows", workflow, "steps")).map(fieldsOf)
/** Шаги с запросом вместе с теми, что внутри блоков. */
export const requestStepsOf = (document: unknown, workflow = 0) =>
  stepsOf(document, workflow)
    .flatMap((step) => [step, ...innerSteps(step).map(fieldsOf)])
    .filter((step) => step["operationPath"] !== undefined)
export const codes = (items: readonly ReportItem[]) => items.map(({ level, code }) => `${level}/${code}`)

/** Все файлы папки: путь → содержимое. */
export function snapshot(dir: string, prefix = ""): Readonly<Record<string, string>> {
  return Object.assign(
    {},
    ...readdirSync(join(dir, prefix)).map((name) => {
      const path = join(prefix, name)
      return statSync(join(dir, path)).isDirectory()
        ? snapshot(dir, path)
        : { [path]: readFileSync(join(dir, path), "base64") }
    }),
  ) as Readonly<Record<string, string>>
}

export type WireRequest = Readonly<{
  method: string
  path: string
  query: readonly (readonly [string, string])[]
  headers: Readonly<Record<string, string>>
  cookies: Readonly<Record<string, string>>
  type: string
  body: unknown
}>

/** Что пошлют включённые шаги, где из ссылок — только секреты: для сверки с чужим клиентом. */
export function wireOf(document: unknown, secrets: ReadonlyMap<string, string>, workflow = 0): readonly WireRequest[] {
  const own = get(document, "workflows", workflow)
  const inputs = fieldsOf(get(document, "x-capacitylab-load", "inputs", String(get(own, "workflowId"))))
  const text = (value: unknown): string =>
    String(value).replace(
      /\{\$inputs\.([\w-]+)\}|^\$inputs\.([\w-]+)$/gu,
      (_, inner?: string, whole?: string) => secrets.get(String(get(inputs[(inner ?? whole)!], "name"))) ?? "?",
    )
  const filled = (value: unknown): unknown => {
    if (typeof value === "string") return text(value)
    if (Array.isArray(value)) return value.map(filled)
    return typeof value === "object" && value !== null
      ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, filled(item)]))
      : value
  }
  return requestStepsOf(document, workflow)
    .filter((step) => get(step, "x-capacitylab-load", "disabled") === undefined)
    .map((step) => {
      const parameters = [...listOf(get(own, "parameters")), ...listOf(step["parameters"])].map(fieldsOf)
      const of = (place: string) =>
        parameters
          .filter((item) => item["in"] === place)
          .map((item) => [String(item["name"]), text(item["value"])] as [string, string])
      const [, path = "", method = ""] = /#\/paths\/(.*)\/([a-z]+)$/u.exec(String(step["operationPath"])) ?? []
      const { "content-type": declared = "", ...headers } = Object.fromEntries(of("header"))
      const type = String(get(step, "requestBody", "contentType") ?? declared)
      const form = /urlencoded/u.test(type)
      const payload = filled(get(step, "requestBody", "payload"))
      return {
        method: method.toUpperCase(),
        path: of("path").reduce(
          (all, [name, value]) => all.replace(`{${name}}`, value),
          path.replaceAll("~1", "/").replaceAll("~0", "~"),
        ),
        query: [...of("query"), ...of("querystring").flatMap(([, value]) => [...new URLSearchParams(value)])],
        headers,
        cookies: Object.fromEntries(of("cookie")),
        type,
        body:
          form && Array.isArray(payload)
            ? payload.map((item) => [get(item, "name"), get(item, "value")])
            : (payload ?? (form ? [] : "")),
      }
    })
}
