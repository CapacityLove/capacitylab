import { Predicate, Result, type Schema } from "effect"
import { decodeStrictResult } from "../contracts/index.js"
import {
  ARAZZO_DOCUMENT_MAX_CHARACTERS,
  arazzoActionSchema,
  arazzoInputsSchema,
  workflowInputSchemaIssues,
  arazzoParameterSchema,
  jsonPointer,
  parseWorkflowCondition,
  jsonPathConditionIssues,
  schemaRefusalIssues,
  type RefusalIssue,
} from "../contracts/index.js"
import { actionFieldsIssues } from "./workflow-import.js"

/** The most components one `components` category may hold. */
const MAX_COMPONENTS_PER_CATEGORY = 1000

type ObjectValue = Readonly<Record<string, unknown>>
type Category = "parameters" | "successActions" | "failureActions" | "inputs"
const own = (value: ObjectValue, key: string): unknown => (Object.hasOwn(value, key) ? value[key] : undefined)
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const categories: readonly Category[] = ["inputs", "parameters", "successActions", "failureActions"]

/** Local native reuse resolves once, before execution; no external resolution or eval. */
export function inlineArazzoComponents(document: ObjectValue): Result.Result<ObjectValue, readonly RefusalIssue[]> {
  const issues: RefusalIssue[] = []
  const issue = (pointer: string, message: string) => issues.push({ pointer, message })
  const components = own(document, "components")
  const library = Predicate.isObject(components) ? components : {}
  let expanded = 0
  function charge(value: unknown, at: string): boolean {
    // Resolution visits defaults and definitions as well as their final inline uses.
    // Bound that work separately; the exact final document retains its own character limit.
    const workBudget = 4 * ARAZZO_DOCUMENT_MAX_CHARACTERS
    if (expanded > workBudget) return false
    if (value === undefined) return true
    expanded += JSON.stringify(value).length
    if (expanded <= workBudget) return true
    issue(at, "Local component resolution exceeds its finite expansion size budget")
    return false
  }
  function validate<S extends Schema.ConstraintDecoder<unknown>>(
    schema: S,
    value: unknown,
    at: string,
  ): Result.Result<S["Type"], Schema.SchemaError> {
    const decoded = decodeStrictResult(schema, value)
    if (Result.isFailure(decoded))
      for (const failure of schemaRefusalIssues(decoded.failure)) issue(`${at}${failure.pointer}`, failure.message)
    return decoded
  }
  function validateLibrary(): void {
    if (components !== undefined && !Predicate.isObject(components)) issue("/components", "Expected an object")
    for (const key of Object.keys(library))
      if (!categories.some((category) => key === category))
        issue(`/components/${key}`, "Unsupported component category")
    for (const category of categories) {
      const entries = own(library, category)
      if (entries === undefined) continue
      if (!Predicate.isObject(entries)) {
        issue(`/components/${category}`, "Expected a component map")
        continue
      }
      if (Object.keys(entries).length > MAX_COMPONENTS_PER_CATEGORY)
        issue(`/components/${category}`, `At most ${MAX_COMPONENTS_PER_CATEGORY} components per category`)
      for (const name of Object.keys(entries))
        if (!/^[a-zA-Z0-9.\-_]+$/u.test(name)) issue(`/components/${category}/${name}`, "Invalid native component name")
    }
  }
  validateLibrary()
  function resolve(value: unknown, category: Category, at: string): unknown {
    if (!Predicate.isObject(value) || own(value, "reference") === undefined) return value
    const reference = own(value, "reference")
    const prefix = `$components.${category}.`
    if (typeof reference !== "string" || !reference.startsWith(prefix)) {
      issue(`${at}/reference`, `Expected a document-local ${prefix}<name> reference`)
      return {}
    }
    const entries = own(library, category)
    const name = reference.slice(prefix.length)
    const target = Predicate.isObject(entries) ? own(entries, name) : undefined
    if (!Predicate.isObject(target)) {
      issue(`${at}/reference`, "Unknown local component")
      return {}
    }
    if (!charge(target, at)) return {}
    // Arazzo requires additional Reusable Object fields to be ignored. Only parameter
    // references have a value override; never mutate the shared definition.
    return category === "parameters" && Object.hasOwn(value, "value") ? { ...target, value: value["value"] } : target
  }
  function parameters(value: unknown, at: string): unknown {
    if (!Array.isArray(value)) return value
    const identities = new Set<string>()
    return value.map((parameter: unknown, index) => {
      const path = `${at}/${index}`
      const resolved = resolve(parameter, "parameters", path)
      validate(arazzoParameterSchema, resolved, path)
      if (Predicate.isObject(resolved)) {
        const location = own(resolved, "in")
        const name = own(resolved, "name")
        const identity = JSON.stringify([
          location,
          location === "header" && typeof name === "string" ? name.toLowerCase() : name,
        ])
        if (identities.has(identity))
          issue(
            `${path}/name`,
            `Duplicate resolved parameter name/location${location === "query" ? ": to send several values write them as one list, `value: [a, b]`" : ""}`,
          )
        identities.add(identity)
      }
      return resolved
    })
  }
  function action(value: unknown, category: Category, at: string): unknown {
    const resolved = resolve(value, category, at)
    if (!Predicate.isObject(resolved)) {
      validate(arazzoActionSchema, resolved, at)
      return resolved
    }
    const normalized: ObjectValue = {
      ...resolved,
      ...(resolved["parameters"] === undefined
        ? {}
        : { parameters: parameters(resolved["parameters"], `${at}/parameters`) }),
    }
    const decoded = validate(arazzoActionSchema, normalized, at)
    if (Result.isSuccess(decoded)) {
      actionFieldsIssues(decoded.success, at, issue)
      for (const [index, criterion] of decoded.success.criteria.entries()) {
        if (criterion.type !== undefined && criterion.type !== "simple") {
          if (criterion.context === undefined)
            issue(`${at}/criteria/${index}/context`, "A JSONPath criterion requires a runtime context")
          for (const problem of jsonPathConditionIssues(criterion.condition))
            issue(`${at}/criteria/${index}/condition`, problem)
          continue
        }
        const parsed = parseWorkflowCondition(criterion.condition)
        if (Result.isFailure(parsed)) issue(`${at}/criteria/${index}/condition`, parsed.failure)
      }
    }
    if (category === "successActions" && normalized["type"] === "retry")
      issue(`${at}/type`, "A success action cannot retry")
    return normalized
  }
  function actions(value: unknown, category: Category, at: string): unknown {
    if (!Array.isArray(value)) return value
    const names = new Set<unknown>()
    return value.map((entry: unknown, index) => {
      const normalized = action(entry, category, `${at}/${index}`)
      if (Predicate.isObject(normalized)) {
        const name = normalized["name"]
        if (names.has(name)) issue(`${at}/${index}`, "Duplicate resolved action name")
        names.add(name)
      }
      return normalized
    })
  }
  function inputs(value: unknown, at: string, trail: readonly string[] = []): unknown {
    if (
      !Predicate.isObject(value) ||
      typeof own(value, "$ref") !== "string" ||
      !String(own(value, "$ref")).startsWith("#/components/")
    ) {
      const decoded = validate(arazzoInputsSchema, value, at)
      // A referenced component is checked where it is written.
      if (Result.isSuccess(decoded) && trail.length === 0)
        for (const failure of workflowInputSchemaIssues(decoded.success))
          issue(`${at}${failure.pointer}`, failure.message)
      return Result.isSuccess(decoded) ? decoded.success : value
    }
    const reference = own(value, "$ref")
    const match = typeof reference === "string" ? /^#\/components\/inputs\/([^/]+)$/u.exec(reference) : null
    const name = match?.[1]
    if (name === undefined || trail.includes(name) || trail.length >= 32) {
      issue(`${at}/$ref`, "Expected an acyclic local #/components/inputs/<name> reference (depth <= 32)")
      return {}
    }
    if (Object.keys(value).length !== 1) issue(at, "Input schema $ref siblings are not supported; inline the schema")
    const entries = own(library, "inputs")
    const target = Predicate.isObject(entries) ? own(entries, name) : undefined
    if (target === undefined) {
      issue(`${at}/$ref`, "Unknown local input schema")
      return {}
    }
    if (!charge(target, at)) return {}
    return inputs(target, at, [...trail, name])
  }
  // Validate even unused definitions. Libraries never become independently scheduled traffic.
  for (const category of categories) {
    const entries = own(library, category)
    if (!Predicate.isObject(entries)) continue
    for (const [name, value] of Object.entries(entries)) {
      const at = jsonPointer(["components", category, name])
      if (category === "inputs") inputs(value, at)
      else if (category === "parameters") validate(arazzoParameterSchema, value, at)
      else action(value, category, at)
    }
  }
  function mergeParameters(inherited: unknown, local: unknown): unknown {
    if (!Array.isArray(inherited)) return local
    if (local !== undefined && !Array.isArray(local)) return local
    const key = (value: unknown): string => {
      if (!Predicate.isObject(value)) return ""
      return JSON.stringify([
        value["in"],
        value["in"] === "header" && typeof value["name"] === "string" ? value["name"].toLowerCase() : value["name"],
      ])
    }
    const overrides = new Map(list(local).map((value) => [key(value), value]))
    const parent = new Set(inherited.map(key))
    return [
      ...inherited.map((value: unknown) => overrides.get(key(value)) ?? value),
      ...list(local).filter((value) => !parent.has(key(value))),
    ]
  }
  const workflows = document["workflows"]
  const normalized = {
    ...Object.fromEntries(Object.entries(document).filter(([key]) => key !== "components")),
    workflows: Array.isArray(workflows)
      ? workflows.map((workflow: unknown, index) => {
          if (!Predicate.isObject(workflow)) return workflow
          const at = `/workflows/${index}`
          const defaults = parameters(workflow["parameters"], `${at}/parameters`)
          if (workflow["parameters"] !== undefined && !Array.isArray(defaults))
            issue(`${at}/parameters`, "Expected a parameter list")
          return {
            ...Object.fromEntries(Object.entries(workflow).filter(([key]) => key !== "parameters")),
            ...(workflow["inputs"] === undefined ? {} : { inputs: inputs(workflow["inputs"], `${at}/inputs`) }),
            ...Object.fromEntries(
              ["successActions", "failureActions"]
                .filter((key) => workflow[key] !== undefined)
                .map((key) => [
                  key,
                  actions(
                    workflow[key],
                    key === "successActions" ? "successActions" : "failureActions",
                    `${at}/${key}`,
                  ),
                ]),
            ),
            steps: Array.isArray(workflow["steps"])
              ? workflow["steps"].map((step: unknown, offset) => {
                  if (!Predicate.isObject(step)) return step
                  const path = `${at}/steps/${offset}`
                  const local = parameters(step["parameters"], `${path}/parameters`)
                  const merged = mergeParameters(defaults, local)
                  const bounded = defaults === undefined || charge(merged, path) ? merged : []
                  return {
                    ...step,
                    ...(local === undefined && defaults === undefined ? {} : { parameters: bounded }),
                    ...Object.fromEntries(
                      ["onSuccess", "onFailure"]
                        .filter((key) => step[key] !== undefined)
                        .map((key) => [
                          key,
                          actions(
                            step[key],
                            key === "onSuccess" ? "successActions" : "failureActions",
                            `${path}/${key}`,
                          ),
                        ]),
                    ),
                  }
                })
              : workflow["steps"],
          }
        })
      : workflows,
  }
  if (issues.length === 0 && JSON.stringify(normalized).length > ARAZZO_DOCUMENT_MAX_CHARACTERS)
    issue("/components", "Expanded Arazzo document exceeds its size budget")
  return issues.length > 0 ? Result.fail(issues) : Result.succeed(normalized)
}
