/** Сверка сценария с описанием API: шесть правил над одним сопоставлением шагов и операций. */
import { Predicate, Result } from "effect"
import { nearestName } from "../../shared/analysis/suggest.js"
import { operationsAt, type ApiOperation, type Description } from "../arazzo/openapi-link.js"
import { pointerKey } from "../contracts/index.js"
import type { ParsedLoadFolder } from "../folder.js"
import { fieldsOf, get, isFields, listOf, textOf } from "../import/limits.js"
import type { Located, References } from "../import/refs.js"
import { loadedWorkflows } from "../repeats.js"
import { type Found, type LintStep, requestSteps, type Rule } from "./rule.js"

type Matched = Readonly<{ step: LintStep; operation: ApiOperation; references: References }>

/** Шаги источника, к которому относится описание. */
function describedSteps(
  folder: ParsedLoadFolder,
): Readonly<{ description: Description; steps: readonly LintStep[] }> | undefined {
  const { openapi } = folder
  if (openapi?.source === undefined) return undefined
  const read = openapi.read()
  if (Result.isFailure(read)) return undefined
  const only = folder.sourceNames.length === 1
  return {
    description: read.success,
    steps: requestSteps(folder).filter(({ operation }) => only || operation.source === openapi.source),
  }
}
const matched = (folder: ParsedLoadFolder): readonly Matched[] => {
  const described = describedSteps(folder)
  return (described?.steps ?? []).flatMap((step) => {
    const operation = operationsAt(described!.description, step.operation.path).find(
      ({ method }) => method === step.operation.method,
    )
    return operation === undefined ? [] : [{ step, operation, references: described!.description.references }]
  })
}

export const openapiUnknownPath: Rule = (folder) => {
  const described = describedSteps(folder)
  return (described?.steps ?? []).flatMap(({ place, operation: { method, path } }) => {
    if (operationsAt(described!.description, path).length > 0) return []
    const { operations } = described!.description
    const near = nearestName(path, [
      ...operations.filter((operation) => operation.method === method).map((operation) => operation.path),
      ...operations.map((operation) => operation.path),
    ])
    return [
      {
        place,
        message: `${method} ${path} is not in ${folder.openapi!.path}${near === undefined ? "" : `; the nearest path: ${near}`}`,
      },
    ]
  })
}

export const openapiUnknownMethod: Rule = (folder) => {
  const described = describedSteps(folder)
  return (described?.steps ?? []).flatMap(({ place, operation: { method, path } }) => {
    const found = operationsAt(described!.description, path)
    return found.length === 0 || found.some((operation) => operation.method === method)
      ? []
      : [
          {
            place,
            message: `${folder.openapi!.path} describes ${found.map((operation) => operation.method).join(", ")} of ${found[0]!.path}, not ${method}`,
          },
        ]
  })
}

/** Эти заголовки описание параметрами не задаёт (OpenAPI 3, Parameter Object). */
const NOT_PARAMETERS = new Set(["accept", "content-type", "authorization"])

export const openapiMissingParameter: Rule = (folder) =>
  matched(folder).flatMap(({ step: { place, step, operation }, operation: described, references }): Found[] => {
    const given = new Set([
      ...step.parameters.map((parameter) => `${parameter.in} ${nameOf(parameter.in, parameter.name)}`),
      ...Object.keys(operation.query).map((name) => `query ${name}`),
      ...Object.keys(operation.headers).map((name) => `header ${name.toLowerCase()}`),
      ...operation.secrets.flatMap(({ placement }) =>
        placement.kind === "header" ? [`header ${placement.name.toLowerCase()}`] : [],
      ),
    ])
    const raw = step.parameters.some((parameter) => parameter.in === "querystring")
    return [...parametersOf(described, references).values()].flatMap(({ name, at, required }) => {
      // Путь уже сопоставлен по сегментам, а куку ставит и прошлый ответ.
      if (!required || (at !== "query" && at !== "header") || (at === "query" && raw)) return []
      if (at === "header" && NOT_PARAMETERS.has(name.toLowerCase())) return []
      return given.has(`${at} ${nameOf(at, name)}`)
        ? []
        : [{ place, message: `the required ${at} parameter ${name} is not sent` }]
    })
  })
const nameOf = (at: string, name: string) => (at === "header" ? name.toLowerCase() : name)

/** Параметры пути и операции; у операции старшинство. */
function parametersOf({ item, at }: ApiOperation, references: References) {
  const found = new Map<string, Readonly<{ name: string; at: string; required: boolean }>>()
  for (const owner of [item, at])
    for (const index of listOf(get(owner.value, "parameters")).keys()) {
      const spec = follow(references, references.child(owner, "parameters", index))?.value
      const name = textOf(get(spec, "name"))
      const where = textOf(get(spec, "in"))
      if (name !== undefined && where !== undefined)
        found.set(`${where} ${name}`, { name, at: where, required: get(spec, "required") === true })
    }
  return found
}

/** Ссылка в никуда или по сети: место считается неописанным. */
function follow(references: References, at: Located): Located | undefined {
  try {
    return references.follow(at)
  } catch {
    return undefined
  }
}

const statusesOf = (operation: ApiOperation): readonly string[] =>
  Object.keys(fieldsOf(get(operation.at.value, "responses")))
const describes = (key: string, status: number): boolean =>
  key.toLowerCase() === "default" || key === String(status) || key.toUpperCase() === `${String(status)[0]}XX`

