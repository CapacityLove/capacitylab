import { Result, Schema, SchemaIssue, type SchemaAST } from "effect"

export const strictSchemaParseOptions = {
  errors: "all",
  onExcessProperty: "error",
} as const satisfies SchemaAST.ParseOptions

type DomainValidationIssue = {
  readonly message: string
  readonly path: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>
}

/** Whether an own key of an array is something other than an index or its `length`. */
const nonIndexKey = (key: PropertyKey): boolean =>
  key !== "length" && (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= 4_294_967_295)

function hasHole(candidate: readonly unknown[]): boolean {
  for (let index = 0; index < candidate.length; index += 1) if (!Object.hasOwn(candidate, index)) return true
  return false
}

/**
 * Whether an array holds its indices and `length` and nothing else. One without holes whose own
 * keys number exactly `length + 1` can hold nothing else, so only another array is searched key
 * by key: that search, a regular expression per element, was most of a decode's freezing (#2351).
 */
function indexedOnly(candidate: readonly unknown[], keys: readonly PropertyKey[]): boolean {
  if (keys.length === candidate.length + 1 && !hasHole(candidate)) return true
  return !keys.some(nonIndexKey)
}

export function deepFreezeDomain<const Value>(value: Value): Value {
  const visiting = new WeakSet<object>()
  const frozen = new WeakSet<object>()

  const visitArray = (candidate: readonly unknown[]): void => {
    if (!indexedOnly(candidate, Reflect.ownKeys(candidate))) {
      throw new TypeError("Domain arrays may contain only indexed values")
    }
    for (const item of candidate) visit(item)
  }

  const visitRecord = (candidate: object): void => {
    const prototype = Object.getPrototypeOf(candidate) as unknown
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("Domain values may not contain class instances or mutable built-ins")
    }
    // Own keys list strings before symbols (OrdinaryOwnPropertyKeys), so any symbol key is last.
    const keys = Reflect.ownKeys(candidate)
    if (typeof keys.at(-1) === "symbol") {
      throw new TypeError("Domain values may not contain symbol keys")
    }
    for (const key of keys) {
      const descriptor = Reflect.getOwnPropertyDescriptor(candidate, key)
      if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
        throw new TypeError("Domain objects may contain only enumerable data properties")
      }
      visit(descriptor.value)
    }
  }

  const visit = (candidate: unknown): void => {
    if (typeof candidate === "number") {
      if (!Number.isFinite(candidate)) {
        throw new TypeError("Domain numbers must be finite")
      }
      return
    }
    if (candidate === null || typeof candidate === "string" || typeof candidate === "boolean") {
      return
    }
    if (typeof candidate !== "object") {
      throw new TypeError("Domain values may contain only JSON primitives, arrays, and objects")
    }
    if (frozen.has(candidate)) return
    if (visiting.has(candidate)) throw new TypeError("Domain values must be acyclic")

    visiting.add(candidate)
    if (Array.isArray(candidate)) visitArray(candidate)
    else visitRecord(candidate)
    visiting.delete(candidate)
    Object.freeze(candidate)
    frozen.add(candidate)
  }

  visit(value)
  return value
}

export function decodeStrictResult<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  input: unknown,
): Result.Result<S["Type"], Schema.SchemaError> {
  return Schema.decodeUnknownResult(schema, strictSchemaParseOptions)(input).pipe(Result.map(deepFreezeDomain))
}

export function formatDomainValidationIssues(issue: SchemaIssue.Issue): ReadonlyArray<DomainValidationIssue> {
  const formatted = SchemaIssue.makeFormatterStandardSchemaV1()(issue)
  return deepFreezeDomain(
    formatted.issues.map(({ message, path = [] }) => ({
      message,
      path,
    })),
  )
}
