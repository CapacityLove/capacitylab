import { samplesSchema } from "../../shared/program/samples.js"
import { setupSchema, teardownSchema } from "./setup-rows.js"
import { jsonSelectorSchema, outputSelectorSchema } from "../../shared/program/json-selector-schema.js"
import { Predicate, Result, Schema } from "effect"
import { workloadInvalidRefusalSchema } from "../../shared/program/secrets.js"
import { trimmedString, withDefault } from "../../shared/program/effect-schema-primitives.js"
import { parseResponseSelector, type ResponseSelector, type SuccessCriterion } from "./business-operations.js"
import {
  gatherUsersSchema,
  groupName,
  setValuesSchema,
  MAX_EVERY_JITTER,
  MAX_LIMIT_TOTAL,
  turnScope,
  type WorkflowCriterion,
} from "../../shared/program/workflow-model.js"
import { parseWorkflowConditionTokens } from "../../shared/program/workflow-conditions.js"
import { pointerKey, refusalIssuesSchema } from "../../shared/program/ids.js"
import {
  streamAccumulateRuleSchema,
  streamAssertConditionSchema,
  streamMatchSchema,
  websocketMatchSchema,
} from "../../shared/program/session-conditions.js"
import { MAX_COLLECT, MAX_COLLECT_COUNT, moveName } from "../../shared/program/program.js"
import { MAX_STEP_TIMEOUT_MS } from "../../shared/program/step-http.js"
import type { HttpMethod } from "./workload.js"

/**
 * The Arazzo form of a Workload: the vocabulary of the import. The document is `arazzo: 1.1.0`;
 * a 1.0.x document that keeps to the same subset imports too.
 */

/** Arazzo versions an import reads: 1.1.x (current) and 1.0.x. */
export const ARAZZO_IMPORT_VERSION = /^1\.[01]\.\d+$/u
/** The version of the one top-level `x-capacitylab-load` block. */
export const ARAZZO_LOAD_SCHEMA = "capacitylab.workload-arazzo/1"
/** The extension key CapacityLab reads; the import strips other `x-` keys. */
export const ARAZZO_LOAD_KEY = "x-capacitylab-load"

/** Methods an `operationPath` may end with: those an OpenAPI path item has a field for. */
const POINTER_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace", "query"]

/** The source, method and path template an `operationPath` names, or why it names none; no method: the step names it. */
export function parseOperationPath(
  text: string,
  sources: string | readonly string[],
): Result.Result<Readonly<{ source: string; method?: HttpMethod; path: string }>, string> {
  const allowed = typeof sources === "string" ? [sources] : sources
  let matchedSource: string | undefined
  let prefix = ""
  for (const candidate of allowed) {
    const candidatePrefix = `{$sourceDescriptions.${candidate}.url}#`
    if (text.startsWith(candidatePrefix)) {
      matchedSource = candidate
      prefix = candidatePrefix
      break
    }
  }
  if (matchedSource === undefined) {
    const names = allowed.map((name) => `\`${name}\``).join(", ")
    return Result.fail(
      `An operationPath reads \`{$sourceDescriptions.<name>.url}#/paths/<path>/<method>\`, naming one of the declared sourceDescriptions (${names})`,
    )
  }
  let pointer: string
  try {
    pointer = decodeURIComponent(text.slice(prefix.length))
  } catch {
    return Result.fail("The operationPath fragment is not valid percent-encoding")
  }
  const match = /^\/paths\/([^/]+)(?:\/([a-z]+))?$/u.exec(pointer)
  const [, token = "", lower] = match ?? []
  if (match === null || (lower !== undefined && !POINTER_METHODS.includes(lower)))
    return Result.fail(
      `An operationPath points at \`#/paths/<path>/<method>\` of an OpenAPI description, <method> one of ${POINTER_METHODS.join(", ")}; for another method end it at the path and write \`${ARAZZO_LOAD_KEY}: {method: PURGE}\` on the step`,
    )
  const path = pointerKey(token)
  return path.startsWith("/")
    ? Result.succeed({ source: matchedSource, ...(lower === undefined ? {} : { method: lower.toUpperCase() }), path })
    : Result.fail("The path of an operationPath starts with `/` (`~1`)")
}

/** Native simple comparisons in workflow control flow, without executing customer code. */
export function parseWorkflowCondition(text: string): Result.Result<WorkflowCriterion, string> {
  return Result.map(parseWorkflowConditionTokens(text), (tokens) => ({
    kind: "expression",
    tokens,
  }))
}

const STATUS_DISJUNCTION = /^\$statusCode == \d{3}(?: \|\| \$statusCode == \d{3})*$/u
/** The statuses of a status disjunction, or `undefined` for another condition. */
export function parseStatusCondition(text: string): readonly [number, ...number[]] | undefined {
  if (!STATUS_DISJUNCTION.test(text)) return undefined
  const [first, ...rest] = text.split(" || ").map((part) => Number(part.slice(15)))
  return first === undefined ? undefined : [first, ...rest]
}

const CONDITION = /^(.+?) (==|!=|<=|>=|<|>) (null|true|false|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|'(?:[^']|'')*')$/su
type ConditionOp = "==" | "!=" | "<" | "<=" | ">" | ">="

function literalOf(text: string): string | number | boolean | null {
  switch (text) {
    case "null":
      return null
    case "true":
      return true
    case "false":
      return false
  }
  return text.startsWith("'") ? text.slice(1, -1).replaceAll("''", "'") : Number(text)
}

/** `<left> <op> <literal>`; the left side is not checked here. */
export function parseComparison(text: string): SuccessCriterion | undefined {
  const [whole, left = "", op = "==", literal = "null"] = CONDITION.exec(text) ?? []
  if (whole === undefined) return undefined
  const right = literalOf(literal)
  if (right !== null) return { left, op: op as ConditionOp, right }
  return op === "!=" ? { left, op: "exists" } : op === "==" ? { left, op: "not_exists" } : undefined
}

