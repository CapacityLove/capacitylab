/** What the Arazzo import collects per step, and what every step of one operation sends alike. */
import {
  parseStatusCondition,
  type ArazzoDocumentStep,
  type HttpMethod,
  type SuccessCriterion,
  pointerToken,
} from "../contracts/index.js"
import type { SchemaIssue } from "../answer-schemas.js"
import { type Json, type JsonObject, type Path } from "./arazzo-document.js"
import type { QueryStyle } from "../../shared/program/step-http.js"
import type { PlacedCheck } from "./default-checks.js"
import type { PlanSettings } from "./load-settings.js"
import type { ProtobufTypes } from "../protobuf-schema.js"

/** How one workflow binds its inputs (`x-capacitylab-load.inputs`). */
export type Bindings = Readonly<{
  /** Inputs of the business operation: generators as written. */
  generators: ReadonlyMap<string, Json>
  /** Account secret name of each secret input. */
  secrets: ReadonlyMap<string, string>
}>

export type Located<T> = T & Readonly<{ at: Path }>
export type Literal = Located<{ in: "query" | "header"; name: string; value: string }>
type SecretHeader = Located<{
  name: string
  prefix: string | undefined
  secret: string
  input: string
}>
type SecretBody = Located<{ pointer: string; secret: string; input: string }>
export type StepParameter = Located<{
  in: "path" | "query" | "querystring" | "header" | "cookie"
  name: string
  value: Json
  style?: QueryStyle
}>
export type StepReplacement = Located<{
  target: string
  value: Json
  mode?: "add" | "remove"
  when?: "empty"
}>
export type Criterion = Located<{ criterion: SuccessCriterion }>
export type Body =
  | Located<{
      kind: "json" | "urlencoded" | "multipart" | "binary"
      value: Json
      contentType: string | undefined
    }>
  | Located<{ kind: "text"; value: string; contentType: string | undefined }>

/** One step of the document, read as an operation shape plus step-level values. */
export type Occurrence = {
  readonly workflowIndex: number
  readonly stepIndex: number
  readonly workflowId: string
  readonly stepId: string
  readonly operationId: string
  readonly at: Path
  readonly targetAt: Path
  readonly source: string
  readonly method: HttpMethod
  readonly path: string
  readonly name: string
  readonly statuses: readonly [number, ...number[]]
  readonly statusAt: Path
  readonly literals: Literal[]
  readonly secretHeaders: SecretHeader[]
  readonly secretBodies: SecretBody[]
  readonly parameters: StepParameter[]
  readonly replacements: StepReplacement[]
  readonly criteria: Criterion[]
  readonly body: Body | undefined
  readonly outputs: JsonObject
  /** `items` — проверки с общими (`defaultChecks`): у каждой своё место в документе. */
  readonly checks: Located<{ value: Json; items?: readonly PlacedCheck[] }> | undefined
  readonly businessRefusals: Located<{ value: Json }> | undefined
  readonly limits: Located<{ value: Json }> | undefined
}

/** A decoded Workload input (encoded form) and the document pointer of each of its pointers. */
export type ArazzoImport = Readonly<{
  input: Readonly<Record<string, Json>>
  /** The document pointer a Workload input pointer came from. */
  origin: (pointer: string) => string
  /** Declared sourceDescriptions names in document order. */
  sources: readonly string[]
  sourceUrls: readonly string[]
  /** The `x-capacitylab-load` settings the plan carries outside its steps. */
  settings: PlanSettings
  /** Refusals inside the files of response schemas. */
  schemaIssues: readonly SchemaIssue[]
  /** Lines `check` prints about what the import computed: expanded statuses, steps of each default rule. */
  notes: readonly string[]
  /** Protobuf types the steps use, by the schema's name. */
  protobuf: Readonly<Record<string, ProtobufTypes>>
}>

/** The JSON leaves where `other` differs from `base`, or `undefined` when their shapes differ. */
export function leafDifferences(
  base: Json,
  other: Json,
  pointer = "",
): readonly Readonly<{ target: string; value: Json }>[] | undefined {
  const scalar = (value: Json) => value === null || typeof value !== "object"
  if (scalar(base) || scalar(other)) {
    if (!scalar(base) || !scalar(other)) return undefined
    if (base === other) return []
    return pointer === "" ? undefined : [{ target: pointer, value: other }]
  }
  if (Array.isArray(base) !== Array.isArray(other)) return undefined
  const left = base as JsonObject
  const right = other as JsonObject
  const keys = Object.keys(left)
  if (keys.length !== Object.keys(right).length || keys.some((key) => !Object.hasOwn(right, key))) return undefined
  const differences: Readonly<{ target: string; value: Json }>[] = []
  const others = new Map(Object.entries(right))
  for (const [key, value] of Object.entries(left)) {
    const other = others.get(key)
    if (other === undefined) return undefined
    const found = leafDifferences(value, other, `${pointer}/${pointerToken(key)}`)
    if (found === undefined) return undefined
    differences.push(...found)
  }
  return differences
}

/** The status of a step's `successCriteria[index]`, the one status criterion it declares. */
export function statusOf(
  criteria: ArazzoDocumentStep["successCriteria"],
  index: number,
): ReturnType<typeof parseStatusCondition> {
  const criterion = criteria[index]
  return criterion === undefined ? undefined : parseStatusCondition(criterion.condition)
}

export const literalKey = (literal: Literal) =>
  `${literal.in}\u0000${literal.in === "header" ? literal.name.toLowerCase() : literal.name}\u0000${literal.value}`
export const headerKey = (secret: SecretHeader) =>
  JSON.stringify([secret.name.toLowerCase(), secret.prefix, secret.secret])
export const bodyKey = (secret: SecretBody) => `${secret.pointer}\u0000${secret.secret}`

/** What every step of one operation sends alike: the operation's part (normalization). */
export type Shared = Readonly<{
  literals: ReadonlySet<string>
  headers: ReadonlySet<string>
  bodies: ReadonlySet<string>
}>

export function sharedOf(group: readonly Occurrence[]): Shared {
  const everywhere = <T>(items: (occurrence: Occurrence) => readonly T[], key: (item: T) => string) => {
    const counts = new Map<string, number>()
    for (const occurrence of group)
      for (const item of new Set(items(occurrence).map(key))) counts.set(item, (counts.get(item) ?? 0) + 1)
    return new Set([...counts].flatMap(([item, count]) => (count === group.length ? [item] : [])))
  }
  return {
    literals: everywhere((occurrence) => occurrence.literals, literalKey),
    headers: everywhere((occurrence) => occurrence.secretHeaders, headerKey),
    bodies: everywhere((occurrence) => occurrence.secretBodies, bodyKey),
  }
}
