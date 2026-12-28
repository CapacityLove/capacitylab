/**
 * Описание OpenAPI, названное в README.md (`openapi: {kind: path}`): `operationId` шага становится путём, а `check`
 * сверяет сценарий с описанием (cli/lint/openapi.ts). Файл читается, только когда нужен; по сети — никогда.
 */
import { readFileSync } from "node:fs"
import { Predicate, Result } from "effect"
import { nearestName } from "../../shared/analysis/suggest.js"
import { jsonPointer, type RefusalIssue } from "../../shared/program/ids.js"
import {
  checkTree,
  fieldsOf,
  get,
  importResult,
  isFields,
  listOf,
  parseJsonFile,
  refuse,
  textOf,
  withoutBom,
} from "../import/limits.js"
import { References, type Located } from "../import/refs.js"
import { neighboursOf } from "../import/write.js"

const METHODS = ["get", "head", "post", "put", "patch", "delete"] as const
const DESCRIPTION_MAX_BYTES = 32 * 2 ** 20

export type ApiOperation = Readonly<{
  id?: string
  method: string
  /** Путь с префиксом `servers`, как его шлёт шаг. */
  path: string
  /** Ключ `paths` без префикса. */
  key: string
  item: Located
  at: Located
}>
export type Description = Readonly<{ operations: readonly ApiOperation[]; references: References }>
export type OpenApiLink = Readonly<{
  /** Путь из README. */
  path: string
  /** К какому источнику относится описание; без имени при нескольких источниках сверять не с чем. */
  source?: string
  read: () => Result.Result<Description, string>
}>

export function openApiLink(file: string, path: string, source: string | undefined): OpenApiLink {
  let read: Result.Result<Description, string> | undefined
  return {
    path,
    ...(source === undefined ? {} : { source }),
    read: () => (read ??= readDescription(file, path)),
  }
}

function readDescription(file: string, path: string): Result.Result<Description, string> {
  let bytes: Uint8Array
  try {
    bytes = readFileSync(file)
  } catch {
    return Result.fail(`no file ${path}, named by openapi in README.md`)
  }
  return Result.mapError(
    importResult(() => {
      if (bytes.length > DESCRIPTION_MAX_BYTES)
        refuse("too_big", `${path}: larger than ${DESCRIPTION_MAX_BYTES / 2 ** 20} MiB`)
      const text = new TextDecoder().decode(bytes)
      const tree = parseDescription(text, path)
      if (!isFields(get(tree, "paths"))) refuse("no_paths", `${path}: not an OpenAPI description: it has no paths`)
      const references = new References({ name: path, text, bytes }, tree, neighboursOf(file))
      return { operations: operationsOf(tree, references), references }
    }),
    ({ message }) => message,
  )
}

/** Встроенный разбор YAML: описание в 8 МБ библиотека `yaml` читает 5 с, он — 0,2 с; «бомбы» из ссылок он не раскрывает. */
function parseDescription(text: string, path: string): unknown {
  if (/^\uFEFF?\s*\{/u.test(text)) return parseJsonFile(text, path)
  let tree: unknown
  try {
    tree = Bun.YAML.parse(withoutBom(text))
  } catch {
    return refuse("not_yaml", `${path}: not valid YAML`)
  }
  checkTree(tree, path)
  return tree
}

function operationsOf(tree: unknown, references: References): readonly ApiOperation[] {
  return Object.keys(fieldsOf(get(tree, "paths"))).flatMap((key) => {
    if (!key.startsWith("/")) return []
    const item = references.follow(references.child(references.located(tree, ""), "paths", key))
    return METHODS.flatMap((method) => {
      const operation = get(item.value, method)
      if (!isFields(operation)) return []
      const id = textOf(operation["operationId"])
      return [
        {
          ...(id === undefined ? {} : { id }),
          method: method.toUpperCase(),
          path: `${prefixOf(tree, item.value, operation)}${key}`,
          key,
          item,
          at: references.child(item, method),
        },
      ]
    })
  })
}

/** Путь первого сервера: цель прогона — адрес без пути, поэтому он входит в путь шага. */
function prefixOf(tree: unknown, item: unknown, operation: unknown): string {
  const server = [operation, item, tree].flatMap((owner) => listOf(get(owner, "servers")).slice(0, 1))[0]
  const url = (textOf(get(server, "url")) ?? textOf(get(tree, "basePath")) ?? "").replace(
    /\{([^{}]+)\}/gu,
    (_, name: string) => textOf(get(server, "variables", name, "default")) ?? "",
  )
  return url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/iu, "").replace(/\/+$/u, "")
}

// ---- operationId шага ----

