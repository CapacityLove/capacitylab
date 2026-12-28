import { Predicate, Schema } from "effect"
import { operationIdSchema } from "./test-design-ids"
import { formatDomainValidationIssues } from "./immutable-schema"
import { digest, opaqueId } from "./primitives"

/** Identities and shared primitives of the load model. */
/** Arazzo `workflowId` and `stepId` (1.1 `identifier-strict`): `[A-Za-z0-9_\-]+`, which `$steps.<stepId>` relies on. */
export const ID = "[A-Za-z0-9_-]{1,120}"
export const ID_PATTERN = new RegExp(`^${ID}$`, "u")
/** An input, output or data file name: the same letters, shorter. `$inputs.<name>` and `outputs.<name>` rely on it. */
export const NAME = "[A-Za-z0-9_-]{1,64}"
export const NAME_PATTERN = new RegExp(`^${NAME}$`, "u")
const idMessage = "has 1 to 120 letters, digits, _ and - (Arazzo `[A-Za-z0-9_\\-]+`; no `.`, `:` or spaces)"
/**
 * A business operation id: the key of the mix and the SLO, and the Arazzo `workflowId`. A renamed
 * business operation keeps it.
 */
export const businessOperationIdSchema = Schema.String.check(
  Schema.isPattern(ID_PATTERN, { message: `A business operation id ${idMessage}` }),
).pipe(Schema.brand("business_operation_id"))
/** A step id, unique within its business operation; the Arazzo `stepId`. */
export const stepIdSchema = Schema.String.check(
  Schema.isPattern(ID_PATTERN, { message: `A step id ${idMessage}` }),
).pipe(Schema.brand("step_id"))
/** The id every Workload operation carries, under the same pattern as step ids. */
export const workloadOperationIdSchema = operationIdSchema.check(
  Schema.isPattern(ID_PATTERN, { message: `An operation id ${idMessage}` }),
)

export const resultIdSchema = opaqueId("result")

export const workloadDigestSchema = digest("workload_digest")
export type WorkloadDigest = typeof workloadDigestSchema.Type

/**
 * Operations and the `aggregate` scope share one field (`scope: <operationId> | "aggregate"`),
 * so no Workload operation may be called `aggregate`.
 */
export const AGGREGATE_SCOPE = "aggregate" as const

/** An RFC 6901 JSON Pointer; the empty pointer names the whole document. */
export const jsonPointerSchema = Schema.String.check(
  Schema.isMaxLength(2048),
  Schema.isPattern(/^(?:\/(?:[^~]|~[01])*)*$/u, {
    message: "JSON Pointer must be empty or start with '/' and use only '~0' and '~1' escapes",
  }),
)

/** One key as a reference token of an RFC 6901 pointer: `~` and `/` escaped. */
export const pointerToken = (key: string): string => key.replaceAll("~", "~0").replaceAll("/", "~1")

/** The key a reference token of an RFC 6901 pointer names. */
export const pointerKey = (token: string): string => token.replaceAll("~1", "/").replaceAll("~0", "~")

/** The RFC 6901 pointer of a decoded path, as refusals report issues. */
export function jsonPointer(path: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>): string {
  return path
    .map((segment) => {
      const key = typeof segment === "object" ? segment.key : segment
      return `/${pointerToken(String(key))}`
    })
    .join("")
}

/**
 * The value a JSON Pointer names inside `document`, or `undefined` when it names nothing: only own
 * keys of an object and whole indexes of an array.
 */
export function jsonPointerValue(document: unknown, pointer: string): unknown {
  if (pointer === "") return document
  let current: unknown = document
  for (const token of pointer.slice(1).split("/")) {
    const key = pointerKey(token)
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9]\d*)$/u.test(key)) return undefined
      current = current[Number(key)]
    } else if (Predicate.isObject(current) && Object.hasOwn(current, key)) {
      current = current[key]
    } else {
      return undefined
    }
  }
  return current
}

/** One issue of a typed refusal: where in the input, and what is wrong there. */
const refusalIssueSchema = Schema.Struct({
  pointer: jsonPointerSchema,
  message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
})
export type RefusalIssue = typeof refusalIssueSchema.Type
export const refusalIssuesSchema = Schema.NonEmptyArray(refusalIssueSchema)

/** Schema decode failures as refusal issues with JSON Pointers into the input. */
export function schemaRefusalIssues(error: Schema.SchemaError): readonly RefusalIssue[] {
  return formatDomainValidationIssues(error.issue).map(({ message, path }) => ({
    pointer: jsonPointer(path),
    // The place may be cut to its step or workflow later: the text keeps the name of the field.
    message: message === "Missing key" && path.length > 0 ? `Missing key \`${lastKey(path)}\`` : message,
  }))
}
const lastKey = (path: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>): string => {
  const last = path.at(-1)!
  return String(typeof last === "object" ? last.key : last)
}