/**
 * A `simple` condition as a success criterion: `<selector> <op> <literal>`; `!= null` reads as
 * `exists` and `== null` as `not_exists`. `&&`, functions and other
 * selectors are outside the subset.
 */
export function parseCondition(text: string): Result.Result<SuccessCriterion, string> {
  const expression = parseWorkflowConditionTokens(text)
  if (Result.isSuccess(expression)) {
    const tokens = expression.success
    if (
      !(
        tokens.length === 3 &&
        tokens[0].kind === "reference" &&
        tokens[1]?.kind === "literal" &&
        tokens[2]?.kind === "operator"
      )
    )
      return Result.fail("A compound or runtime-operand condition requires workflow execution")
  }
  const match = CONDITION.exec(text)
  if (match === null)
    return Result.fail(
      "A success criterion is one `simple` condition `<$statusCode | $response.body#/<pointer> | $response.header.<name>> <==|!=|<|<=|>|>=> <number | true | false | null | 'text'>`; `&&` and other expressions are outside the subset",
    )
  const [, left = "", op = "==", literal = "null"] = match
  if (left !== left.trim()) return Result.fail("A success criterion's selector has no surrounding spaces")
  const selector: Result.Result<ResponseSelector, string> = parseResponseSelector(left)
  if (Result.isFailure(selector)) return Result.fail(selector.failure)
  const right = literalOf(literal)
  if (right === null && op === "!=") return Result.succeed({ left, op: "exists" })
  if (right === null && op === "==") return Result.succeed({ left, op: "not_exists" })
  return Result.succeed({ left, op: op as ConditionOp, right })
}

// The refusals of the import.

/** A document without `x-capacitylab-load`: Arazzo alone carries no mix, rate or units. */
export const arazzoLoadDataMissingRefusalSchema = Schema.Struct({
  code: Schema.Literal("arazzo_load_data_missing"),
  message: trimmedString(1, 2000),
})
/** Two steps of one operation that send different requests. */
export const arazzoStepConflictRefusalSchema = Schema.Struct({
  code: Schema.Literal("arazzo_step_conflict"),
  issues: refusalIssuesSchema,
})
/** Every refusal of the import codec; issue pointers point into the Arazzo document. */
export const arazzoImportRefusalSchema = Schema.Union([
  workloadInvalidRefusalSchema,
  arazzoLoadDataMissingRefusalSchema,
  arazzoStepConflictRefusalSchema,
])
export type ArazzoImportRefusal = typeof arazzoImportRefusalSchema.Type

/** The largest Arazzo text an import reads. */
export const ARAZZO_DOCUMENT_MAX_CHARACTERS = 1_048_576

const NAME = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
const TEXT = Schema.String.check(Schema.isMaxLength(65_536))

export const arazzoParameterSchema = Schema.Struct({
  name: NAME,
  // type-shape: preserve native Arazzo wire omission; the internal program uses tagged variants.
  in: Schema.optionalKey(Schema.Literals(["path", "query", "querystring", "header", "cookie"])),
  value: Schema.Json,
})
const documentParameterSchema = arazzoParameterSchema
const documentCriterionSchema = Schema.Struct({
  condition: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8192)),
  // type-shape: native Arazzo omits context for simple conditions.
  context: Schema.optionalKey(TEXT),
  type: Schema.optionalKey(
    Schema.Union([
      Schema.Literals(["simple", "jsonpath", "jmespath"]),
      Schema.Struct({ type: Schema.Literal("jsonpath"), version: Schema.Literal("rfc9535") }),
    ]),
  ),
})
/** Структура шага и действия, которую cli/arazzo/step-blocks.ts вынимает из их `x-capacitylab-load`. */
export const ARAZZO_FLOW_KEY = "x-capacitylab-flow"
export const arazzoActionSchema = Schema.Struct({
  /** Куда уходит действие `end`: из названного цикла или к его следующему проходу. */
  [ARAZZO_FLOW_KEY]: Schema.optionalKey(
    Schema.Struct({
      break: Schema.optionalKey(NAME),
      continue: Schema.optionalKey(NAME),
      stop: Schema.optionalKey(
        Schema.Struct({
          mode: Schema.Literals(["graceful", "now", "mark", "user"]),
          after: Schema.optionalKey(
            Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1_000_000)),
          ),
          verdict: Schema.optionalKey(Schema.Literals(["fail", "inconclusive"])),
          reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1000))),
        }),
      ),
    }),
  ),
  name: NAME,
  type: Schema.Literals(["end", "goto", "retry"]),
  // type-shape: preserve native Arazzo wire omission; the internal program uses tagged variants.
  stepId: Schema.optionalKey(NAME),
  // type-shape: preserve native Arazzo wire omission; the internal program uses tagged variants.
  workflowId: Schema.optionalKey(NAME),
  parameters: withDefault(Schema.Array(documentParameterSchema), []),
  criteria: withDefault(Schema.Array(documentCriterionSchema), []),
  // type-shape: preserve native Arazzo wire omission; the internal program uses tagged variants.
  retryLimit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1000))),
  // type-shape: preserve native Arazzo wire omission; the internal program uses tagged variants.
  retryAfter: Schema.optionalKey(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(3600)),
  ),
})
const documentActionSchema = arazzoActionSchema
/** The keywords are checked by `workflowInputSchemaIssues`. */
export const arazzoInputsSchema = Schema.Record(Schema.String, Schema.Json)
export type ArazzoDocumentAction = typeof documentActionSchema.Type
const documentReplacementSchema = Schema.Struct({
  target: Schema.String.check(Schema.isMaxLength(2048)),
  // type-shape: omitted native targetSelectorType defaults to JSON Pointer for JSON.
  targetSelectorType: Schema.optionalKey(
    Schema.Union([
      Schema.Literals(["jsonpath", "jsonpointer"]),
      Schema.Struct({ type: Schema.Literal("jsonpath"), version: Schema.Literal("rfc9535") }),
      Schema.Struct({ type: Schema.Literal("jsonpointer"), version: Schema.Literal("rfc6901") }),
    ]),
  ),
  // type-shape: `remove` takes a value away and has none of its own.
  value: Schema.optionalKey(Schema.Json),
  mode: Schema.optionalKey(Schema.Literals(["replace", "add", "remove"])),
  when: Schema.optionalKey(Schema.Literal("empty")),
}).check(
  Schema.makeFilter(({ mode, value, when }) => {
    if (when !== undefined && mode !== "remove") return { path: ["when"], issue: "`when` goes with `mode: remove`" }
    if (when !== undefined && value === undefined)
      return { path: ["value"], issue: "`when: empty` looks at `value`: write the expression that may be null" }
    if (mode === "remove" && when === undefined && value !== undefined)
      return { path: ["value"], issue: "`mode: remove` has no `value` without `when: empty`" }
    return mode === "remove" || value !== undefined || { path: ["value"], issue: "A replacement has a `value`" }
  }),
)
/** How long a WebSocket message waits for its reply or expected message when it sets no timeout. */
const DEFAULT_WEBSOCKET_TIMEOUT = "10s"
const websocketTimeoutSchema = withDefault(Schema.Union([Schema.String, Schema.Finite]), DEFAULT_WEBSOCKET_TIMEOUT)
/** `seats` of a room: integers and `"a-b"` ranges. */
const seatsSchema = Schema.Array(Schema.Union([Schema.Int, Schema.String.check(Schema.isMaxLength(16))])).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
)
export const durationSchema = Schema.Union([Schema.String.check(Schema.isMaxLength(32)), Schema.Finite])

