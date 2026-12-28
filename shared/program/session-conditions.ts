/**
 * Conditions on the messages of a WebSocket session and the events of a stream. A document writes them and the plan
 * carries them unchanged, so the authored and the compiled step share these schemas.
 */
import { Predicate, Schema } from "effect"
import { regexSelectorRefusal } from "./engine-regex"
import { jsonPathIssues } from "./json-selection"

const pointer = Schema.String.check(Schema.isMaxLength(1024))
const variable = Schema.String.check(Schema.isMaxLength(32))
const hex = Schema.String.check(
  Schema.isPattern(/^(?:[0-9a-fA-F]{2}){1,4096}$/u, {
    message: "bytes are written in hex, two digits a byte, up to 4096",
  }),
)
const count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_048_576 }))
const refusedBy = (refusal: (text: string) => string | undefined) =>
  Schema.makeFilter<string>((text) => refusal(text) ?? true)
const atLeastOne = (what: string) =>
  Schema.makeFilter<object>((value) => Object.keys(value).length > 0 || `Name at least one of ${what}`)

const rangeSchema = Schema.Struct({
  pointer,
  gt: Schema.optionalKey(Schema.Finite),
  gte: Schema.optionalKey(Schema.Finite),
  lt: Schema.optionalKey(Schema.Finite),
  lte: Schema.optionalKey(Schema.Finite),
}).check(
  Schema.makeFilter(
    (value) =>
      Object.keys(value).length > 1 || "A pointer needs equals, in, present, contains, length, gt, gte, lt or lte",
  ),
)
const bytesSchema = Schema.Struct({
  equals: Schema.optionalKey(hex),
  prefix: Schema.optionalKey(hex),
  length: Schema.optionalKey(count),
  minLength: Schema.optionalKey(count),
  maxLength: Schema.optionalKey(count),
  at: Schema.optionalKey(Schema.Struct({ offset: count, hex })),
}).check(atLeastOne("equals, prefix, length, minLength, maxLength or at"))

/** The kinds of a condition every channel has; the bounds of texts and lists are its own. */
const kindsOf = (text: Schema.Codec<string>, exact: Schema.Codec<string>, listSize: number) => {
  const values = Schema.Array(Schema.Json).check(Schema.isMinLength(1), Schema.isMaxLength(listSize))
  return [
    Schema.Struct({ contains: text }),
    Schema.Struct({ exactly: exact }),
    Schema.Struct({ pointer, equals: Schema.Json }),
    Schema.Struct({ pointer, in: values }),
    Schema.Struct({ pointer, present: Schema.Boolean }),
    /** A string with this text in it. */
    Schema.Struct({ pointer, contains: text }),
    Schema.Struct({ session: variable, equals: Schema.Json }),
    Schema.Struct({ session: variable, in: values }),
    /** A regular expression (RE2) anywhere in the first 64 KiB of the text. */
    Schema.Struct({
      matches: Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(1024),
        refusedBy((pattern) => regexSelectorRefusal(pattern, undefined)?.message),
      ),
    }),
    /** A JSONPath that selects something. */
    Schema.Struct({
      jsonpath: Schema.String.check(
        Schema.isMaxLength(1024),
        refusedBy((path) => jsonPathIssues(path)[0]),
      ),
    }),
    /** The length of a string in characters, or of a list. */
    Schema.Struct({
      pointer,
      length: Schema.Struct({ min: Schema.optionalKey(count), max: Schema.optionalKey(count) }).check(
        atLeastOne("min or max"),
      ),
    }),
    /** The bytes of a message: of a binary one, or of a text in UTF-8. */
    Schema.Struct({ bytes: bytesSchema }),
    /** Bounds of a number: anything else is no match. */
    rangeSchema,
  ] as const
}
const messageKinds = kindsOf(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  64,
)
const eventKinds = [
  Schema.Struct({ event: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)) }),
  ...kindsOf(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
    Schema.String.check(Schema.isMaxLength(1024)),
    32,
  ),
] as const

type Nested<Leaf> = Leaf | { readonly not: Nested<Leaf> } | { readonly any: ReadonlyArray<Nested<Leaf>> }
type MessageCondition = Nested<(typeof messageKinds)[number]["Type"]>
export type StreamCondition = Nested<(typeof eventKinds)[number]["Type"]>

/** What a condition holds inside: `not` one, `any` a few. */
export const insideOf = <Leaf extends object>(condition: Nested<Leaf>): ReadonlyArray<Nested<Leaf>> =>
  "not" in condition
    ? [(condition as { not: Nested<Leaf> }).not]
    : "any" in condition
      ? (condition as { any: ReadonlyArray<Nested<Leaf>> }).any
      : []
const MAX_DEPTH = 4
const MAX_CONDITIONS = 32
const depthOf = (condition: Nested<object>): number =>
  insideOf(condition).reduce((most, inner) => Math.max(most, 1 + depthOf(inner)), 0)