export const openapiUnexpectedStatus: Rule = (folder) =>
  matched(folder).flatMap(({ step: { place, operation }, operation: described }) => {
    const known = statusesOf(described)
    // Набор «любой успешный» пишет импорт: сценарий расходится с описанием, только если не подходит ни один статус.
    return known.length === 0 ||
      operation.expectedStatuses.some((status) => known.some((key) => describes(key, status)))
      ? []
      : [
          {
            place,
            message: `the step expects ${operation.expectedStatuses.join(", ")}, and the description has ${known.join(", ")}`,
          },
        ]
  })

export const openapiUnknownField: Rule = (folder) =>
  matched(folder).flatMap(({ step: { place, step, operation }, operation: described, references }) => {
    const pointers = new Set([
      ...pointersIn(step.outputs),
      ...pointersIn(step.successCriteria),
      ...pointersIn(step.checks),
      ...pointersIn(operation.responseChecks),
    ])
    const schemas = statusesOf(described)
      .filter((key) => /^2/u.test(key) && operation.expectedStatuses.some((status) => describes(key, status)))
      .map((key) => {
        const response = follow(references, references.child(described.at, "responses", key))
        const [type] = Object.keys(fieldsOf(get(response?.value, "content"))).filter((name) => /json/iu.test(name))
        if (response === undefined) return undefined
        if (type !== undefined) return references.child(response, "content", type, "schema")
        return get(response.value, "schema") === undefined ? undefined : references.child(response, "schema")
      })
    if (schemas.length === 0) return []
    return [...pointers].flatMap((pointer) =>
      schemas.some((schema) => schema === undefined || knows(references, schema, keysOf(pointer)))
        ? []
        : [{ place, message: `the 2xx response of the description has no field ${pointer}` }],
    )
  })

const keysOf = (pointer: string) => pointer.split("/").slice(1).map(pointerKey)
const BODY_POINTER = /\$response\.body#((?:\/[^\s/'"{}()]+)+)/gu
const PLAIN_JSONPATH = /^\$(?:\.[A-Za-z_][A-Za-z0-9_]*|\[\d+\])+$/u

/** Места тела JSON, которые читает значение: `$response.body#/…`, `pointer` проверки, простой JSONPath. */
function pointersIn(value: unknown): readonly string[] {
  if (typeof value === "string") return [...value.matchAll(BODY_POINTER)].map(([, pointer]) => pointer!)
  if (!Predicate.isObjectOrArray(value)) return []
  const own = fieldsOf(value)
  if (own["kind"] === "json_pointer_equals" && typeof own["pointer"] === "string") return [own["pointer"]]
  if (own["context"] === "$response.body" && typeof own["selector"] === "string") {
    const { type, selector } = own
    if (type === "jsonpointer") return [selector as string]
    return type === "jsonpath" && PLAIN_JSONPATH.test(selector as string)
      ? [
          `/${(selector as string)
            .slice(2)
            .replaceAll(/\[(\d+)\]/gu, ".$1")
            .split(".")
            .join("/")}`.replace("//", "/"),
        ]
      : []
  }
  return Object.values(value).flatMap(pointersIn)
}

/** Глубже схему не читаем: дальше поле считается известным. */
const SCHEMA_DEPTH_MAX = 32

/** Может ли в теле быть это поле; чего схема не говорит, то считается известным. */
function knows(references: References, at: Located, keys: readonly string[], depth = 0): boolean {
  const [key, ...rest] = keys
  const schema = follow(references, at)
  if (key === undefined || schema === undefined || depth > SCHEMA_DEPTH_MAX) return true
  const own = schema.value
  if (!isFields(own) || own["oneOf"] !== undefined || own["anyOf"] !== undefined) return true
  if (own["additionalProperties"] !== undefined && own["additionalProperties"] !== false) return true
  const parts = listOf(own["allOf"]).map((_, index) => references.child(schema, "allOf", index))
  if (parts.some((part) => knows(references, part, keys, depth + 1))) return true
  if (own["items"] !== undefined)
    return /^\d+$/u.test(key) && knows(references, references.child(schema, "items"), rest, depth + 1)
  if (!isFields(own["properties"])) return parts.length === 0
  return (
    Object.hasOwn(own["properties"], key) &&
    knows(references, references.child(schema, "properties", key), rest, depth + 1)
  )
}

export const openapiDeprecated: Rule = (folder) =>
  matched(folder).flatMap(({ step: { place, operation }, operation: described }) =>
    get(described.at.value, "deprecated") === true
      ? [{ place, message: `${operation.method} ${operation.path} is marked deprecated in the description` }]
      : [],
  )

/** Операции описания, которых в нагрузке нет (`check --unused-operations`). */
export function unusedOperations(folder: ParsedLoadFolder): readonly string[] {
  const described = describedSteps(folder)
  if (described === undefined) return []
  const operations = new Map(folder.workload.operations.map((operation) => [operation.id as string, operation]))
  const used = new Set(
    loadedWorkflows(folder.workload).flatMap(({ steps }) =>
      steps.flatMap(({ operationId }) => {
        const own = operations.get(operationId)
        return own === undefined || (own.source !== undefined && own.source !== folder.openapi?.source)
          ? []
          : operationsAt(described.description, own.path).filter(({ method }) => method === own.method)
      }),
    ),
  )
  return described.description.operations
    .filter((operation) => !used.has(operation))
    .map(({ id, method, path }) => `${method} ${path}${id === undefined ? "" : ` (${id})`}`)
}