/** After a break: attempts in a row, the pauses between them, and what counts as a break. */
export const authoredReconnect = Schema.Struct({
  maxAttempts: Schema.optionalKey(Schema.Int),
  delay: Schema.optionalKey(durationSchema),
  backoff: Schema.optionalKey(Schema.Finite),
  maxDelay: Schema.optionalKey(durationSchema),
  jitter: Schema.optionalKey(Schema.Finite),
  on: Schema.optionalKey(
    Schema.Array(Schema.Union([Schema.Literal("broken"), Schema.Int])).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(16),
    ),
  ),
})
/** A keepalive, tallies, captures and answers: a WebSocket session and a gRPC stream write them the same way. */
export const authoredHeartbeat = Schema.Struct({ every: durationSchema, send: Schema.Json })
export const authoredSendQueue = Schema.Union([Schema.String, Schema.Finite])
export const authoredTally = Schema.Record(Schema.String, websocketMatchSchema)
export const authoredCapture = Schema.Array(
  Schema.Struct({
    when: Schema.optionalKey(websocketMatchSchema),
    /** `first` keeps the first value; the default is the last one. */
    on: Schema.optionalKey(Schema.Literals(["last", "first"])),
    set: Schema.Record(Schema.String, Schema.String),
  }),
).check(Schema.isMinLength(1), Schema.isMaxLength(16))
export const authoredAnswer = Schema.Array(
  Schema.Struct({
    when: websocketMatchSchema,
    send: Schema.Json,
    after: Schema.optionalKey(durationSchema),
    /** Socket.IO: wait for the acknowledgement of this event; `reply` then checks its arguments. */
    ack: Schema.optionalKey(Schema.Literal(true)),
    reply: Schema.optionalKey(websocketMatchSchema),
    timeout: Schema.optionalKey(durationSchema),
    /** A move measured by name in the summary and the report (needs reply). */
    name: Schema.optionalKey(Schema.String),
  }),
).check(Schema.isMinLength(1), Schema.isMaxLength(32))
/** `severity: warn`: a message that did not come is counted under `name` and fails nothing. */
const softFields = {
  severity: Schema.optionalKey(Schema.Literals(["fail", "warn"])),
  name: Schema.optionalKey(Schema.String),
}
const authoredBytes = Schema.Union([
  Schema.Struct({
    hex: Schema.String.check(
      Schema.isPattern(/^(?:[0-9a-fA-F]{2})+$/u, { message: "bytes are written in hex, two digits a byte" }),
    ),
  }),
  Schema.Struct({
    base64: Schema.String.check(
      Schema.isPattern(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u, {
        message: "bytes are written in base64 with its padding",
      }),
    ),
  }),
  Schema.Struct({ file: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)) }),
])
/** Messages of a WebSocket session that may stand in a `repeat`. */
const sessionMessages = [
  Schema.Struct({
    send: Schema.Json,
    /** Socket.IO: wait for the acknowledgement of this event; `reply` then checks its arguments. */
    ack: Schema.optionalKey(Schema.Literal(true)),
    reply: Schema.optionalKey(websocketMatchSchema),
    timeout: websocketTimeoutSchema,
    seats: Schema.optionalKey(seatsSchema),
    /** A move measured by name in the summary and the report (needs reply). */
    name: Schema.optionalKey(Schema.String),
  }),
  /** Wait for a server message without sending one (a welcome, a broadcast). */
  // `name` is kept here only for check to refuse it: nothing sent, nothing to measure.
  Schema.Struct({
    expect: websocketMatchSchema,
    timeout: websocketTimeoutSchema,
    seats: Schema.optionalKey(seatsSchema),
    ...softFields,
  }),
  /** A binary message as it is. */
  Schema.Struct({
    sendBytes: authoredBytes,
    reply: Schema.optionalKey(websocketMatchSchema),
    timeout: websocketTimeoutSchema,
    seats: Schema.optionalKey(seatsSchema),
    name: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    /** A time, or a range such as 5s-20s. */
    hold: durationSchema,
    seats: Schema.optionalKey(seatsSchema),
    name: Schema.optionalKey(Schema.String),
  }),
] as const
/** Wait for several series of messages at once: each counts its own, so mixed ones do not disturb each other. */
const collectMessage = Schema.Struct({
  collect: Schema.Array(
    Schema.Struct({
      match: websocketMatchSchema,
      count: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_COLLECT_COUNT }))),
      timeout: websocketTimeoutSchema,
      /** Moves of the series: to its first message and between the others. */
      first: Schema.optionalKey(moveName),
      next: Schema.optionalKey(moveName),
      /** What every message of the series must satisfy. */
      checks: Schema.optionalKey(websocketMatchSchema),
      /** A message after which the series has no more: the step fails as closed early. */
      stops: Schema.optionalKey(websocketMatchSchema),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_COLLECT)),
})
/** Messages of `onConnected`: only what a client says and waits for right after a connection. */
const connectedMessages = [
  Schema.Struct({
    send: Schema.Json,
    /** Socket.IO: wait for the acknowledgement of this event; `reply` then checks its arguments. */
    ack: Schema.optionalKey(Schema.Literal(true)),
    reply: Schema.optionalKey(websocketMatchSchema),
    timeout: websocketTimeoutSchema,
    name: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ expect: websocketMatchSchema, timeout: websocketTimeoutSchema }),
  Schema.Struct({
    sendBytes: authoredBytes,
    reply: Schema.optionalKey(websocketMatchSchema),
    timeout: websocketTimeoutSchema,
    name: Schema.optionalKey(Schema.String),
  }),
] as const
/** The messages again and again: `count` times, `for` a time or `until` a message comes. */
const repeatSchema = <const Kinds extends ReadonlyArray<Schema.Top>>(kinds: Kinds) =>
  Schema.Struct({
    repeat: Schema.Struct({
      count: Schema.optionalKey(Schema.Int),
      for: Schema.optionalKey(durationSchema),
      until: Schema.optionalKey(websocketMatchSchema),
      max: Schema.optionalKey(Schema.Int),
      every: Schema.optionalKey(durationSchema),
      messages: Schema.Array(Schema.Union(kinds)).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
    }),
  })