/** A condition with everything it nests. */
export const flatOf = <Leaf extends object>(condition: Nested<Leaf>): ReadonlyArray<Nested<Leaf>> => [
  condition,
  ...insideOf(condition).flatMap(flatOf),
]
const bounded = (match: ReadonlyArray<Nested<object>>): true | string => {
  if (match.some((condition) => depthOf(condition) > MAX_DEPTH)) return `any and not nest at most ${MAX_DEPTH} deep`
  return match.flatMap(flatOf).length <= MAX_CONDITIONS || `At most ${MAX_CONDITIONS} conditions a rule`
}
const anyOf = <A>(inner: Schema.Codec<A>) =>
  Schema.Struct({ any: Schema.Array(inner).check(Schema.isMinLength(2), Schema.isMaxLength(16)) })

/**
 * Which received WebSocket message a step waits for or answers: one containing a text, exactly a
 * text, or a JSON message (or one record of a frame: SignalR \x1e, newline-batched JSON) whose
 * pointer holds a value.
 */
const messageCondition: Schema.Codec<MessageCondition> = Schema.Union([
  ...messageKinds,
  Schema.Struct({ not: Schema.suspend(() => messageCondition) }),
  anyOf(Schema.suspend(() => messageCondition)),
]).annotate({ identifier: "MessageCondition" })
/** One condition, or a list whose conditions all hold. */
export const websocketMatchSchema = Schema.Union([
  messageCondition.check(Schema.makeFilter((condition) => bounded([condition]))),
  Schema.Array(messageCondition).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_CONDITIONS),
    Schema.makeFilter((match) => bounded(match)),
  ),
])
/**
 * One single-kind condition on a streaming event (sse-events-and-outputs): `event` (SSE only) and the kinds of a
 * WebSocket message, read from the raw data of the event.
 */
const eventCondition: Schema.Codec<StreamCondition> = Schema.Union([
  ...eventKinds,
  Schema.Struct({ not: Schema.suspend(() => eventCondition) }),
  anyOf(Schema.suspend(() => eventCondition)),
]).annotate({ identifier: "EventCondition" })
/** Always an object: one condition, or `{all: [...]}` whose conditions all hold. */
export const streamMatchSchema = Schema.Union([
  eventCondition.check(Schema.makeFilter((condition) => bounded([condition]))),
  Schema.Struct({
    all: Schema.Array(eventCondition).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(MAX_CONDITIONS),
      Schema.makeFilter((match) => bounded(match)),
    ),
  }),
])

/** `sendBytes`: a binary message written here or taken from a binary file of `data`; at most 1 MiB. */
export const MAX_SEND_BYTES = 1_048_576

const RICH = ["matches", "jsonpath", "length", "bytes", "not", "any", "gt", "gte", "lt", "lte"]
/** Every condition of a compiled session or stream: only where a match stands, never inside a sent value. */
const conditionsOf = (block: unknown): ReadonlyArray<object> => {
  const out: object[] = []
  const take = (match: unknown): void => {
    if (Array.isArray(match)) return match.forEach(take)
    if (!Predicate.isObject(match)) return
    if ("all" in match) return take(match["all"])
    out.push(...flatOf(match as Nested<object>))
  }
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(walk)
    if (!Predicate.isObject(value)) return
    for (const [key, item] of Object.entries(value)) {
      if (["when", "until", "expect", "error", "match"].includes(key)) take(item)
      else if (key === "reply") take(Predicate.isObject(item) && "match" in item ? item["match"] : item)
      else if (key === "tally") Object.values(Predicate.isObject(item) ? item : {}).forEach(take)
      else if (["capture", "answers", "messages", "commands", "accumulate", "text", "reasoning", "media"].includes(key))
        walk(item)
    }
  }
  walk(block)
  return out
}
export const hasRichConditions = (block: unknown): boolean =>
  conditionsOf(block).some(
    (condition) => RICH.some((key) => key in condition) || ("pointer" in condition && "contains" in condition),
  )
export const hasBytesConditions = (block: unknown): boolean =>
  conditionsOf(block).some((condition) => "bytes" in condition)

/** One final assertion on the normalized streaming result (ai-agent-sse). */
export const streamAssertConditionSchema = Schema.Union([
  Schema.Struct({ pointer: Schema.String.check(Schema.isMaxLength(1024)), equals: Schema.Json }),
  Schema.Struct({
    pointer: Schema.String.check(Schema.isMaxLength(1024)),
    in: Schema.Array(Schema.Json).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  }),
  Schema.Struct({ pointer: Schema.String.check(Schema.isMaxLength(1024)), present: Schema.Boolean }),
  Schema.Struct({
    pointer: Schema.String.check(Schema.isMaxLength(1024)),
    contains: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  }),
])
export const streamAccumulateRuleSchema = Schema.Struct({
  when: Schema.optionalKey(streamMatchSchema),
  pointer: Schema.String.check(Schema.isMaxLength(1024)),
})

export type StreamMatch = typeof streamMatchSchema.Type
