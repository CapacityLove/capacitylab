// JSON Schemas of the formats (authoring.json-schema), made of the schemas that check the input. An Arazzo document is
// checked in several passes, so its authoring form is put together here: the native document, the settings by level and
// the blocks of steps. What a schema cannot say (a weight for every workflow, references) `check` decides.
import { Predicate, Schema } from "effect"
import { LOAD_SETTINGS, type SettingLevel } from "../arazzo/load-settings.js"
import { WIRE_PROTOCOLS } from "../../shared/program/wire.js"
import { defaultsSchema } from "../arazzo/step-defaults.js"
import { profileSchema } from "../profiles.js"
import { ARAZZO_FLOW_KEY, ARAZZO_LOAD_KEY, arazzoDocumentSchema } from "./arazzo.js"
import { DESCRIPTIONS } from "./descriptions.js"
import { loadFolderManifestSchema } from "./load-folder.js"
import { sloPartSchema, workloadModelSchema } from "./workload.js"

export type JsonSchema = { [key: string]: unknown }
const DIALECT = "https://json-schema.org/draft/2020-12/schema"
export const SCHEMAS_URL = "https://capacitylab.dev/schemas"
const CHECK_DECIDES =
  "What this schema cannot express, such as a weight for every workflow or a reference to an existing step, `capacitylab-load check` decides."
/** Repeated parts shorter than this stay in place. */
const SHARED_CHARS = 200

const isObject = (value: unknown): value is JsonSchema => Predicate.isObject(value) && !Array.isArray(value)

const map = (value: unknown, change: (schema: JsonSchema) => JsonSchema): unknown => {
  if (Array.isArray(value)) return value.map((item) => map(item, change))
  if (!isObject(value)) return value
  return change(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, map(item, change)])))
}

const NOT_JSON = JSON.stringify({ type: "string", enum: ["Infinity", "-Infinity", "NaN"] })
/** Effect also lists the texts of numbers JSON has no form for, which a file and an answer never hold; and repeats. */
export const plainNumbers = (schema: unknown) =>
  map(schema, (value) => {
    const forms = value["anyOf"]
    if (!Array.isArray(forms)) return value
    const texts = forms.map((form) => JSON.stringify(form))
    const kept = forms.filter((_, index) => texts[index] !== NOT_JSON && texts.indexOf(texts[index]!) === index)
    const { anyOf: _forms, ...rest } = value
    if (kept.length === forms.length) return value
    return kept.length === 1 ? { ...rest, ...(kept[0] as JsonSchema) } : { ...rest, anyOf: kept }
  }) as JsonSchema

/** The input form of a schema; `error` refuses fields it does not know, as `check` does. */
export function jsonSchemaOf(schema: Schema.Constraint, onExcessProperty: "error" | "ignore" = "error"): JsonSchema {
  const { schema: root, definitions } = Schema.toJsonSchemaDocument(schema as Schema.Codec<unknown>, {
    onExcessProperty,
  })
  return plainNumbers(Object.keys(definitions).length === 0 ? root : { ...root, $defs: definitions })
}

const propertiesOf = (schema: JsonSchema): Record<string, JsonSchema> =>
  isObject(schema["properties"]) ? (schema["properties"] as Record<string, JsonSchema>) : {}
const withProperties = (schema: JsonSchema, properties: Readonly<Record<string, JsonSchema>>): JsonSchema => ({
  ...schema,
  properties: { ...propertiesOf(schema), ...properties },
})
const settingsOf = (level: SettingLevel): Record<string, JsonSchema> =>
  Object.fromEntries([
    ...(level === "source" ? [] : [["defaults", jsonSchemaOf(defaultsSchema)]]),
    ...Object.entries(LOAD_SETTINGS).flatMap(([key, setting]) => {
      const schema = setting.levels[level]
      return schema === undefined ? [] : [[key, jsonSchemaOf(schema as Schema.Constraint)]]
    }),
  ])
const closed = (properties: Readonly<Record<string, JsonSchema>>): JsonSchema => ({
  type: "object",
  properties,
  additionalProperties: false,
})
const recordOf = (item: JsonSchema): JsonSchema => ({ type: "object", additionalProperties: item })
/** An endpoint and a step of another protocol: their fields differ by protocol, and `check` names a wrong one. */
const ENDPOINTS: JsonSchema = { type: "object", additionalProperties: { type: "object" } }
const WIRE_STEP: JsonSchema = { type: "object", properties: { target: { type: "string" } }, required: ["target"] }
const STEP: JsonSchema = { $ref: "#/$defs/step" }
const STEPS: JsonSchema = { type: "array", items: STEP, minItems: 1 }
const REFERENCE = closed({ reference: { type: "string", pattern: "^\\$components\\." }, value: {} })