const grpcMessages = [
  Schema.Struct({
    send: Schema.Json,
    reply: Schema.optionalKey(websocketMatchSchema),
    timeout: websocketTimeoutSchema,
    name: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ expect: websocketMatchSchema, timeout: websocketTimeoutSchema, ...softFields }),
  Schema.Struct({ hold: durationSchema }),
] as const
/** `messages` of a gRPC stream. */
export const authoredGrpcMessages = Schema.Array(
  Schema.Union([
    ...grpcMessages,
    repeatSchema(grpcMessages),
    Schema.Struct({ halfClose: Schema.Literal(true) }),
    Schema.Struct({ cancel: Schema.Literal(true) }),
  ]),
).check(Schema.isMinLength(1), Schema.isMaxLength(64))

export const streamAccumulateSchema = Schema.Struct({
  text: Schema.optionalKey(
    Schema.Array(streamAccumulateRuleSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  ),
  reasoning: Schema.optionalKey(
    Schema.Array(streamAccumulateRuleSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  ),
})
export const streamFormatSchema = Schema.Literals(["sse", "ndjson"])
const streamPrice = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100_000))
export const streamPricingSchema = Schema.Struct({
  input_per_mtok: Schema.optionalKey(streamPrice),
  output_per_mtok: Schema.optionalKey(streamPrice),
  /** Своей цены нет — кеш идёт по цене входа, рассуждения по цене выхода. */
  cache_read_per_mtok: Schema.optionalKey(streamPrice),
  cache_write_per_mtok: Schema.optionalKey(streamPrice),
  reasoning_per_mtok: Schema.optionalKey(streamPrice),
}).check(
  Schema.makeFilter(
    (pricing) =>
      pricing.input_per_mtok !== undefined ||
      pricing.output_per_mtok !== undefined ||
      "pricing needs input_per_mtok and/or output_per_mtok",
  ),
)
export const streamTransportSchema = Schema.Literals(["auto", "http1", "h2-multiplex"])
export const streamReconnectSchema = Schema.Struct({
  maxAttempts: Schema.Int,
  delay: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32))),
  respectRetry: Schema.optionalKey(Schema.Boolean),
  on: Schema.optionalKey(
    Schema.Array(Schema.Literals(["broken", "eof"])).check(Schema.isMinLength(1), Schema.isMaxLength(2)),
  ),
})
export const streamSendSchema = Schema.Struct({
  method: Schema.optionalKey(Schema.Literals(["get", "post", "put", "patch", "delete"])),
  path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  body: Schema.optionalKey(Schema.Json),
})
export const streamCommandSchema = Schema.Union([
  Schema.Struct({
    send: streamSendSchema,
    statuses: Schema.optionalKey(
      Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(100), Schema.isLessThanOrEqualTo(599))).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(32),
      ),
    ),
    reply: Schema.optionalKey(streamMatchSchema),
    timeout: Schema.optionalKey(durationSchema),
    name: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    expect: streamMatchSchema,
    timeout: Schema.optionalKey(durationSchema),
    name: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    hold: durationSchema,
    name: Schema.optionalKey(Schema.String),
  }),
])
export const authoredStreamObjectSchema = Schema.Struct({
  format: Schema.optionalKey(streamFormatSchema),
  pricing: Schema.optionalKey(streamPricingSchema),
  hold: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32))),
  transport: Schema.optionalKey(streamTransportSchema),
  reconnect: Schema.optionalKey(streamReconnectSchema),
  capture: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        when: Schema.optionalKey(streamMatchSchema),
        on: Schema.optionalKey(Schema.Literals(["last", "first"])),
        set: Schema.Record(Schema.String, Schema.String),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  ),
  error: Schema.optionalKey(Schema.Array(streamMatchSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8))),
  expect: Schema.optionalKey(Schema.Array(streamMatchSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8))),
  tally: Schema.optionalKey(Schema.Record(Schema.String, streamMatchSchema)),
  assert: Schema.optionalKey(
    Schema.Array(streamAssertConditionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  ),
  accumulate: Schema.optionalKey(streamAccumulateSchema),
  commands: Schema.optionalKey(Schema.Array(streamCommandSchema).check(Schema.isMinLength(1), Schema.isMaxLength(64))),
})
export const authoredStreamSchema = Schema.Union([Schema.Literal("sse"), authoredStreamObjectSchema])

