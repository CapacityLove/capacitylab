// `x-capacitylab-load.defaults` документа, workflow, блока и шага: значения разворачиваются по шагам до разбора, дальше
// документ выглядит так, будто они написаны у каждого шага. Ближний уровень важнее; свои поля шага важнее любых умолчаний.
import { Predicate, Result, Schema } from "effect"
import {
  ARAZZO_FLOW_KEY,
  ARAZZO_LOAD_KEY,
  decodeStrictResult,
  jsonPointer,
  schemaRefusalIssues,
  type RefusalIssue,
} from "../contracts/index.js"
import { MAX_STEP_TIMEOUT_MS } from "../../shared/program/step-http.js"
import { parseDurationRange } from "../client.js"
import { type Path, ownValue } from "./arazzo-document.js"
import type { BlockLayout, StepNode } from "./step-blocks.js"

type ObjectValue = Readonly<Record<string, unknown>>
const CLIENT_KEY = "x-capacitylab-client"
const FIELDS = ["headers", "query", "timeout", "maxResponseBytes", "pause", "retry", "onError"] as const
/** Уже наследуются сами: их место — уровнем выше. */
const FLAT_SETTINGS = new Set(["redirects", "compression", "timeouts", "cookies", "connections", "auth", "sign"])
/** Шаги, которым не подходят повторы и предел тела ответа. */
const SESSION_KEYS = ["x-capacitylab-stream", "x-capacitylab-websocket", "x-capacitylab-voice"]

