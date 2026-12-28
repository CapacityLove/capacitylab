/**
 * The expression grammar of business operation steps: value references (`$inputs`, `$steps`),
 * response selectors and the names and headers a step may use.
 */
import { jsonSelectorSchema, outputSelectorSchema } from "./json-selector-schema"
import { RUN_LIMITS } from "../run-limits"
import { BODY_NODE_LIMITS, bodyNode, hasBodyNode } from "./body-nodes"
import { isJsonSelector, jsonSelectorIssues, type JsonSelector } from "./json-selection"
import { Predicate, Result, Schema } from "effect"
import { hasCall, insertionsOf, parseCall, startsCall } from "./functions"
import { trimmedString } from "./effect-schema-primitives"
import { isHttpHeaderName } from "./http-header-name"
import { ID, NAME, NAME_PATTERN, jsonPointerSchema } from "./ids"
import { isTraceContextHeader } from "./reserved-headers"

/** The bounds of a Workload's business operations. */
export const businessOperationBounds = {
  /** The ceiling of a key's workflows (shared/run-limits.ts): a key allows fewer by default. */
  businessOperations: RUN_LIMITS.workflows.ceiling,
  steps: 64,
  inputs: 256,
  parametersPerStep: 50,
  replacementsPerStep: 50,
  successCriteriaPerStep: 20,
  outputsPerStep: 10,
  templateCharacters: 256,
  extractedValueBytes: 4096,
  extractedIterationBytes: 65_536,
} as const
export const bounds = businessOperationBounds

/** Headers that carry credentials: only a secret reference may fill them, never a literal. */
export const SECRET_LOOKING_HEADER = /(authorization|proxy-authorization|cookie|api[-_]?key|token|secret|password)/iu

const nameMessage = "has 1 to 64 letters, digits, _ and -"
export const inputNameSchema = Schema.String.check(
  Schema.isPattern(NAME_PATTERN, { message: `An input name ${nameMessage}` }),
)
/** The name a `row` input and its `LOAD/data` file share. */
export const dataNameSchema = Schema.String.check(
  Schema.isPattern(NAME_PATTERN, { message: `A data file name ${nameMessage}` }),
)
export const outputNameSchema = Schema.String.check(
  Schema.isPattern(NAME_PATTERN, { message: `An output name ${nameMessage}` }),
)

/** A business operation's display name, «Оформить заказ»; never part of a digest or a key. */
export const businessOperationNameSchema = trimmedString(1, 80)
/** The business unit of throughput: «заказ», «заказов». */
export const businessUnitSchema = Schema.Struct({
  one: trimmedString(1, 40),
  many: trimmedString(1, 40),
})

export type Json = Schema.Json

/** A value a step reads: a declared input or an output of an earlier step, optionally a pointer into it. */
export type ValueReference =
  /** `signed`: read only under `$fn.hmac`, whose result may go where a secret may not. */
  | Readonly<{ kind: "input"; name: string; pointer: string; signed?: true }>
  | Readonly<{ kind: "workflow_output"; workflowId: string; output: string; pointer: string }>
  | Readonly<{ kind: "step_output"; stepId: string; output: string; pointer: string }>
  /** `$steps.<stepId>.outcome`, `$steps.<stepId>.ok`, and `$iteration.failed` with an empty step. */
  | Readonly<{ kind: "outcome"; stepId: string; what: "outcome" | "ok" | "failed"; pointer: string }>
  /** `$room.id`, `$room.seat` or `$room.steps.<stepId>.outputs.<name>` of a room workflow (load-rooms). */
  | Readonly<{ kind: "room"; what: "id" | "seat" | "step"; stepId: string; output: string; pointer: string }>
  /** `$user.<name>`: память пользователя закрытой модели; `id` и `iteration` есть всегда. */
  | Readonly<{ kind: "user"; name: string; pointer: string }>
  /** `$run.<fact>`, `$workflow.id`, `$step.id`: сведения о прогоне на начало итерации. */
  | Readonly<{ kind: "run"; what: string; pointer: string }>
