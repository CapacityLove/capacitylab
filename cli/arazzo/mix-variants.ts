// Элемент смеси `{workflow, weight, inputs}` — вариант сценария: тот же workflow под своим именем и с другими входами.
// До разбора он становится обычным workflow документа, поэтому свои у него строки, SLO, слоты и зерно.
import { Predicate, Result, Schema } from "effect"
import { ARAZZO_LOAD_KEY } from "../contracts/arazzo.js"
import { decodeStrictResult } from "../contracts/index.js"
import { nearestName } from "../../shared/analysis/suggest.js"
import { jsonPointer, schemaRefusalIssues, type RefusalIssue } from "../../shared/program/ids.js"

type JsonObject = Readonly<Record<string, unknown>>
const objectOf = (value: unknown): JsonObject =>
  Predicate.isObject(value) && !Array.isArray(value) ? (value as JsonObject) : {}

const variantSchema = Schema.Struct({
  workflow: Schema.String,
  weight: Schema.Finite,
  inputs: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})
const ID = /^[A-Za-z0-9_-]{1,64}$/u
/** Блоки `{<workflow>: …}`: вариант берёт запись своего workflow, если своей у него нет. */
const BLOCKS = [
  ["inputs"],
  ["units"],
  ["checks"],
  ["businessRefusals"],
  ["limits"],
  ["stepOperations"],
  ["rooms"],
  ["slo", "workflows"],
  ["execution", "limits"],
  ["execution", "steps"],
] as const

export type MixVariants = Readonly<{
  document: JsonObject
  issues: readonly RefusalIssue[]
  /** Указатель в развёрнутом документе → место, где это написано. */
  place: (pointer: string) => string
}>

/** Разворачивает варианты; документ без них — тот же объект. */
export function expandMixVariants(document: JsonObject): MixVariants {
  const load = objectOf(document[ARAZZO_LOAD_KEY])
  const mix = objectOf(load["mix"])
  const written = Array.isArray(document["workflows"]) ? (document["workflows"] as readonly unknown[]) : []
  const idOf = (index: number) => objectOf(written[index])["workflowId"]
  const issues: RefusalIssue[] = []
  const variants: { id: string; from: number; source: string; inputs: JsonObject }[] = []
  const weights: Record<string, unknown> = { ...mix }
  for (const [id, item] of Object.entries(mix)) {
    if (!Predicate.isObject(item) || Array.isArray(item)) continue
    const at = [ARAZZO_LOAD_KEY, "mix", id]
    const refuse = (path: readonly string[], message: string) =>
      issues.push({ pointer: jsonPointer([...at, ...path]), message })
    const decoded = decodeStrictResult(variantSchema, item)
    if (Result.isFailure(decoded)) {
      for (const { pointer, message } of schemaRefusalIssues(decoded.failure))
        issues.push({ pointer: `${jsonPointer(at)}${pointer}`, message })
      continue
    }
    const { workflow: source, weight, inputs = {} } = decoded.success
    weights[id] = weight
    const from = written.findIndex((candidate) => objectOf(candidate)["workflowId"] === source)
    if (from < 0) {
      const names = written.map((_, index) => String(idOf(index)))
      const near = nearestName(source, names)
      refuse(["workflow"], `No workflow \`${source}\`${near === undefined ? "" : `: did you mean \`${near}\`?`}`)
      continue
    }
    if (!ID.test(id)) refuse([], "A name of the mix has 1 to 64 letters, digits, _ and -")
    if (id !== source && written.some((_, index) => idOf(index) === id))
      refuse([], `A workflow named \`${id}\` already exists: give the variant another name`)
    const known = Object.keys(objectOf(objectOf(objectOf(written[from])["inputs"])["properties"]))
    for (const name of Object.keys(inputs))
      if (!known.includes(name)) {
        const near = nearestName(name, known)
        refuse(
          ["inputs", name],
          `Workflow \`${source}\` has no input \`${name}\`${near === undefined ? "" : `: did you mean \`${near}\`?`}`,
        )
      }
    variants.push({ id, from, source, inputs })
  }
  if (issues.length > 0 || variants.length === 0) return { document, issues, place: (pointer) => pointer }

  // Сам workflow остаётся, только если у него есть своя доля, роль или его зовут другие.
  const roles = new Set([load["setup"], load["teardown"], ...Object.keys(objectOf(load["background"]))])
  const called = (id: string) =>
    written.some((workflow) =>
      JSON.stringify(objectOf(workflow)).includes(`"workflowId":${JSON.stringify(id)}`)
        ? objectOf(workflow)["workflowId"] !== id ||
          JSON.stringify(objectOf(workflow)["steps"] ?? null).includes(`"workflowId":${JSON.stringify(id)}`)
        : false,
    )
  const gone = new Set(
    variants
      .map(({ source }) => source)
      .filter(
        (source) =>
          (!Object.hasOwn(mix, source) || variants.some(({ id }) => id === source)) &&
          !roles.has(source) &&
          !called(source),
      ),
  )
  const kept = written.flatMap((_, index) => (gone.has(String(idOf(index))) ? [] : [index]))
  const copies = variants.map(({ id, from }) => {
    const workflow = objectOf(written[from])
    return { ...workflow, workflowId: id, summary: `${workflow["summary"] ?? workflow["workflowId"]} (${id})` }
  })
  const blocks = { ...load, mix: weights } as Record<string, unknown>
  for (const [name, inner] of BLOCKS) {
    const outer = objectOf(blocks[name])
    const rows = inner === undefined ? outer : objectOf(outer[inner])
    const own = Object.fromEntries(
      variants.flatMap(({ id, source, inputs }) => {
        const row = (id === source ? undefined : rows[id]) ?? rows[source]
        if (name === "inputs") {
          const values = { ...objectOf(row), ...inputs }
          return Object.keys(values).length === 0 ? [] : [[id, values]]
        }
        return row === undefined ? [] : [[id, row]]
      }),
    )
    const rest = Object.fromEntries(Object.entries(rows).filter(([id]) => !gone.has(id)))
    const next = { ...rest, ...own }
    if (Object.keys(next).length === 0 && Object.keys(rows).length === 0) continue
    blocks[name] = inner === undefined ? next : { ...outer, [inner]: next }
  }
  const origin = [...kept, ...variants.map(({ from }) => from)]
  return {
    document: {
      ...document,
      workflows: [...kept.map((index) => written[index]), ...copies],
      [ARAZZO_LOAD_KEY]: blocks,
    },
    issues,
    place: (pointer) => {
      const step = /^\/workflows\/(\d+)(.*)$/u.exec(pointer)
      if (step !== null) return `/workflows/${origin[Number(step[1])] ?? step[1]}${step[2]}`
      const input = /^\/x-capacitylab-load\/inputs\/([^/]+)\/([^/]+)(.*)$/u.exec(pointer)
      const variant = input === null ? undefined : variants.find(({ id }) => id === input[1])
      if (variant === undefined) return pointer
      return Object.hasOwn(variant.inputs, input![2]!)
        ? `/${ARAZZO_LOAD_KEY}/mix/${variant.id}/inputs/${input![2]}${input![3]}`
        : `/${ARAZZO_LOAD_KEY}/inputs/${variant.source}/${input![2]}${input![3]}`
    },
  }
}