const literal = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])
const parameters = Schema.optionalKey(
  Schema.Record(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
    Schema.NullOr(
      Schema.Union([literal, Schema.Struct({ value: literal, source: Schema.optionalKey(Schema.String) })]),
    ),
  ),
)
export const defaultsSchema = Schema.Struct({
  headers: parameters,
  query: parameters,
  timeout: Schema.optionalKey(Schema.NullOr(Schema.String)),
  maxResponseBytes: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  pause: Schema.optionalKey(Schema.Json),
  retry: Schema.optionalKey(Schema.Json),
  onError: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

/** Значение и место, где оно написано. */
type Placed = Readonly<{ value: unknown; at: Path }>
type Parameter = Placed & Readonly<{ name: string; in: "header" | "query"; source?: string }>
type Defaults = Readonly<{
  parameters: ReadonlyMap<string, Parameter>
  fields: ReadonlyMap<string, Placed>
}>
const NONE: Defaults = { parameters: new Map(), fields: new Map() }

const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const objectOf = (value: unknown): ObjectValue => (Predicate.isObject(value) ? (value as ObjectValue) : {})
const blockOf = (value: unknown): ObjectValue => objectOf(objectOf(value)[ARAZZO_LOAD_KEY])
const keyOf = (place: string, name: string) => `${place}:${place === "header" ? name.toLowerCase() : name}`

function withoutDefaults(value: ObjectValue): ObjectValue {
  const { defaults, ...block } = blockOf(value)
  if (defaults === undefined) return value
  const { [ARAZZO_LOAD_KEY]: _block, ...rest } = value
  return Object.keys(block).length === 0 ? rest : { ...rest, [ARAZZO_LOAD_KEY]: block }
}

export type Defaulted = Readonly<{
  issues: readonly RefusalIssue[]
  /** Документ без `defaults`; если их нет — тот же объект. */
  document: ObjectValue
  /** Указатель развёрнутого документа — в написанном. */
  place: (pointer: string) => string
}>

export function applyDefaults(document: ObjectValue, layout: BlockLayout): Defaulted {
  const workflows = listOf(document["workflows"])
  const declared = (value: unknown) => blockOf(value)["defaults"] !== undefined
  if (
    !declared(document) &&
    !workflows.some((workflow) => declared(workflow) || listOf(objectOf(workflow)["steps"]).some(declared))
  )
    return { issues: [], document, place: (pointer) => pointer }

  const issues: RefusalIssue[] = []
  const issue = (path: Path, message: string) => issues.push({ pointer: jsonPointer(path), message })
  const places = new Map<string, string>()
  const root = blockOf(document)
  const sources = listOf(document["sourceDescriptions"]).map((source) => objectOf(source)["name"])
  const components = objectOf(objectOf(document["components"])["parameters"])

  /** Умолчания уровня поверх внешних. */
  const level = (raw: unknown, at: Path, outer: Defaults, workflowId: unknown): Defaults => {
    if (raw === undefined) return outer
    const flat = Object.keys(objectOf(raw)).filter((key) => FLAT_SETTINGS.has(key))
    for (const key of flat)
      issue([...at, key], `\`${key}\` is inherited by itself: write it one level up, next to \`defaults\``)
    if (flat.length > 0) return outer
    const decoded = decodeStrictResult(defaultsSchema, raw)
    if (Result.isFailure(decoded)) {
      for (const { pointer, message } of schemaRefusalIssues(decoded.failure))
        issues.push({ pointer: `${jsonPointer(at)}${pointer}`, message })
      return outer
    }
    const own = decoded.success
    const inputs = objectOf(objectOf(root["inputs"])[String(workflowId)])
    const secret = (value: unknown) =>
      typeof value === "string" &&
      [...value.matchAll(/\$inputs\.([A-Za-z0-9_-]+)/gu)].some(([, name]) => {
        const kinds = (from: ObjectValue) => objectOf(ownValue(from, name!))["kind"] === "secret"
        return workflowId === undefined
          ? Object.values(objectOf(root["inputs"])).some((all) => kinds(objectOf(all)))
          : kinds(inputs)
      })
    const merged = new Map(outer.parameters)
    for (const [field, place] of [
      ["headers", "header"],
      ["query", "query"],
    ] as const)
      for (const [name, entry] of Object.entries(own[field] ?? {})) {
        const here = [...at, field, name]
        const key = keyOf(place, name)
        if (entry === null) {
          merged.delete(key)
          continue
        }
        const { value, source } = Predicate.isObject(entry) ? entry : { value: entry, source: undefined }
        if (typeof value === "string" && value.includes("$steps."))
          issue(here, "A default reads $inputs, never $steps: write this value on the step")
        if (source !== undefined && !sources.includes(source)) issue([...here, "source"], `No source ${source}`)
        if (source === undefined && sources.length > 1 && secret(value))
          issue(here, "A secret goes to one target: write {value: ..., source: <sourceDescription name>}")
        merged.set(key, { name, in: place, value, at: here, ...(source === undefined ? {} : { source }) })
      }
    const fields = new Map(outer.fields)
    for (const name of FIELDS) {
      const value = name === "headers" || name === "query" ? undefined : own[name]
      if (value === null) fields.delete(name)
      else if (value !== undefined) fields.set(name, { value, at: [...at, name] })
    }
    const timeout = own.timeout
    if (typeof timeout === "string") {
      const range = parseDurationRange(timeout, true)
      if (Result.isFailure(range)) issue([...at, "timeout"], `timeout ${range.failure}`)
      else if (range.success.maxMs < 1 || range.success.maxMs > MAX_STEP_TIMEOUT_MS)
        issue([...at, "timeout"], "timeout is from 1ms to 10m")
      else fields.set("timeout", { value: range.success.maxMs, at: [...at, "timeout"] })
    }
    return { parameters: merged, fields }
  }

  // `client` документа — те же умолчания другой записью.
  const client = objectOf(root["client"])
  for (const key of ["pause", "retry"])
    if (client[key] !== undefined && objectOf(root["defaults"])[key] !== undefined)
      issue([ARAZZO_LOAD_KEY, "defaults", key], `\`${key}\` is already in ${ARAZZO_LOAD_KEY}.client: keep one of them`)
  const known = ["pause", "retry"].filter((key) => client[key] !== undefined)
  const base: Defaults = {
    parameters: new Map(),
    fields: new Map(known.map((key) => [key, { value: client[key], at: [ARAZZO_LOAD_KEY, "client", key] }])),
  }
  const top = (workflowId: unknown) => level(root["defaults"], [ARAZZO_LOAD_KEY, "defaults"], base, workflowId)
  level(root["defaults"], [ARAZZO_LOAD_KEY, "defaults"], NONE, undefined)

  const limits: Record<string, ObjectValue> = { ...(objectOf(root["limits"]) as Record<string, ObjectValue>) }
  const nextWorkflows = workflows.map((rawWorkflow, workflowIndex) => {
    if (!Predicate.isObject(rawWorkflow)) return rawWorkflow
    const workflow = rawWorkflow as ObjectValue
    const id = workflow["workflowId"]
    const steps = [...listOf(workflow["steps"])]
    const native = listOf(workflow["parameters"])

    const filled = (step: ObjectValue, at: Path, defaults: Defaults): ObjectValue => {
      const { fields } = defaults
      const out: Record<string, unknown> = { ...step }
      const put = (path: Path, from: Placed) => places.set(jsonPointer([...at, ...path]), jsonPointer(from.at))
      const flow = objectOf(step[ARAZZO_FLOW_KEY])
      const onError = fields.get("onError")
      if (onError !== undefined && flow["onError"] === undefined) {
        out[ARAZZO_FLOW_KEY] = { ...flow, onError: onError.value }
        put([ARAZZO_FLOW_KEY, "onError"], onError)
      }
      // Вызов workflow сам ничего не шлёт.
      if (step["workflowId"] !== undefined) return out
      const timeout = fields.get("timeout")
      if (timeout !== undefined && step["timeout"] === undefined) {
        out["timeout"] = timeout.value
        put(["timeout"], timeout)
      }
      const target = /\$sourceDescriptions\.([A-Za-z0-9_-]+)\./u.exec(
        String(step["operationPath"] ?? step["operationId"] ?? ""),
      )?.[1]
      const written = listOf(step["parameters"])
      const taken = new Set(
        [...native, ...written].map((raw) => {
          const reference = /^\$components\.parameters\.(.+)$/u.exec(String(objectOf(raw)["reference"] ?? ""))?.[1]
          const parameter = reference === undefined ? objectOf(raw) : objectOf(ownValue(components, reference))
          return keyOf(String(parameter["in"]), String(parameter["name"]))
        }),
      )
      const added = [...defaults.parameters].flatMap(([key, parameter]) =>
        taken.has(key) || (parameter.source !== undefined && parameter.source !== (target ?? sources[0]))
          ? []
          : [parameter],
      )
      if (added.length > 0) {
        out["parameters"] = [...written, ...added.map(({ name, in: place, value }) => ({ name, in: place, value }))]
        for (const [offset, parameter] of added.entries()) put(["parameters", written.length + offset], parameter)
      }
      const session = SESSION_KEYS.some((key) => step[key] !== undefined)
      const own = step[CLIENT_KEY]
      if (own === undefined || Predicate.isObject(own)) {
        const next: Record<string, unknown> = { ...objectOf(own) }
        for (const key of ["pause", "retry"]) {
          const inherited = fields.get(key)
          if (inherited === undefined || (key === "retry" && session)) continue
          const mine = next[key]
          if (mine !== undefined && !Predicate.isObject(mine)) continue
          next[key] = Predicate.isObject(inherited.value)
            ? { ...inherited.value, ...objectOf(mine) }
            : (mine ?? inherited.value)
          if (mine === undefined) put([CLIENT_KEY, key], inherited)
        }
        if (Object.keys(next).length > 0) out[CLIENT_KEY] = next
      }
      const largest = fields.get("maxResponseBytes")
      const stepId = step["stepId"]
      if (largest !== undefined && !session && typeof id === "string" && typeof stepId === "string") {
        const ofWorkflow = objectOf(ownValue(limits, id))
        if (ownValue(ofWorkflow, stepId) === undefined) {
          limits[id] = { ...ofWorkflow, [stepId]: { maxResponseBytes: largest.value } }
          places.set(jsonPointer([ARAZZO_LOAD_KEY, "limits", id, stepId]), jsonPointer(largest.at))
        }
      }
      return out
    }
    const visit = (nodes: readonly StepNode[], outer: Defaults): void => {
      for (const { index, steps: inner } of nodes) {
        const step = objectOf(steps[index])
        const at = ["workflows", workflowIndex, "steps", index]
        const own = level(blockOf(step)["defaults"], [...at, ARAZZO_LOAD_KEY, "defaults"], outer, id)
        const flow = objectOf(step[ARAZZO_FLOW_KEY])
        const isBlock =
          flow["block"] === true || ["pause", "stopBackground", "gather"].some((key) => flow[key] !== undefined)
        if (Predicate.isObject(steps[index]))
          steps[index] = isBlock ? withoutDefaults(step) : filled(withoutDefaults(step), at, own)
        visit(inner, own)
      }
    }
    const at = ["workflows", workflowIndex, ARAZZO_LOAD_KEY, "defaults"]
    visit(layout.tree(workflowIndex, steps.length), level(blockOf(workflow)["defaults"], at, top(id), id))
    return { ...withoutDefaults(workflow), steps }
  })

  const { client: _client, defaults: _defaults, ...rest } = root
  const others = Object.fromEntries(Object.entries(client).filter(([key]) => !known.includes(key)))
  const block = {
    ...rest,
    // Незнакомое поле `client` назовёт его собственный разбор.
    ...(root["client"] !== undefined && (known.length === 0 || Object.keys(others).length > 0)
      ? { client: others }
      : {}),
    ...(Object.keys(limits).length === 0 ? {} : { limits }),
  }
  const unique = new Map(issues.map((one) => [`${one.pointer} ${one.message}`, one]))
  return {
    issues: [...unique.values()],
    document: { ...document, workflows: nextWorkflows, [ARAZZO_LOAD_KEY]: block },
    place: (pointer) => {
      for (let end = pointer.length; end > 0; end = pointer.lastIndexOf("/", end - 1)) {
        const found = places.get(pointer.slice(0, end))
        if (found !== undefined) return found
      }
      return pointer
    },
  }
}