/** A scalar literal: the only literal a parameter or a replacement holds (no object or array). */
export type ScalarLiteral = string | number | boolean | null
/** A `$fn` call: the values it reads and the parts of the response it reads. */
type CallValue = Readonly<{
  kind: "call"
  text: string
  references: readonly ValueReference[]
  responses: readonly string[]
}>
type InterpolatedPart = Readonly<{ kind: "literal"; text: string }> | ValueReference | CallValue
/** A parsed step value: a scalar literal, a reference, a call or a text with insertions. */
export type StepValue =
  | Readonly<{ kind: "selection"; selector: JsonSelector }>
  | Readonly<{ kind: "literal"; value: ScalarLiteral }>
  | ValueReference
  | CallValue
  | Readonly<{ kind: "interpolated"; text: string; parts: readonly InterpolatedPart[] }>
  /** A part of a body with `$repeat` or `$if`: only a replacement holds one. */
  | Readonly<{ kind: "template"; references: readonly ValueReference[]; responses: readonly string[] }>

/** References in a value, including native Arazzo `{expression}` string interpolation. */
export function stepValueReferences(value: StepValue): readonly ValueReference[] {
  switch (value.kind) {
    case "selection": {
      const parsed = parseValueReference(value.selector.context)
      return Result.isSuccess(parsed) ? [parsed.success] : []
    }
    case "literal":
      return []
    case "interpolated":
      return value.parts.flatMap((part) =>
        part.kind === "literal" ? [] : part.kind === "call" ? part.references : [part],
      )
    case "call":
    case "template":
      return value.references
    case "input":
    case "step_output":
    case "workflow_output":
    case "outcome":
    case "room":
    case "user":
    case "run":
      return [value]
  }
}
/** The response expressions the calls of a value read; a request has none to read. */
export function responseReferences(value: StepValue): readonly string[] {
  if (value.kind === "call" || value.kind === "template") return value.responses
  return value.kind === "interpolated"
    ? value.parts.flatMap((part) => (part.kind === "call" ? part.responses : []))
    : []
}
/** What an output or a success criterion reads from its own step's response. */
export type ResponseSelector =
  | Readonly<{ kind: "body"; pointer: string }>
  | Readonly<{ kind: "header"; name: string }>
  | Readonly<{ kind: "status_code" }>
  /** Trailers of the answer: gRPC sends its metadata there; `at` — which value of the name. */
  | Readonly<{ kind: "trailer"; name: string; at: number }>
  | Readonly<{ kind: "grpc"; part: "status" | "message" | "details"; pointer: string }>
  | Readonly<{ kind: "body_length" | "body_sum" | "redirects" }>
  /** The connection the answer came by; without TLS it has no version and no cipher. */
  | Readonly<{ kind: "connection"; fact: "tls.version" | "tls.cipher" | "remoteAddress" }>
  /** `$cookies.<name>`: what the iteration would send; `$response.cookie.<name>`: what this answer sets. */
  | Readonly<{ kind: "cookie"; name: string }>
  | Readonly<{
      kind: "request"
      source: "url" | "method" | "path" | "query" | "header" | "body"
      name: string
    }>

const OUTPUT = `(${ID})\\.outputs\\.(${NAME})(?:#(.*))?`
const INPUT_REFERENCE = new RegExp(`^\\$inputs\\.(${NAME})(?:#(.*))?$`, "su")
const STEP_REFERENCE = new RegExp(`^\\$steps\\.${OUTPUT}$`, "su")
const OUTCOME_REFERENCE = new RegExp(`^\\$steps\\.(${ID})\\.(outcome|ok)$`, "u")
const ROOM_REFERENCE = new RegExp(`^\\$room\\.(?:(id|seat)|steps\\.${OUTPUT})$`, "su")
const USER_REFERENCE = new RegExp(`^\\$user\\.(${NAME})(?:#(.*))?$`, "su")
/** Read-only facts of the run, as they were when the iteration started. */
export const RUN_REFERENCES: ReadonlySet<string> = new Set([
  ...["id", "name", "started_at", "stage.id", "stage.index", "elapsed_ms", "progress"].map((name) => `$run.${name}`),
  ...["region", "machine", "machines", "iteration"].map((name) => `$run.${name}`),
  "$workflow.id",
  "$step.id",
])
const WORKFLOW_REFERENCE = new RegExp(`^\\$workflows\\.${OUTPUT}$`, "su")
const BODY_SELECTOR = /^\$response\.body#(\/.*)$/su
const HEADER_SELECTOR = /^\$response\.header\.(.+)$/su
const GRAMMAR = "`$inputs.<name>` or `$steps.<stepId>.outputs.<name>`, each optionally followed by `#/<JSON Pointer>`"

