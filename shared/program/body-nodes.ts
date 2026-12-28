import { Predicate } from "effect"
import { isJsonSelector } from "./json-selection"

/** The bounds of `$repeat` and `$if` in a request body; the engine holds the same ones. */
export const BODY_NODE_LIMITS = { repeats: 1000, levels: 3 } as const

type JsonObject = Readonly<Record<string, unknown>>
/** A node has exactly these keys: any other object with a `$` key is data, such as a MongoDB query. */
export function bodyNode(value: unknown): "repeat" | "if" | undefined {
  if (!Predicate.isObject(value) || !("value" in value)) return undefined
  const keys = Object.keys(value)
  if (keys.length === 2 && "$if" in value) return "if"
  return "$repeat" in value && (keys.length === 2 || (keys.length === 3 && "join" in value)) ? "repeat" : undefined
}

export function hasBodyNode(value: unknown): boolean {
  if (typeof value !== "object" || value === null || isJsonSelector(value)) return false
  return bodyNode(value) !== undefined || Object.values(value).some(hasBodyNode)
}

/** Whether a value leaves whole as one template: a repeat, or the list or object an `$if` leaves a gap in. */
export const isBodyTemplate = (value: unknown): boolean =>
  bodyNode(value) !== undefined ||
  (typeof value === "object" && value !== null && Object.values(value as JsonObject).some((x) => bodyNode(x) === "if"))