export type { StreamCondition, StreamMatch } from "../../shared/program/session-conditions.js"
export type StreamFormat = Schema.Schema.Type<typeof streamFormatSchema>
export type StreamPricing = Schema.Schema.Type<typeof streamPricingSchema>
export type StreamTransport = Schema.Schema.Type<typeof streamTransportSchema>
export type StreamReconnect = Schema.Schema.Type<typeof streamReconnectSchema>
export type StreamSend = Schema.Schema.Type<typeof streamSendSchema>
export type StreamCommand = Schema.Schema.Type<typeof streamCommandSchema>
export type AuthoredStreamObject = Schema.Schema.Type<typeof authoredStreamObjectSchema>
export type AuthoredStream = Schema.Schema.Type<typeof authoredStreamSchema>

const voiceTurnSchema = Schema.Union([
  Schema.Struct({ say: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)) }),
  Schema.Struct({
    listen: Schema.optionalKey(
      Schema.Struct({
        timeout: Schema.optionalKey(durationSchema),
        silence: Schema.optionalKey(durationSchema),
        thresholdDb: Schema.optionalKey(Schema.Finite),
      }),
    ),
  }),
  Schema.Struct({ hold: durationSchema }),
])
const voiceIceServerSchema = Schema.Struct({
  urls: Schema.Union([
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(8),
    ),
  ]),
  username: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  credential: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
})
const authoredVoiceSchema = Schema.Struct({
  livekit: Schema.optionalKey(
    Schema.Struct({
      token: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
      url: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
      host: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253)),
    }),
  ),
  smallwebrtc: Schema.optionalKey(
    Schema.Struct({
      signaling: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
      host: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253)),
      ice: Schema.optionalKey(
        Schema.Struct({
          get: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048))),
          optional: Schema.optionalKey(Schema.Boolean),
          urls: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
          username: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
          credential: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
        }),
      ),
      iceServers: Schema.optionalKey(
        Schema.Array(voiceIceServerSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
      ),
      iceTransportPolicy: Schema.optionalKey(Schema.Literals(["all", "relay"])),
    }),
  ),
  turns: Schema.Array(voiceTurnSchema).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
})
const conditionSchema = Schema.Union([
  Schema.String,
  Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
])
const passes = (least: number) =>
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(least), Schema.isLessThanOrEqualTo(10_000))
const outputNamesSchema = Schema.Array(NAME).check(Schema.isMinLength(1), Schema.isMaxLength(16), Schema.isUnique())
const timesSchema = Schema.Union([passes(0), Schema.String.check(Schema.isMaxLength(1024))])
const stepFlowSchema = Schema.Struct({
  /** Шаг — блок: его список уже разложен в плоский. */
  block: Schema.optionalKey(Schema.Boolean),
  when: Schema.optionalKey(conditionSchema),
  whenEach: Schema.optionalKey(Schema.Boolean),
  group: Schema.optionalKey(groupName),
  successWhen: Schema.optionalKey(conditionSchema),
  failWhen: Schema.optionalKey(conditionSchema),
  /** Спутник: блок, который повторяется рядом с шагами после него; `stopBackground` его кончает. */
  background: Schema.optionalKey(
    Schema.Struct({
      every: durationSchema,
      after: Schema.optionalKey(durationSchema),
      maxTimes: Schema.optionalKey(passes(1)),
    }),
  ),
  stopBackground: Schema.optionalKey(NAME),
  /** Точка сбора: шаг без запроса, на котором итерации ждут партию. */
  gather: Schema.optionalKey(Schema.Struct({ users: gatherUsersSchema, timeout: durationSchema })),
  onError: Schema.optionalKey(Schema.Literals(["end", "continue", "leave", "end-user"])),
  affectsOutcome: Schema.optionalKey(Schema.Boolean),
  /** Блок choose: его шаги — ветки (step-blocks.ts); `branch` — сама ветка. */
  pick: Schema.optionalKey(Schema.Literals(["random", "rotate", "cycle"])),
  /** Чья очередь у `pick: cycle`, `maxTotal` и `atMostEvery`. */
  scope: Schema.optionalKey(turnScope),
  order: Schema.optionalKey(Schema.Literals(["listed", "random"])),
  maxTotal: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MAX_LIMIT_TOTAL)),
  ),
  atMostEvery: Schema.optionalKey(durationSchema),
  jitter: Schema.optionalKey(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(MAX_EVERY_JITTER)),
  ),
  branch: Schema.optionalKey(Schema.Struct({ name: NAME, weight: Schema.Int })),
  /** Значения, которые шаг считает сам: выходы шага в порядке записи. */
  set: Schema.optionalKey(setValuesSchema),
  /** Шаг-пауза без запроса; разбирает cli/pause.ts. */
  pause: Schema.optionalKey(Schema.Json),
  /** Шаг-заглушка: ждёт, как запрос, но в сеть не ходит. */
  simulate: Schema.optionalKey(
    Schema.Struct({
      duration: Schema.Json,
      outcome: Schema.optionalKey(
        Schema.Struct({ fail: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)) }),
      ),
      outputs: Schema.optionalKey(Schema.Record(NAME, Schema.Json)),
    }),
  ),
  retry: Schema.optionalKey(
    Schema.Struct({
      times: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(10)),
      delay: Schema.optionalKey(durationSchema),
      reset: Schema.optionalKey(Schema.Boolean),
      /** Ставит transaction.ts. */
      on: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
  repeat: Schema.optionalKey(
    Schema.Union([
      timesSchema,
      Schema.Struct({
        times: timesSchema,
        max: Schema.optionalKey(passes(1)),
        as: Schema.optionalKey(NAME),
        collect: Schema.optionalKey(outputNamesSchema),
      }),
    ]),
  ),
  foreach: Schema.optionalKey(
    Schema.Struct({
      in: Schema.String,
      as: Schema.optionalKey(NAME),
      max: Schema.optionalKey(passes(1)),
      from: Schema.optionalKey(passes(0)),
      to: Schema.optionalKey(passes(0)),
      concurrency: Schema.optionalKey(passes(1)),
      onError: Schema.optionalKey(Schema.Literals(["end", "continue"])),
    }),
  ),
  /** Вход с элементом foreach; ставит step-blocks.ts. */
  itemInput: Schema.optionalKey(NAME),
  while: Schema.optionalKey(conditionSchema),
  until: Schema.optionalKey(conditionSchema),
  during: Schema.optionalKey(durationSchema),
  maxTimes: Schema.optionalKey(passes(1)),
  maxDuration: Schema.optionalKey(durationSchema),
  /** Цикла — fail или continue, `maxTotal` — skip или end. */
  onLimit: Schema.optionalKey(Schema.Literals(["fail", "continue", "skip", "end"])),
  pace: Schema.optionalKey(durationSchema),
  cut: Schema.optionalKey(Schema.Boolean),
  as: Schema.optionalKey(NAME),
  collect: Schema.optionalKey(outputNamesSchema),
  /** Скрытый вход с номером прохода; ставит step-blocks.ts, если `$loop…index` читают. */
  indexInput: Schema.optionalKey(NAME),
})
const documentStepSchema = Schema.Struct({
  [ARAZZO_FLOW_KEY]: Schema.optionalKey(stepFlowSchema),
  stepId: NAME,
  description: Schema.optionalKey(TEXT),
  timeout: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MAX_STEP_TIMEOUT_MS)),
  ),
  operationPath: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
  operationId: Schema.optionalKey(NAME),
  /**
   * A streaming response (SSE or NDJSON), measured to its first event as well as in full:
   * `"sse"` or `{}` for a default SSE stream, `{hold}` for a feed kept open, plus optional
   * `format`, `capture`, `error`, `expect` and `tally` (sse-events-and-outputs).
   */
  "x-capacitylab-stream": Schema.optionalKey(authoredStreamSchema),
  /** Voice call turns over LiveKit or Pipecat SmallWebRTC (voice-agents): one transport, say/listen/hold clips. */
  "x-capacitylab-voice": Schema.optionalKey(authoredVoiceSchema),
  /** A WebSocket session: messages in order, replies awaited, holds (its `send` values become the body). */
  "x-capacitylab-websocket": Schema.optionalKey(
    Schema.Struct({
      /**
       * A LiveKit participant of the session (livekit-media): on the first server message `when` it gets a token
       * with the session's authorization (GET `token.get`), joins, publishes pre-encoded audio and subscribes.
       */
      media: Schema.optionalKey(
        Schema.Struct({
          livekit: Schema.Struct({
            when: websocketMatchSchema,
            token: Schema.Struct({
              get: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
              pointer: Schema.String.check(Schema.isMaxLength(256)),
            }),
            url: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048))),
            url_pointer: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
            host: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253)),
            publish: Schema.optionalKey(
              Schema.Struct({
                audio: Schema.optionalKey(Schema.Literals(["speech", "tone", "silence"])),
                video: Schema.optionalKey(Schema.Literals(["none", "camera"])),
              }),
            ),
            subscribe: Schema.optionalKey(Schema.Literals(["all", "none", "server"])),
          }),
        }),
      ),
      /** A string, or 1–8 elements each a literal or a whole value (`$inputs`, `$steps`, `$room.id`). */
      subprotocol: Schema.optionalKey(
        Schema.Union([
          Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
          Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))).check(
            Schema.isMinLength(1),
            Schema.isMaxLength(8),
          ),
        ]),
      ),
      /** Binary frames by a protobuf schema of `data`: `send` encodes what the client sends, `receive` decodes the rest. */
      codec: Schema.optionalKey(
        Schema.Struct({
          protobuf: Schema.Struct({
            schema: Schema.String.check(Schema.isMaxLength(64)),
            send: Schema.String.check(Schema.isMaxLength(256)),
            receive: Schema.String.check(Schema.isMaxLength(256)),
          }),
        }),
      ),
      /** A message the client sends on its own every `every` (Phoenix, SignalR keepalives). */
      heartbeat: Schema.optionalKey(authoredHeartbeat),
      sendQueue: Schema.optionalKey(authoredSendQueue),
      /** Pings of the client: the round trip without the application. */
      ping: Schema.optionalKey(
        Schema.Struct({
          every: durationSchema,
          timeout: Schema.optionalKey(durationSchema),
          onTimeout: Schema.optionalKey(Schema.Literals(["count", "close"])),
        }),
      ),
      /** How the client closes the session, and which codes of the server are a good end of it. */
      close: Schema.optionalKey(
        Schema.Struct({
          code: Schema.optionalKey(Schema.Int),
          reason: Schema.optionalKey(Schema.String),
          timeout: Schema.optionalKey(durationSchema),
          expect: Schema.optionalKey(Schema.Array(Schema.Int).check(Schema.isMinLength(1), Schema.isMaxLength(16))),
        }),
      ),
      /** Messages of the server that end the session as a failure (`stream_error`). */
      error: Schema.optionalKey(Schema.Array(websocketMatchSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8))),
      /** Speak Socket.IO over the socket: `x-capacitylab-load.socketio` writes it. */
      socketio: Schema.optionalKey(
        Schema.Struct({
          transport: Schema.optionalKey(Schema.Literals(["websocket", "polling"])),
          namespace: Schema.optionalKey(Schema.String),
          auth: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
        }),
      ),
      /** Refuse a server that did not choose one of the subprotocols offered. */
      strictSubprotocol: Schema.optionalKey(Schema.Boolean),
      /** permessage-deflate without memory between messages; messages shorter than `compressMin` bytes go as they are. */
      compression: Schema.optionalKey(Schema.Literal("deflate")),
      compressMin: Schema.optionalKey(Schema.Int),
      /** After a break: attempts in a row, the pauses between them, and what counts as a break. */
      reconnect: Schema.optionalKey(authoredReconnect),
      /** Sent after every opening, the first one included, before `messages` go on. */
      onConnected: Schema.optionalKey(
        Schema.Array(Schema.Union(connectedMessages)).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
      ),
      /** Incoming frames counted by condition, per step and stage, in the summary. */
      tally: Schema.optionalKey(authoredTally),
      /** Values of matching frames kept as `$session.<name>`. */
      capture: Schema.optionalKey(authoredCapture),
      /** Server messages answered whenever they come, after a delay, measured when `reply` is set. */
      answer: Schema.optionalKey(authoredAnswer),
      /** Only a step that opens a session between steps may have none. */
      messages: withDefault(
        Schema.Array(
          Schema.Union([
            ...sessionMessages,
            collectMessage,
            repeatSchema(sessionMessages),
            /** Wait until every seat of the room whose route has this barrier reaches it. */
            Schema.Struct({
              barrier: Schema.String.check(Schema.isMaxLength(32)),
              timeout: withDefault(durationSchema, "60s"),
              seats: Schema.optionalKey(seatsSchema),
            }),
          ]),
        ).check(Schema.isMaxLength(64)),
        [],
      ),
    }),
  ),
  /** The seats of a room that run this step; the outputs of a one-seat step are `$room.steps` for all. */
  "x-capacitylab-room": Schema.optionalKey(Schema.Struct({ seats: seatsSchema })),
  /** Client behavior of a plain-list step (pauses and retries); parsed by cli/client.ts. */
  "x-capacitylab-client": Schema.optionalKey(Schema.Json),
  // type-shape: preserve native Arazzo wire omission; the internal program uses tagged variants.
  workflowId: Schema.optionalKey(NAME),
  // type-shape: preserve native Arazzo wire omission; the internal program uses tagged variants.
  dependsOn: Schema.optionalKey(Schema.Array(NAME).check(Schema.isMaxLength(1024), Schema.isUnique())),
  // type-shape: preserve native Arazzo wire omission; the internal program uses tagged variants.
  onSuccess: Schema.optionalKey(Schema.Array(documentActionSchema)),
  // type-shape: preserve native Arazzo wire omission; the internal program uses tagged variants.
  onFailure: Schema.optionalKey(Schema.Array(documentActionSchema)),
  parameters: withDefault(Schema.Array(documentParameterSchema).check(Schema.isMaxLength(200)), []),
  requestBody: Schema.optionalKey(
    Schema.Struct({
      contentType: Schema.optionalKey(TEXT),
      payload: Schema.optionalKey(Schema.Json),
      replacements: withDefault(Schema.Array(documentReplacementSchema).check(Schema.isMaxLength(200)), []),
    }),
  ),
  successCriteria: withDefault(Schema.Array(documentCriterionSchema).check(Schema.isMaxLength(100)), []),
  outputs: withDefault(Schema.Record(Schema.String, Schema.Union([Schema.String, outputSelectorSchema])), {}),
}).check(
  Schema.makeFilter(
    (step) =>
      [
        step.operationPath,
        step.operationId,
        step.workflowId,
        step[ARAZZO_FLOW_KEY]?.block,
        step[ARAZZO_FLOW_KEY]?.pause,
        step[ARAZZO_FLOW_KEY]?.simulate,
        step[ARAZZO_FLOW_KEY]?.stopBackground,
        step[ARAZZO_FLOW_KEY]?.gather,
        ...(isSetStep(step) ? [true] : []),
      ].filter(Predicate.isNotUndefined).length === 1 || {
        path: ["operationPath"],
        issue: `A step names exactly one of operationPath, operationId, workflowId, ${ARAZZO_LOAD_KEY}.steps, ${ARAZZO_LOAD_KEY}.pause or ${ARAZZO_LOAD_KEY}.set`,
      },
  ),
)
export type ArazzoDocumentStep = typeof documentStepSchema.Type
/** Шаг, который только считает значения: ни запроса, ни вызова, ни блока. */
export function isSetStep(
  step: Pick<ArazzoDocumentStep, "operationPath" | "operationId" | "workflowId" | typeof ARAZZO_FLOW_KEY>,
): boolean {
  const flow = step[ARAZZO_FLOW_KEY]
  return (
    flow?.set !== undefined &&
    [
      step.operationPath,
      step.operationId,
      step.workflowId,
      flow.block,
      flow.pause,
      flow.stopBackground,
      flow.gather,
    ].every(Predicate.isUndefined)
  )
}
const documentWorkflowSchema = Schema.Struct({
  workflowId: NAME,
  summary: Schema.optionalKey(TEXT),
  description: Schema.optionalKey(TEXT),
  outputs: withDefault(Schema.Record(Schema.String, Schema.Union([Schema.String, jsonSelectorSchema])), {}),
  successActions: withDefault(Schema.Array(documentActionSchema), []),
  failureActions: withDefault(Schema.Array(documentActionSchema), []),
  inputs: Schema.optionalKey(arazzoInputsSchema),
  steps: Schema.NonEmptyArray(documentStepSchema).check(Schema.isMaxLength(1024)),
})
const byWorkflowAndStep = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Json))
export const userStepsSchema = Schema.Struct({
  userSetup: Schema.optionalKey(NAME),
  userTeardown: Schema.optionalKey(NAME),
})
const loadDataSchema = Schema.Struct({
  schema: Schema.Literal(ARAZZO_LOAD_SCHEMA),
  model: Schema.Json,
  mix: Schema.Record(Schema.String, Schema.Json),
  objective: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("none") }),
    Schema.Struct({
      kind: Schema.Literal("preset"),
      preset: Schema.Json,
      knobs: Schema.optionalKey(Schema.Json),
      additions: Schema.optionalKey(Schema.Json),
      intent: Schema.optionalKey(Schema.Json),
    }),
  ]),
  slo: Schema.optionalKey(
    Schema.Struct({
      default: Schema.optionalKey(Schema.Json),
      workflows: withDefault(Schema.Record(Schema.String, Schema.Json), {}),
      aggregate: Schema.optionalKey(Schema.Json),
    }),
  ),
  units: Schema.Record(Schema.String, Schema.Json),
  inputs: withDefault(byWorkflowAndStep, {}),
  secrets: withDefault(Schema.Array(Schema.String), []),
  correlation: Schema.Json,
  journey: Schema.optionalKey(Schema.Json),
  sloSuggestion: Schema.optionalKey(Schema.Json),
  // Stop conditions; validated with the document's names by stop.ts in folder.ts.
  stop: Schema.optionalKey(Schema.Json),
  // Named run profiles (schedule, VUs, stop, gate); validated by profiles.ts in folder.ts.
  runs: Schema.optionalKey(Schema.Json),
  // Where a cloud run's load comes from (the generator's region); validated by region.ts in folder.ts.
  region: Schema.optionalKey(Schema.Json),
  // Several regions with weights instead of one; validated by region.ts in folder.ts.
  regions: Schema.optionalKey(Schema.Json),
  // How many machines of one region share the load; validated by region.ts in folder.ts.
  machines: Schema.optionalKey(Schema.Json),
  // CPUs of a generator machine; validated by region.ts in folder.ts.
  machineSize: Schema.optionalKey(Schema.Json),
  // Where the scenario runs, by name (`--env`); validated by environments.ts in folder.ts.
  environments: Schema.optionalKey(Schema.Json),
  // Capabilities in preview the author agrees to; validated by preview.ts in folder.ts.
  preview: Schema.optionalKey(Schema.Json),
  // Explicitly allow overlapping this run with another active run of the same key on the same host.
  allowOverlap: Schema.optionalKey(Schema.Boolean),
  // The file of details beside the summary; a local run only.
  detail: Schema.optionalKey(Schema.Boolean),
  // The file of raw requests; a local run only.
  samples: Schema.optionalKey(Schema.Union([Schema.Literal(true), samplesSchema])),
  // Advice of `check` turned off, by code and with a reason; validated by lint/index.ts in folder.ts.
  lint: Schema.optionalKey(Schema.Json),
  // Where the report links a trace and the logs; validated by links.ts in folder.ts.
  links: Schema.optionalKey(Schema.Json),
  // Live OTLP export of the run to the client's receiver; validated by telemetry.ts in folder.ts.
  telemetry: Schema.optionalKey(Schema.Json),
  // Queries to the client's Prometheus over the time of the run; validated by server-metrics.ts in folder.ts.
  serverMetrics: Schema.optionalKey(Schema.Json),
  // Client behavior defaults of plain request lists (pauses and retries); parsed by cli/client.ts.
  client: Schema.optionalKey(Schema.Json),
  // Workflows outside the mix: once before and after the load, and in the background at their own rate.
  setup: Schema.optionalKey(setupSchema),
  teardown: Schema.optionalKey(teardownSchema),
  background: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  /** Written by the import: the workflows it made of `userSetup` and `userTeardown`. */
  userSteps: Schema.optionalKey(Schema.Record(Schema.String, userStepsSchema)),
  // A mix workflow whose every iteration is a room of `size` members.
  rooms: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  stepOperations: withDefault(Schema.Record(Schema.String, Schema.Record(Schema.String, NAME)), {}),
  checks: withDefault(byWorkflowAndStep, {}),
  businessRefusals: withDefault(byWorkflowAndStep, {}),
  limits: withDefault(byWorkflowAndStep, {}),
  // type-shape: preserve native Arazzo wire omission; the internal program uses tagged variants.
  execution: Schema.optionalKey(
    Schema.Struct({
      limits: withDefault(Schema.Record(Schema.String, Schema.Json), {}),
      steps: withDefault(byWorkflowAndStep, {}),
    }),
  ),
})
export type ArazzoLoadData = typeof loadDataSchema.Type
/** The document block's own keys; the settings that also stand on lower levels are in cli/arazzo/load-settings.ts. */
export const ARAZZO_LOAD_FIELDS = loadDataSchema.fields
/** Normalized inline Arazzo; local components/default parameters resolve before this decode. */
export const arazzoDocumentSchema = Schema.Struct({
  arazzo: Schema.String,
  /** Arazzo 1.1 identity URI of the document; never fetched. */
  $self: Schema.optionalKey(TEXT),
  info: Schema.Struct({
    title: TEXT,
    summary: Schema.optionalKey(TEXT),
    description: Schema.optionalKey(TEXT),
    version: TEXT,
  }),
  sourceDescriptions: Schema.NonEmptyArray(
    Schema.Struct({
      name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/u)),
      url: TEXT,
      type: Schema.optionalKey(Schema.Literal("openapi")),
    }),
  ).check(
    Schema.isMaxLength(8),
    Schema.makeFilter(
      (items) =>
        new Set(items.map((item) => item.name)).size === items.length || "sourceDescriptions names must be unique",
    ),
  ),
  workflows: Schema.NonEmptyArray(documentWorkflowSchema).check(Schema.isMaxLength(100)),
  [ARAZZO_LOAD_KEY]: loadDataSchema,
})
export type ArazzoDocument = typeof arazzoDocumentSchema.Type