type Path = readonly PropertyKey[]
const QUALIFIED = /^\$sourceDescriptions\.([A-Za-z0-9_-]+)\.(.+)$/u

export type Linked = Readonly<{ document: unknown; issues: readonly RefusalIssue[] }>

/** Документ, где вместо `operationId` стоит `operationPath`; тот же объект, если `operationId` в нём нет. */
export function withOperationPaths(document: unknown, link: OpenApiLink | undefined): Linked {
  const issues: RefusalIssue[] = []
  let changed = false

  const operationPath = (id: string, at: Path): string | undefined => {
    const issue = (message: string) => {
      issues.push({ pointer: jsonPointer([...at, "operationId"]), message })
      return undefined
    }
    if (link === undefined)
      return issue(
        "An operationId resolves only against an OpenAPI description: name it in README.md, openapi: {kind: path, path: ../openapi.yaml}, or name the operation by operationPath `{$sourceDescriptions.<name>.url}#/paths/<path>/<method>`",
      )
    if (link.source === undefined)
      return issue("Several sourceDescriptions: say which one the description is of, openapi.source in README.md")
    const [, source = link.source, name = id] = QUALIFIED.exec(id) ?? []
    if (source !== link.source)
      return issue(`README.md names a description of \`${link.source}\` only, not \`${source}\``)
    const description = link.read()
    if (Result.isFailure(description)) return issue(description.failure)
    const { operations } = description.success
    const found = operations.filter((operation) => operation.id === name)
    const [first] = found
    if (first === undefined) {
      const near = nearestName(
        name,
        operations.flatMap((operation) => operation.id ?? []),
      )
      return issue(`${link.path} has no operationId "${name}"${near === undefined ? "" : `; did you mean ${near}?`}`)
    }
    if (found.length > 1)
      return issue(
        `${link.path} has operationId "${name}" ${found.length} times: ${found.map(({ method, key }) => `${method} ${key}`).join(", ")}; name the step's operation by operationPath`,
      )
    const token = first.path.replaceAll("~", "~0").replaceAll("/", "~1")
    return `{$sourceDescriptions.${source}.url}#/paths/${token}/${first.method.toLowerCase()}`
  }

  const step = (value: unknown, at: Path): unknown => {
    const inner = walk(value, at)
    if (!Predicate.isObject(inner)) return inner
    const { operationId, operationPath: written } = inner as Readonly<Record<string, unknown>>
    // Два имени операции у шага — ошибка его схемы; выключенный шаг может ссылаться и на то, чего уже нет.
    if (typeof operationId !== "string" || written !== undefined || isOff(inner)) return inner
    const path = operationPath(operationId, at)
    if (path === undefined) return inner
    changed = true
    return Object.fromEntries(
      Object.entries(inner).map(([key, item]) => (key === "operationId" ? ["operationPath", path] : [key, item])),
    )
  }
  const walk = (value: unknown, at: Path): unknown => {
    if (Array.isArray(value)) return value.map((item, index) => walk(item, [...at, index]))
    if (!Predicate.isObject(value)) return value
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        key === "steps" && Array.isArray(item)
          ? item.map((one, index) => step(one, [...at, key, index]))
          : walk(item, [...at, key]),
      ]),
    )
  }
  const workflows = get(document, "workflows")
  if (!Array.isArray(workflows)) return { document, issues }
  const linked = workflows.map((workflow, index) => (isOff(workflow) ? workflow : walk(workflow, ["workflows", index])))
  return { document: changed ? { ...fieldsOf(document), workflows: linked } : document, issues }
}
const isOff = (value: unknown): boolean => get(value, "x-capacitylab-load", "disabled") !== undefined

// ---- Поиск операции по пути ----

const isTemplate = (segment: string) => segment.includes("{")

/** Насколько точно путь шага подходит к пути описания: по знаку на сегмент, буквальное совпадение старше `{…}`. */
function fit(path: string, template: string): string | undefined {
  const own = path.split("/")
  const other = template.split("/")
  if (own.length !== other.length) return undefined
  let marks = ""
  for (const [index, segment] of other.entries()) {
    const written = own[index]!
    if (segment === written && !isTemplate(segment)) marks += "2"
    else if (isTemplate(segment)) marks += "1"
    else return undefined
  }
  return marks
}

/** Операции описания с путём шага: с префиксом `servers` или без него; самый точный путь побеждает. */
export function operationsAt({ operations }: Description, path: string): readonly ApiOperation[] {
  let best = ""
  let found: ApiOperation[] = []
  for (const operation of operations) {
    const marks = fit(path, operation.path) ?? fit(path, operation.key)
    if (marks === undefined || marks < best) continue
    if (marks > best) found = []
    best = marks
    found.push(operation)
  }
  return found
}