/** A pointer suffix: absent (the whole value) or a non-empty RFC 6901 pointer. */
function pointerSuffix(suffix: string | undefined): Result.Result<string, string> {
  if (suffix === undefined) return Result.succeed("")
  const valid: boolean = Schema.is(jsonPointerSchema)(suffix)
  return suffix.length > 1 && valid
    ? Result.succeed(suffix)
    : Result.fail(`\`#${suffix}\` is not a JSON Pointer such as #/items/0/id`)
}

/** Parses `$inputs.<name>[#/ptr]` or `$steps.<id>.outputs.<name>[#/ptr]`. */
export function parseValueReference(text: string): Result.Result<ValueReference, string> {
  const input = INPUT_REFERENCE.exec(text)
  if (input !== null) {
    const [, name = "", suffix] = input
    return Result.map(pointerSuffix(suffix), (pointer) => ({ kind: "input", name, pointer }))
  }
  const user = USER_REFERENCE.exec(text)
  if (user !== null) {
    const [, name = "", suffix] = user
    return Result.map(pointerSuffix(suffix), (pointer) => ({ kind: "user", name, pointer }))
  }
  if (RUN_REFERENCES.has(text)) return Result.succeed({ kind: "run", what: text.slice(1), pointer: "" })
  if (/^\$(?:run|workflow|step)\./u.test(text))
    return Result.fail(`\`${text.slice(0, 80)}\` is not a run fact: use ${[...RUN_REFERENCES].join(", ")}`)
  const step = STEP_REFERENCE.exec(text)
  if (step !== null) {
    const [, stepId = "", output = "", suffix] = step
    return Result.map(pointerSuffix(suffix), (pointer) => ({
      kind: "step_output",
      stepId,
      output,
      pointer,
    }))
  }
  if (text === "$iteration.failed") return Result.succeed({ kind: "outcome", stepId: "", what: "failed", pointer: "" })
  const outcome = OUTCOME_REFERENCE.exec(text)
  if (outcome !== null)
    return Result.succeed({
      kind: "outcome",
      stepId: outcome[1]!,
      what: outcome[2] === "ok" ? "ok" : "outcome",
      pointer: "",
    })
  const room = ROOM_REFERENCE.exec(text)
  if (room !== null) {
    const [, what, stepId = "", output = "", suffix] = room
    return Result.map(pointerSuffix(suffix), (pointer) => ({
      kind: "room" as const,
      what: what === "id" || what === "seat" ? what : ("step" as const),
      stepId,
      output,
      pointer,
    }))
  }
  const workflow = WORKFLOW_REFERENCE.exec(text)
  if (workflow !== null) {
    const [, workflowId = "", output = "", suffix] = workflow
    return Result.map(pointerSuffix(suffix), (pointer) => ({
      kind: "workflow_output",
      workflowId,
      output,
      pointer,
    }))
  }
  return Result.fail(`\`${text.slice(0, 80)}\` is outside the expression grammar: use ${GRAMMAR}`)
}

/** Why a literal string reads as an expression or code, or `undefined`. */
export function literalIssue(value: ScalarLiteral): string | undefined {
  return typeof value === "string" && (value.startsWith("$") || value.includes("{$") || value.includes("${"))
    ? `A literal cannot hold an expression or code; a value is either a literal or a whole expression ${GRAMMAR}, and a composed value is a \`template\` input`
    : undefined
}

/**
 * Parses a step value: a string starting with `$` is a reference, any other string, number,
 * boolean or null a scalar literal. An object or array is read leaf by leaf (`parseStepValues`).
 */
