/** JSON helpers of the Arazzo import: extension stripping and where each Workload field came from. */
import { Predicate, type Schema } from "effect"
import {
  ARAZZO_FLOW_KEY,
  ARAZZO_LOAD_KEY,
  jsonPointer,
  isJsonSelector,
  type ArazzoDocument,
} from "../contracts/index.js"
import { socketPayload } from "./session-messages.js"
import type { BlockLayout, StepNode } from "./step-blocks.js"

/** How deep extension stripping descends; deeper values are kept as written. */
const MAX_EXTENSION_STRIP_DEPTH = 64

export type Json = Schema.Json
export type JsonObject = Readonly<Record<string, Json>>
export type Path = readonly PropertyKey[]

export const ownValue = <V>(record: Readonly<Record<string, V>> | undefined, key: string): V | undefined =>
  record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined

const isExtension = (key: string) => key.startsWith("x-")

/** The object without its specification extensions (`x-…`), which the subset ignores. */
function withoutExtensions(value: unknown, keep: readonly string[] = []): unknown {
  if (!Predicate.isObject(value)) return value
  return Object.fromEntries(Object.entries(value).filter(([key]) => !isExtension(key) || keep.includes(key)))
}
const eachWithout = (value: unknown, inner: (item: unknown) => unknown): unknown =>
  Array.isArray(value) ? (value as readonly unknown[]).map(inner) : value

/** Specification extensions are skipped on every Arazzo object but the root's own block. */
export function stripExtensions(document: Readonly<Record<string, unknown>>): unknown {
  const selectedValue = (value: unknown, depth = 0): unknown => {
    if (depth > MAX_EXTENSION_STRIP_DEPTH) return value
    if (isJsonSelector(value))
      return {
        ...(withoutExtensions(value) as Record<string, unknown>),
        type: withoutExtensions(value.type),
      }
    if (Array.isArray(value)) return value.map((item: unknown) => selectedValue(item, depth + 1))
    return Predicate.isObject(value)
      ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, selectedValue(item, depth + 1)]))
      : value
  }
  const parameter = (value: unknown): unknown => {
    const object = withoutExtensions(value)
    return Predicate.isObject(object) && "value" in object
      ? { ...object, value: selectedValue(object["value"]) }
      : object
  }
  const criterion = (value: unknown): unknown => {
    const object = withoutExtensions(value)
    return Predicate.isObject(object) && "type" in object
      ? { ...object, type: withoutExtensions(object["type"]) }
      : object
  }
  const outputs = (object: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> =>
    object["outputs"] === undefined ? {} : { outputs: referenceOutputs(selectedValue(object["outputs"])) }
  // `{context, default}` without a selector is a plain reference: the plan names it `type: value`.
  const referenceOutputs = (value: unknown): unknown =>
    Predicate.isObject(value)
      ? Object.fromEntries(
          Object.entries(value).map(([name, output]) => [
            name,
            Predicate.isObject(output) && "context" in output && !("selector" in output) && !("type" in output)
              ? { ...output, type: "value" }
              : output,
          ]),
        )
      : value
  const action = (value: unknown): unknown => {
    const object = withoutExtensions(value, [ARAZZO_FLOW_KEY])
    if (!Predicate.isObject(object)) return object
    return {
      ...object,
      ...(object["parameters"] === undefined ? {} : { parameters: eachWithout(object["parameters"], parameter) }),
      ...(object["criteria"] === undefined ? {} : { criteria: eachWithout(object["criteria"], criterion) }),
    }
  }
  const actions = (object: Readonly<Record<string, unknown>>, keys: readonly string[]) =>
    Object.fromEntries(
      keys.filter((key) => object[key] !== undefined).map((key) => [key, eachWithout(object[key], action)]),
    )
  // A WebSocket step's messages become its JSON body, element i for message i (null for a hold), so
  // value substitution, secrets and body checks work for them as for any request body.
  const messagesBody = (session: unknown, contentType: string): unknown => {
    if (!Predicate.isObject(session) || !Array.isArray(session["messages"])) return undefined
    return {
      contentType,
      payload: socketPayload(session as Readonly<Record<string, unknown>>),
    }
  }
  const step = (value: unknown): unknown => {
    // The step extensions the subset reads: a streaming response (an LLM stream) and a WebSocket session.
    const object = withoutExtensions(value, [
      "x-capacitylab-stream",
      "x-capacitylab-websocket",
      "x-capacitylab-room",
      "x-capacitylab-client",
      "x-capacitylab-voice",
      ARAZZO_FLOW_KEY,
    ])
    if (!Predicate.isObject(object)) return object
    const load = (value as Readonly<Record<string, unknown>>)[ARAZZO_LOAD_KEY]
    const body = withoutExtensions(
      object["requestBody"] ??
        messagesBody(object["x-capacitylab-websocket"], "application/json") ??
        messagesBody(Predicate.isObject(load) ? load["grpc"] : undefined, "application/grpc"),
    )
    return {
      ...object,
      ...actions(object, ["onSuccess", "onFailure"]),
      ...outputs(object),
      ...(object["parameters"] === undefined ? {} : { parameters: eachWithout(object["parameters"], parameter) }),
      ...(object["successCriteria"] === undefined
        ? {}
        : {
            successCriteria: eachWithout(object["successCriteria"], criterion),
          }),
      ...(Predicate.isObject(body)
        ? {
            requestBody: {
              ...body,
              ...(body["payload"] === undefined ? {} : { payload: selectedValue(body["payload"]) }),
              ...(body["replacements"] === undefined
                ? {}
                : {
                    replacements: eachWithout(body["replacements"], (item) => {
                      const object = parameter(item)
                      return Predicate.isObject(object) && "targetSelectorType" in object
                        ? {
                            ...object,
                            targetSelectorType: withoutExtensions(object["targetSelectorType"]),
                          }
                        : object
                    }),
                  }),
            },
          }
        : object["requestBody"] === undefined
          ? {}
          : { requestBody: body }),
    }
  }
  const workflow = (value: unknown): unknown => {
    const object = withoutExtensions(value)
    return Predicate.isObject(object) && object["steps"] !== undefined
      ? {
          ...object,
          ...actions(object, ["successActions", "failureActions"]),
          ...outputs(object),
          ...(object["parameters"] === undefined ? {} : { parameters: eachWithout(object["parameters"], parameter) }),
          ...(object["inputs"] === undefined ? {} : { inputs: withoutExtensions(object["inputs"]) }),
          steps: eachWithout(object["steps"], step),
        }
      : object
  }
  const root = withoutExtensions(document, [ARAZZO_LOAD_KEY]) as Readonly<Record<string, unknown>>
  return {
    ...root,
    ...(root["components"] === undefined
      ? {}
      : {
          components: Predicate.isObject(root["components"])
            ? Object.fromEntries(
                Object.entries(withoutExtensions(root["components"]) as Readonly<Record<string, unknown>>).map(
                  ([category, values]) => [
                    category,
                    Predicate.isObject(values)
                      ? Object.fromEntries(
                          Object.entries(values).map(([name, value]) => [
                            name,
                            category === "successActions" || category === "failureActions"
                              ? action(value)
                              : category === "parameters"
                                ? parameter(value)
                                : withoutExtensions(value),
                          ]),
                        )
                      : values,
                  ],
                ),
              )
            : root["components"],
        }),
    ...(root["info"] === undefined ? {} : { info: withoutExtensions(root["info"]) }),
    ...(root["sourceDescriptions"] === undefined
      ? {}
      : {
          sourceDescriptions: eachWithout(root["sourceDescriptions"], (item) => withoutExtensions(item)),
        }),
    ...(root["workflows"] === undefined ? {} : { workflows: eachWithout(root["workflows"], workflow) }),
  }
}