const LOOP: JsonSchema = { anyOf: [{ const: true }, { type: "string" }] }
const DISABLED: JsonSchema = { type: "string", minLength: 1 }
/** What step-blocks.ts itself puts into the flow of a step. */
const INTERNAL_FLOW = ["block", "branch", "itemInput", "indexInput"]
const INSIDE = closed({ steps: { type: "array", items: STEP } })
const SKIP_OR_STEPS: JsonSchema = { anyOf: [{ const: "skip" }, INSIDE] }

/** A step's `x-capacitylab-load`: what builds the program (step-blocks.ts), `disabled` and the settings of a step. */
const stepBlock = (flow: JsonSchema): JsonSchema =>
  closed({
    ...Object.fromEntries(Object.entries(propertiesOf(flow)).filter(([key]) => !INTERNAL_FLOW.includes(key))),
    steps: STEPS,
    else: INSIDE,
    switch: { type: "string" },
    cases: { type: "object", minProperties: 1, additionalProperties: INSIDE },
    default: SKIP_OR_STEPS,
    choose: {
      type: "array",
      minItems: 1,
      items: {
        ...withProperties(INSIDE, { name: { type: "string" }, weight: { type: "number", minimum: 0 } }),
        required: ["name", "weight"],
      },
    },
    probability: { type: "number", minimum: 0, maximum: 1 },
    disabled: DISABLED,
    ...Object.fromEntries(WIRE_PROTOCOLS.map((protocol) => [protocol, WIRE_STEP])),
    ...settingsOf("step"),
  })

/** Extensions of others are not read, so they are allowed; lists of parameters and actions take a component. */
const native = (schema: JsonSchema): JsonSchema => {
  const lists = Object.fromEntries(
    Object.entries(propertiesOf(schema)).flatMap(([key, item]) =>
      ["parameters", "onSuccess", "onFailure", "successActions", "failureActions"].includes(key) &&
      isObject(item["items"])
        ? [[key, { ...item, items: { anyOf: [item["items"], REFERENCE] } }]]
        : [],
    ),
  )
  if (schema["additionalProperties"] !== false) return schema
  const { [ARAZZO_FLOW_KEY]: flow, ...rest } = { ...propertiesOf(schema), ...lists }
  // `{context, default}` without a selector is a plain reference: arazzo-document.ts names its type.
  if (Object.hasOwn(rest, "context") && Object.hasOwn(rest, "transform")) return { ...schema, required: ["context"] }
  const isStep = Object.hasOwn(rest, "successCriteria")
  return {
    ...schema,
    properties: {
      ...rest,
      ...(flow === undefined
        ? {}
        : { [ARAZZO_LOAD_KEY]: isStep ? stepBlock(flow) : withProperties(flow, { break: LOOP, continue: LOOP }) }),
    },
    // Another tool's extensions are not read; a misspelled one of ours is shown.
    patternProperties: { "^x-(?!capacitylab-)": {} },
  }
}

/** The document as a person writes it. */
export function authoredArazzoSchema(): JsonSchema {
  const document = map(jsonSchemaOf(arazzoDocumentSchema), native) as JsonSchema
  const properties = propertiesOf(document)
  const workflows = properties["workflows"]!
  const workflow = (workflows["items"] ?? {}) as JsonSchema
  const steps = propertiesOf(workflow)["steps"]!
  const step = steps["items"] as JsonSchema
  const block = properties[ARAZZO_LOAD_KEY]!
  const slo = propertiesOf(block)["slo"]!
  const part = jsonSchemaOf(sloPartSchema)
  return {
    ...withProperties(document, {
      arazzo: { type: "string", pattern: "^1\\.[01]\\.\\d+$" },
      components: { type: "object" },
      workflows: {
        type: "array",
        minItems: 1,
        maxItems: workflows["maxItems"],
        items: withProperties(workflow, {
          parameters: { type: "array" },
          steps: STEPS,
          [ARAZZO_LOAD_KEY]: closed({ disabled: DISABLED, ...settingsOf("workflow") }),
        }),
      },
      [ARAZZO_LOAD_KEY]: withProperties(block, {
        model: jsonSchemaOf(workloadModelSchema),
        runs: recordOf(jsonSchemaOf(profileSchema)),
        slo: withProperties(slo, { default: part, aggregate: part, workflows: recordOf(part) }),
        region: { type: "string", pattern: "^[a-z]{3}$" },
        regions: recordOf({ type: "integer", minimum: 1, maximum: 100 }),
        sources: recordOf(closed(settingsOf("source"))),
        endpoints: ENDPOINTS,
        ...settingsOf("document"),
      }),
    }),
    // A document whose every target is an endpoint needs no sourceDescriptions.
    required: (document["required"] as readonly string[]).filter((name) => name !== "sourceDescriptions"),
    $defs: { ...(document["$defs"] as object | undefined), step },
  }
}