export function parseStepValue(value: Json): Result.Result<StepValue, string> {
  if (isJsonSelector(value)) {
    const issues = jsonSelectorIssues(value)
    if (issues.length > 0) return Result.fail(issues.join("; "))
    const context = parseValueReference(value.context)
    return Result.isSuccess(context)
      ? Result.succeed({ kind: "selection", selector: value })
      : Result.fail(context.failure)
  }
  if (typeof value === "string" && startsCall(value)) return parseCallValue(value)
  if (typeof value === "string" && isEscaped(value) && insertionsOf(value).length === 0) {
    const text = unescaped(value)
    return value.replaceAll("{$$", "").includes("{$")
      ? Result.fail("Malformed value interpolation")
      : Result.succeed({ kind: "literal", value: text })
  }
  if (typeof value === "string" && value.includes("{$")) return parseInterpolatedValue(value)
  if (typeof value === "string" && value.startsWith("$")) return parseValueReference(value)
  if (typeof value === "object" && value !== null)
    return Result.fail("This value is a scalar literal or an expression, never an object or array")
  const issue = literalIssue(value)
  return issue === undefined ? Result.succeed({ kind: "literal", value }) : Result.fail(issue)
}

/** `$item` and `$loop.index` of the nearest `$repeat` read as this name, so the usual grammar checks the rest. */
const REPEATED = "$user.__repeated"
const REPEAT_REFERENCE = /\$(?:item|loop\.index)(?![A-Za-z0-9_.-])/gu

/** Parses what a replacement writes: a step value or a part of the body with `$repeat` and `$if`. */
export function parseReplacementValue(value: Json): Result.Result<StepValue, string> {
  if (!hasBodyNode(value)) return parseStepValue(value)
  const references: ValueReference[] = []
  const responses: string[] = []
  const read = (leaf: Json, repeated: boolean): string | undefined => {
    if (typeof leaf === "string" && !leaf.startsWith("$") && !leaf.includes("{$")) return undefined
    const text = repeated
      ? (JSON.parse(JSON.stringify(leaf).replaceAll(REPEAT_REFERENCE, () => REPEATED)) as Json)
      : leaf
    const parsed = parseStepValue(text)
    if (Result.isFailure(parsed)) return parsed.failure
    for (const reference of stepValueReferences(parsed.success))
      if (reference.kind !== "user" || `$user.${reference.name}` !== REPEATED) references.push(reference)
    responses.push(...responseReferences(parsed.success))
    return undefined
  }
  const walk = (part: Json, level: number): string | undefined => {
    if (typeof part !== "object" || part === null || isJsonSelector(part)) return read(part, level > 0)
    const node = part as Readonly<Record<string, Json>>
    const kind = bodyNode(part)
    if (kind === undefined) {
      for (const item of Object.values(node)) {
        const issue = walk(item, level)
        if (issue !== undefined) return issue
      }
      return undefined
    }
    if (kind === "if") return read(node["$if"]!, level > 0) ?? walk(node["value"]!, level)
    if (level === BODY_NODE_LIMITS.levels) return `\`$repeat\` nests at most ${BODY_NODE_LIMITS.levels} levels`
    const { join, value } = node
    if (join !== undefined && typeof join !== "string") return "`join` is a string"
    return repeatIssue(node["$repeat"]!, (list) => read(list, level > 0)) ?? walk(value!, level + 1)
  }
  const issue = walk(value, 0)
  return issue === undefined ? Result.succeed({ kind: "template", references, responses }) : Result.fail(issue)
}

function repeatIssue(spec: Json, read: (list: Json) => string | undefined): string | undefined {
  const usage = "`$repeat` is {count: <number or {min, max}>, from: <list>} or {of: <list>}"
  if (!Predicate.isObject(spec)) return usage
  const { count, from, of, ...rest } = spec as Readonly<Record<string, Json>>
  if (Object.keys(rest).length > 0 || (count === undefined) === (of === undefined)) return usage
  if (of !== undefined && from !== undefined) return usage
  if (count !== undefined) {
    const { min, max, ...other } = (Predicate.isObject(count) ? count : { min: count, max: count }) as Readonly<
      Record<string, Json>
    >
    const bound = (n: Json | undefined): n is number =>
      typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= BODY_NODE_LIMITS.repeats
    if (!bound(min) || !bound(max) || min > max || Object.keys(other).length > 0)
      return `\`$repeat.count\` is 0 to ${BODY_NODE_LIMITS.repeats}, or {min, max} within it`
  }
  const list = of ?? from
  if (list === undefined) return undefined
  if (!isJsonSelector(list) && !(typeof list === "string" && list.startsWith("$"))) return usage
  return read(list)
}