/** Место каждого узла в программе workflow и номер его шага в плоском списке документа. */
export const programPlaces = (nodes: readonly StepNode[], at: Path = []): readonly (readonly [Path, number])[] =>
  nodes.flatMap((node, offset) => {
    const here = [...at, ...(node.branch === true ? ["branches", offset] : ["steps", offset])]
    return [[here, node.index] as const, ...programPlaces(node.steps, here)]
  })

/** Where each Workload input field came from in the document: the longest known prefix wins. */
export class Origins {
  private readonly entries = new Map<string, Readonly<{ at: string; rest: boolean }>>()

  set(workload: Path, document: Path, rest = false): void {
    this.entries.set(jsonPointer(workload), { at: jsonPointer(document), rest })
  }

  /** The scheduled `roots` replace the document's own order; a structured one points into its reusable library. */
  workflowRoots(
    document: ArazzoDocument,
    roots: readonly string[],
    structured: ReadonlySet<string>,
    layout: BlockLayout,
  ): void {
    const inline = [...this.entries].filter(([key]) => key.startsWith("/businessOperations/"))
    for (const [key] of inline) this.entries.delete(key)
    // An unknown role workflow has no business operation, so it must not shift the others.
    const known = roots.filter((root) => document.workflows.some(({ workflowId }) => workflowId === root))
    for (const [index, root] of known.entries()) {
      const at = ["businessOperations", index]
      const rootIndex = document.workflows.findIndex((workflow) => workflow.workflowId === root)
      if (!structured.has(root)) {
        const from = jsonPointer(["businessOperations", rootIndex])
        for (const [key, entry] of inline)
          if (key === from || key.startsWith(`${from}/`))
            this.entries.set(`${jsonPointer(at)}${key.slice(from.length)}`, entry)
        continue
      }
      this.set(at, ["workflows", rootIndex])
      this.set([...at, "inputs"], [ARAZZO_LOAD_KEY, "inputs", root], true)
      this.set([...at, "unit"], [ARAZZO_LOAD_KEY, "units", root], true)
      this.set([...at, "program", "limits"], [ARAZZO_LOAD_KEY, "execution", "limits", root])
      for (const [workflowIndex, workflow] of document.workflows.entries()) {
        const path = [...at, "program", "workflows", workflow.workflowId]
        this.set(path, ["workflows", workflowIndex])
        this.set([...path, "inputs"], [ARAZZO_LOAD_KEY, "inputs", workflow.workflowId], true)
        for (const [node, stepIndex] of programPlaces(layout.tree(workflowIndex, workflow.steps.length)))
          this.set([...path, ...node], ["workflows", workflowIndex, "steps", stepIndex])
      }
    }
  }

  /** The document pointer of a Workload input pointer. */
  map = (pointer: string): string => {
    for (let prefix = pointer; ; prefix = prefix.slice(0, Math.max(0, prefix.lastIndexOf("/")))) {
      const entry = this.entries.get(prefix)
      if (entry !== undefined) return entry.rest ? `${entry.at}${pointer.slice(prefix.length)}` : entry.at
      if (prefix === "") return ""
    }
  }
}