/** Adds the descriptions: `<grandparent>.<parent>.<field>` first, then `<parent>.<field>`, then `<field>`. */
export function described(root: JsonSchema, missing: Set<string> = new Set()): JsonSchema {
  const walk = (value: unknown, path: readonly string[]): unknown => {
    if (Array.isArray(value)) return value.map((item) => walk(item, path))
    if (!isObject(value)) return value
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        if (key === "$defs" && isObject(item))
          return [key, Object.fromEntries(Object.entries(item).map(([name, schema]) => [name, walk(schema, [name])]))]
        if (key !== "properties" || !isObject(item)) return [key, walk(item, path)]
        return [
          key,
          Object.fromEntries(
            Object.entries(item).map(([name, schema]) => {
              const at = [...path, name].slice(-3)
              const key = at
                .map((_, index) => at.slice(index).join("."))
                .find((one) => Object.hasOwn(DESCRIPTIONS, one))
              if (key === undefined) missing.add(at.join("."))
              return [
                name,
                { ...(walk(schema, at) as JsonSchema), description: key === undefined ? undefined : DESCRIPTIONS[key] },
              ]
            }),
          ),
        ]
      }),
    )
  }
  return walk(root, []) as JsonSchema
}

/** Definitions of the parts (recursive schemas) go to the root, where their references look for them. */
function lifted(root: JsonSchema): JsonSchema {
  const defs: Record<string, unknown> = {}
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk)
    if (!isObject(value)) return value
    const { $defs, ...rest } = value
    if (isObject($defs)) for (const [name, item] of Object.entries($defs)) defs[name] = walk(item)
    return Object.fromEntries(Object.entries(rest).map(([key, item]) => [key, walk(item)]))
  }
  const body = walk(root) as JsonSchema
  return Object.keys(defs).length === 0 ? body : { ...body, $defs: defs }
}

/** Repeated parts become `$defs`, so the file stays readable. */
export function shared(whole: JsonSchema): JsonSchema {
  const root = lifted(whole)
  const seen = new Map<string, number>()
  const count = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(count)
    if (!isObject(value)) return
    const text = JSON.stringify(value)
    if (text.length >= SHARED_CHARS) seen.set(text, (seen.get(text) ?? 0) + 1)
    if (seen.get(text) === 1 || text.length < SHARED_CHARS) Object.values(value).forEach(count)
  }
  count(root)
  const { $defs: own, ...rest } = root
  const taken = isObject(own) ? own : {}
  const names = new Map<string, string>()
  const defs: Record<string, unknown> = {}
  const put = (value: unknown, isSchema: boolean, hint: string): unknown => {
    if (Array.isArray(value)) return value.map((item) => put(item, isSchema, hint))
    if (!isObject(value)) return value
    const text = JSON.stringify(value)
    const inner = () =>
      Object.fromEntries(
        Object.entries(value).map(([key, item]) =>
          isSchema
            ? [
                key,
                put(
                  item,
                  !["properties", "patternProperties", "$defs", "default", "const", "enum"].includes(key),
                  hint,
                ),
              ]
            : [key, put(item, true, key)],
        ),
      )
    if (!isSchema || (seen.get(text) ?? 0) < 2) return inner()
    let name = names.get(text)
    if (name === undefined) {
      const base = hint.replaceAll(/[^A-Za-z0-9]/gu, "") || "part"
      name = base
      for (let n = 2; Object.hasOwn(defs, name) || Object.hasOwn(taken, name); n++) name = `${base}${n}`
      names.set(text, name)
      defs[name] = undefined
      defs[name] = inner()
    }
    return { $ref: `#/$defs/${name}` }
  }
  const body = put(rest, true, "root") as JsonSchema
  const kept = isObject(own) ? (put(own, false, "") as JsonSchema) : {}
  const all = { ...kept, ...defs }
  return Object.keys(all).length === 0 ? body : { ...body, $defs: all }
}

const published = (path: string, title: string, description: string, schema: JsonSchema): JsonSchema => ({
  $schema: DIALECT,
  $id: `${SCHEMAS_URL}/${path}`,
  title,
  description,
  ...schema,
})

export const arazzoJsonSchema = () =>
  published(
    "load-folder/1/arazzo.json",
    "CapacityLab scenario",
    `The *.arazzo.yaml of a LOAD/ folder. ${CHECK_DECIDES}`,
    shared(described(authoredArazzoSchema())),
  )
export const manifestJsonSchema = () =>
  published(
    "load-folder/1/readme.json",
    "CapacityLab LOAD/README.md front matter",
    `The YAML between the --- lines. ${CHECK_DECIDES}`,
    shared(described(jsonSchemaOf(loadFolderManifestSchema))),
  )
export const formatJsonSchema = (path: string, title: string, schema: Schema.Constraint) =>
  published(path, title, `${title}: new fields are only added.`, shared(jsonSchemaOf(schema, "ignore")))