/** A call with every reference read by the grammar of its place. */
function parseCallValue(text: string): Result.Result<CallValue, string> {
  const call = parseCall(text)
  if (Result.isFailure(call)) return Result.fail(call.failure)
  const references: ValueReference[] = []
  const responses: string[] = []
  for (const reference of call.success.references) {
    if (Result.isSuccess(parseResponseSelector(reference))) {
      responses.push(reference)
      continue
    }
    const value = parseValueReference(reference)
    if (Result.isFailure(value)) return Result.fail(value.failure)
    references.push(
      value.success.kind === "input" && call.success.signed.includes(reference)
        ? { ...value.success, signed: true }
        : value.success,
    )
  }
  return Result.succeed({ kind: "call", text, references, responses })
}

/** `{$$` writes `{$` and a leading `$$` writes `$`: text that would read as an expression. */
export const isEscaped = (text: string): boolean => text.startsWith("$$") || text.includes("{$$")
const unescaped = (text: string): string => text.replace(/^\$\$/u, "$").replaceAll("{$$", "{$")

/** The most levels of a structure in a replacement value. */
const MAX_VALUE_DEPTH = 32
type Leaf = Readonly<{ path: readonly PropertyKey[]; value: StepValue }>
/** The step values inside any JSON: every scalar and selector with its place; keys are plain text. */
export function parseStepValues(
  value: Json,
  path: readonly PropertyKey[] = [],
): Result.Result<readonly Leaf[], string> {
  if (path.length > MAX_VALUE_DEPTH) return Result.fail(`A value nests at most ${MAX_VALUE_DEPTH} levels`)
  // Узлы `$repeat` и `$if` разбираются целиком: внутри них видны `$item` и `$loop.index`.
  if (path.length === 0 && hasBodyNode(value))
    return Result.map(parseReplacementValue(value), (parsed) => [{ path, value: parsed }])
  if (typeof value !== "object" || value === null || isJsonSelector(value))
    return Result.map(parseStepValue(value), (parsed) => [{ path, value: parsed }])
  const leaves: Leaf[] = []
  for (const [key, item] of Object.entries(value)) {
    const inner = parseStepValues(item, [...path, key])
    if (Result.isFailure(inner)) return inner
    leaves.push(...inner.success)
  }
  return Result.succeed(leaves)
}

function parseInterpolatedValue(text: string): Result.Result<StepValue, string> {
  if (text.length > 8192) return Result.fail("An interpolated value has at most 8192 characters")
  const parts: InterpolatedPart[] = []
  let offset = 0
  for (const match of insertionsOf(text)) {
    const prefix = text.slice(offset, match.index)
    if (broken(prefix)) return Result.fail("Malformed value interpolation")
    if (prefix.length > 0) parts.push({ kind: "literal", text: unescaped(prefix) })
    const parsed: Result.Result<InterpolatedPart, string> = startsCall(match.expression)
      ? parseCallValue(match.expression)
      : parseValueReference(match.expression)
    if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
    parts.push(parsed.success)
    offset = match.index + match.length
    if (parts.length > 64) return Result.fail("An interpolated value has at most 64 parts")
  }
  const suffix = text.slice(offset)
  if (broken(suffix) || offset === 0) return Result.fail("Malformed value interpolation")
  if (suffix.length > 0) parts.push({ kind: "literal", text: unescapedInside(suffix) })
  if (parts.length > 64) return Result.fail("An interpolated value has at most 64 parts")
  return Result.succeed({ kind: "interpolated", text, parts })
}

const broken = (text: string): boolean => {
  const rest = text.replaceAll("{$$", "")
  return rest.includes("{$") || rest.includes("${")
}
const unescapedInside = (text: string): string => text.replaceAll("{$$", "{$")

