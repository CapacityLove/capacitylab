import { Predicate, Schema } from "effect"
import { re2Refusal } from "../../shared/program/engine-regex.js"
import { pointerToken } from "../../shared/program/ids.js"

const MAX_ISSUES = 32
const DEFS = "#/$defs/"

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const TypeName = Schema.Literals(["null", "boolean", "object", "array", "number", "string", "integer"])
const Subschema = Schema.Union([Schema.Boolean, Schema.Record(Schema.String, Schema.Json)])
const Subschemas = Schema.Record(Schema.String, Subschema)

/**
 * The JSON Schema keywords the generator engine checks: schemaHolds in
 * generator/engine/internal/workflow/schema.go. The shared corpus testdata/golden/input-schema.json
 * holds a value each of them refuses.
 */
export const inputConstraints = {
  $ref: Schema.String,
  $defs: Subschemas,
  type: Schema.Union([TypeName, Schema.NonEmptyArray(TypeName)]),
  const: Schema.Json,
  enum: Schema.NonEmptyArray(Schema.Json),
  properties: Subschemas,
  required: Schema.Array(Schema.String),
  additionalProperties: Subschema,
  items: Subschema,
  minItems: Count,
  maxItems: Count,
  minLength: Count,
  maxLength: Count,
  pattern: Schema.String,
  minimum: Schema.Finite,
  maximum: Schema.Finite,
  exclusiveMinimum: Schema.Finite,
  exclusiveMaximum: Schema.Finite,
  multipleOf: Schema.Finite.check(Schema.isGreaterThan(0)),
}
export const inputSchemaConstraints: readonly string[] = Object.keys(inputConstraints)

/** Keywords that only describe a value. */
const annotations = {
  $schema: Schema.Literal("https://json-schema.org/draft/2020-12/schema"),
  $comment: Schema.String,
  title: Schema.String,
  description: Schema.String,
  format: Schema.String,
  contentEncoding: Schema.String,
  contentMediaType: Schema.String,
  default: Schema.Json,
  examples: Schema.Array(Schema.Json),
  readOnly: Schema.Boolean,
  writeOnly: Schema.Boolean,
  deprecated: Schema.Boolean,
}
/** Слово только описывает значение. */
export const isSchemaNote = (keyword: string): boolean =>
  Object.hasOwn(annotations, keyword) || keyword.startsWith("x-")

const accepts = new Map(
  Object.entries({ ...inputConstraints, ...annotations }).map(([keyword, schema]) => [keyword, Schema.is(schema)]),
)

export interface WorkflowSchemaIssue {
  readonly pointer: string
  readonly message: string
}

type Node = Readonly<Record<string, unknown>>
const entriesOf = (value: unknown): [string, unknown][] => (Predicate.isObject(value) ? Object.entries(value) : [])

/**
 * What keeps the generator from checking a workflow's input schema, by its place. Refusals contain
 * schema paths and keywords, never supplied values other than a pattern.
 */
export function workflowInputSchemaIssues(root: unknown): readonly WorkflowSchemaIssue[] {
  if (!Predicate.isObject(root)) return [{ pointer: "", message: "Workflow arguments declare an object JSON Schema" }]
  const issues: WorkflowSchemaIssue[] = []
  const add = (pointer: string, message: string): void => {
    if (issues.length < MAX_ISSUES) issues.push({ pointer, message })
  }
  if (root["type"] !== undefined && ![root["type"]].flat().includes("object"))
    add("/type", "Workflow arguments require an object-compatible schema")

  const definitions = new Map(entriesOf(root["$defs"]))
  const targetOf = (node: unknown): unknown => {
    const ref = Predicate.isObject(node) ? node["$ref"] : undefined
    return typeof ref === "string" && ref.startsWith(DEFS) ? definitions.get(ref.slice(DEFS.length)) : undefined
  }
  const refIssue = (node: Node): string | undefined => {
    if (targetOf(node) === undefined) return 'Expected "#/$defs/<name>" of a definition at the root of this schema'
    const seen = new Set<unknown>([node])
    for (let next = targetOf(node); next !== undefined; next = targetOf(next)) {
      if (seen.has(next)) return "Schema reference cycle does not descend into an input value"
      seen.add(next)
    }
    return undefined
  }
  const keywordIssue = (node: Node, keyword: string, value: unknown): string | undefined => {
    const accepted = accepts.get(keyword)
    if (accepted === undefined || (keyword === "$defs" && node !== root))
      return isSchemaNote(keyword)
        ? undefined
        : keyword === "$defs"
          ? "$defs are read only at the root of an input schema"
          : `The generator does not check ${JSON.stringify(keyword)}; an input schema may use: ${inputSchemaConstraints.join(", ")}`
    if (!accepted(value)) return `Invalid value of ${JSON.stringify(keyword)}`
    if (keyword === "$ref") return refIssue(node)
    if (keyword !== "pattern" || typeof value !== "string") return undefined
    const reason = re2Refusal(value)
    return reason === undefined
      ? undefined
      : `Input schema pattern ${JSON.stringify(value)} is not RE2, which the generator requires: ${reason}`
  }
  const walk = (node: unknown, pointer: string): void => {
    if (!Predicate.isObject(node)) return
    for (const [keyword, value] of Object.entries(node)) {
      const at = `${pointer}/${pointerToken(keyword)}`
      const issue = keywordIssue(node, keyword, value)
      if (issue !== undefined) add(at, issue)
      else if (keyword === "properties" || keyword === "$defs")
        for (const [name, child] of entriesOf(value)) walk(child, `${at}/${pointerToken(name)}`)
      else if (keyword === "items" || keyword === "additionalProperties") walk(value, at)
    }
  }
  walk(root, "")
  return issues
}

/** The inputs a workflow declares: the names under its input schema's `properties`; none when that is not an object. */
export function workflowInputNames(schema: unknown): readonly string[] {
  return Predicate.isObject(schema) ? entriesOf(schema["properties"]).map(([name]) => name) : []
}

/**
 * A plain request-list workflow declares only root input property types; a schema with constraints
 * switches the workflow to the structured interpreter. This is active format semantics, not
 * temporal legacy support (#517).
 */
export function workflowInputSchemaHasConstraints(value: unknown): boolean {
  if (!Predicate.isObject(value)) return false
  if (Array.isArray(value["required"]) && value["required"].length > 0) return true
  const only = (node: Node, keywords: readonly string[]): boolean =>
    Object.keys(node).every((key) => keywords.includes(key) || isSchemaNote(key))
  if (!only(value, ["type", "properties", "required"])) return true
  return entriesOf(value["properties"]).some(
    ([, property]) => !Predicate.isObject(property) || !only(property, ["type"]),
  )
}