function requestHeaderSelector(name: string): Result.Result<ResponseSelector, string> {
  if (!isHttpHeaderName(name) || SECRET_LOOKING_HEADER.test(name) || isTraceContextHeader(name))
    return Result.fail("A request expression cannot extract credentials or transport headers")
  return Result.succeed({ kind: "request", source: "header", name: name.toLowerCase() })
}
function parseRequestSelector(text: string): Result.Result<ResponseSelector, string> {
  if (text === "$url" || text === "$method")
    return Result.succeed({
      kind: "request",
      source: text === "$url" ? "url" : "method",
      name: "",
    })
  if (text === "$request.body" || text === "$request.body#")
    return Result.succeed({ kind: "request", source: "body", name: "" })
  const requestBody = /^\$request\.body#(\/.*)$/su.exec(text)
  if (requestBody !== null && Schema.is(jsonPointerSchema)(requestBody[1]))
    return Result.succeed({ kind: "request", source: "body", name: requestBody[1] })
  const request = /^\$request\.(path|query|header)\.(.+)$/su.exec(text)
  if (request !== null) {
    const source = request[1]
    const name = request[2] ?? ""
    if (source === "header") return requestHeaderSelector(name)
    if (source === "path" || source === "query") return Result.succeed({ kind: "request", source, name })
  }
  return Result.fail("Unsupported HTTP request expression")
}

/** Parses `$response.body#/<ptr>`, `$response.header.<name>` or `$statusCode`. */
export function parseResponseSelector(text: string): Result.Result<ResponseSelector, string> {
  if (text === "$statusCode") return Result.succeed({ kind: "status_code" })
  if (text === "$response.body" || text === "$response.body#") return Result.succeed({ kind: "body", pointer: "" })
  if (text === "$response.bodyText") return Result.succeed({ kind: "body", pointer: "" })
  // Все сообщения шага не по HTTP, списком.
  const messages = /^\$response\.messages(?:#(\/.*)?)?$/su.exec(text)
  if (messages !== null && Schema.is(jsonPointerSchema)(messages[1] ?? ""))
    return Result.succeed({ kind: "body", pointer: messages[1] ?? "" })
  if (text === "$response.bodyLength") return Result.succeed({ kind: "body_length" })
  if (/^\$response\.body\.(?:sha256|sha1|md5)$/u.test(text)) return Result.succeed({ kind: "body_sum" })
  const cookie = /^\$(?:cookies|response\.cookie)\.([^\s()<>@,;:\\"/[\]?={}]+)$/u.exec(text)
  if (cookie !== null) return Result.succeed({ kind: "cookie", name: cookie[1] ?? "" })
  if (text === "$response.headers") return Result.succeed({ kind: "header", name: "" })
  if (text === "$response.redirects") return Result.succeed({ kind: "redirects" })
  if (text === "$response.tls.version" || text === "$response.tls.cipher" || text === "$response.remoteAddress")
    return Result.succeed({
      kind: "connection",
      fact:
        text === "$response.remoteAddress"
          ? "remoteAddress"
          : text === "$response.tls.version"
            ? "tls.version"
            : "tls.cipher",
    })
  if (text === "$response.url") return Result.succeed({ kind: "request", source: "url", name: "" })
  if (text === "$url" || text === "$method" || text.startsWith("$request.")) return parseRequestSelector(text)
  const body = BODY_SELECTOR.exec(text)
  if (body !== null) {
    const [, pointer = ""] = body
    const valid: boolean = Schema.is(jsonPointerSchema)(pointer)
    return valid
      ? Result.succeed({ kind: "body", pointer })
      : Result.fail(`\`${pointer.slice(0, 80)}\` is not a JSON Pointer`)
  }
  const trailer = /^\$response\.trailer\.([^#]+)(?:#\/(\d{1,3}))?$/u.exec(text)
  if (trailer !== null && isHttpHeaderName(trailer[1]!))
    return Result.succeed({ kind: "trailer", name: trailer[1]!.toLowerCase(), at: Number(trailer[2] ?? 0) })
  if (text === "$response.grpc.status") return Result.succeed({ kind: "grpc", part: "status", pointer: "" })
  if (text === "$response.grpc.message") return Result.succeed({ kind: "grpc", part: "message", pointer: "" })
  const details = /^\$response\.grpc\.details(?:#(.*))?$/su.exec(text)
  if (details !== null)
    return Result.map(pointerSuffix(details[1]), (pointer) => ({ kind: "grpc", part: "details", pointer }))
  const header = HEADER_SELECTOR.exec(text)
  if (header !== null) {
    const [, name = ""] = header
    return isHttpHeaderName(name)
      ? Result.succeed({ kind: "header", name: name.toLowerCase() })
      : Result.fail(`\`${name.slice(0, 80)}\` is not a header name`)
  }
  return Result.fail(
    `\`${text.slice(0, 80)}\` is outside the response grammar: use \`$response.body#/<JSON Pointer>\`, \`$response.header.<name>\` or \`$statusCode\``,
  )
}

/** Parses `$session.<name>[#/<JSON Pointer>]` for streaming step outputs. */
const SESSION_OUTPUT_SELECTOR = /^\$session\.([A-Za-z0-9_]{1,32})(?:#(.*))?$/su
export function parseSessionOutputSelector(
  text: string,
): Result.Result<Readonly<{ kind: "session"; name: string; pointer: string }>, string> {
  const match = SESSION_OUTPUT_SELECTOR.exec(text)
  if (match === null)
    return Result.fail(
      `\`${text.slice(0, 80)}\` is not a session output expression: use \`$session.<name>\` or \`$session.<name>#/<JSON Pointer>\``,
    )
  const [, name = "", suffix] = match
  return Result.map(pointerSuffix(suffix), (pointer) => ({ kind: "session" as const, name, pointer }))
}

export const parsed = <A>(parse: (value: A) => Result.Result<unknown, string>) =>
  Schema.makeFilter<A>((value) => {
    const result = parse(value)
    return Result.isSuccess(result) || result.failure
  })

/** The most values one query parameter may list. */
export const QUERY_LIST_MAX = 100
/** The values of a parameter: a query parameter may list several, each a step value of its own. */
export const parameterItems = (value: Json): readonly Json[] =>
  Array.isArray(value) ? (value as readonly Json[]) : [value]

/** A step value on the wire: a JSON literal, or a reference string of the grammar. */
export const stepValueSchema = Schema.Json.check(parsed<Json>(parseStepValue))
/** A value of any shape on the wire: its strings are step values. */
export const stepValuesSchema = Schema.Json.check(parsed<Json>((value) => parseStepValues(value)))
/** A response selector on the wire: a string of the response grammar. */
export const responseExpressionSchema = Schema.String.check(
  Schema.isMaxLength(2100),
  parsed<string>(parseResponseSelector),
)
export const responseSelectorSchema = Schema.Union([responseExpressionSchema, jsonSelectorSchema])
/** A session variable output expression on the wire (streaming steps with `capture`). */
export const sessionOutputExpressionSchema = Schema.String.check(
  Schema.isMaxLength(2100),
  parsed<string>(parseSessionOutputSelector),
)
/** Parses `$stream.<field>[#/<JSON Pointer>]` for normalized streaming step results. */
const STREAM_OUTPUT_SELECTOR =
  /^\$stream\.(text|reasoning|tool_calls|usage(?:\.(?:input_tokens|output_tokens|cache_read_tokens|cache_write_tokens|reasoning_tokens))?|finish)(?:#(.*))?$/su
export function parseStreamOutputSelector(
  text: string,
): Result.Result<Readonly<{ kind: "stream"; field: string; pointer: string }>, string> {
  const match = STREAM_OUTPUT_SELECTOR.exec(text)
  if (match === null)
    return Result.fail(
      `\`${text.slice(0, 80)}\` is not a stream output expression: use \`$stream.text\`, \`$stream.reasoning\`, \`$stream.tool_calls\`, \`$stream.usage.input_tokens\`, \`$stream.usage.output_tokens\` (and \`cache_read_tokens\`, \`cache_write_tokens\`, \`reasoning_tokens\`), \`$stream.finish\` or a \`#/<JSON Pointer>\` suffix`,
    )
  const [, field = "", suffix] = match
  return Result.map(pointerSuffix(suffix), (pointer) => ({ kind: "stream" as const, field, pointer }))
}
export const streamOutputExpressionSchema = Schema.String.check(
  Schema.isMaxLength(2100),
  parsed<string>(parseStreamOutputSelector),
)
/** An output computed from the response: a `$fn` call or a text with one. */
const outputCallSchema = Schema.String.check(
  parsed<string>((text) => (hasCall(text) ? parseStepValue(text) : Result.fail("Not a call"))),
)
export const stepOutputSelectorSchema = Schema.Union([
  responseExpressionSchema,
  outputSelectorSchema,
  sessionOutputExpressionSchema,
  streamOutputExpressionSchema,
  outputCallSchema,
])
/** A reference to an earlier step's output, as `pick` names its array. */
export const stepOutputReferenceSchema = Schema.String.check(
  parsed<string>((text) =>
    Result.flatMap(parseValueReference(text), (reference) =>
      reference.kind === "step_output"
        ? Result.succeed(reference)
        : Result.fail("`pick` draws from an earlier step's output: `$steps.<stepId>.outputs.<name>`"),
    ),
  ),
)

/** A template part: a literal or a `$inputs.<name>` reference. */
export function parseTemplatePart(
  part: string,
): Result.Result<Readonly<{ kind: "literal"; text: string }> | ValueReference, string> {
  if (part.startsWith("$")) return parseValueReference(part)
  const issue = literalIssue(part)
  return issue === undefined ? Result.succeed({ kind: "literal", text: part }) : Result.fail(issue)
}

const comparisonSchema = Schema.Literals(["==", "!=", "<", "<=", ">", ">="])
const criterionLiteralSchema = Schema.Union([
  Schema.String.check(Schema.isMaxLength(4096)),
  Schema.Finite,
  Schema.Boolean,
  Schema.Null,
])
/** Which comparisons order numbers rather than test equality. */
const orders = {
  "==": false,
  "!=": false,
  "<": true,
  "<=": true,
  ">": true,
  ">=": true,
} as const satisfies Record<typeof comparisonSchema.Type, boolean>
/** A comparison of a response selector with a literal; an ordering compares numbers. */
const comparisonCriterionSchema = Schema.Struct({
  left: responseExpressionSchema,
  op: comparisonSchema,
  right: criterionLiteralSchema,
}).check(
  Schema.makeFilter((criterion) => {
    if (orders[criterion.op] && typeof criterion.right !== "number")
      return {
        path: ["right"],
        issue: `\`${criterion.op}\` compares numbers; \`right\` is a number`,
      }
    const issue = literalIssue(criterion.right)
    return issue === undefined || { path: ["right"], issue }
  }),
)
type ComparisonCriterion = typeof comparisonCriterionSchema.Type
/**
 * A success criterion: one comparison of a response selector with a literal, or a
 * presence test. Arazzo writes it as a `simple` condition.
 */
export const successCriterionSchema = Schema.Union([
  comparisonCriterionSchema,
  Schema.Struct({ left: responseExpressionSchema, op: Schema.Literals(["exists", "not_exists"]) }),
])
export type SuccessCriterion = typeof successCriterionSchema.Type

const isComparison = Schema.is(comparisonSchema)
/** Whether a criterion compares the status code with a number. */
export function isStatusCriterion(criterion: SuccessCriterion): criterion is ComparisonCriterion & { right: number } {
  return (
    criterion.left === "$statusCode" &&
    isComparison(criterion.op) &&
    typeof (criterion as ComparisonCriterion).right === "number"
  )
}

/** Whether a status criterion holds for `status`. */
export function statusCriterionHolds(criterion: ComparisonCriterion & { right: number }, status: number): boolean {
  switch (criterion.op) {
    case "==":
      return status === criterion.right
    case "!=":
      return status !== criterion.right
    case "<":
      return status < criterion.right
    case "<=":
      return status <= criterion.right
    case ">":
      return status > criterion.right
    case ">=":
      return status >= criterion.right
  }
}
