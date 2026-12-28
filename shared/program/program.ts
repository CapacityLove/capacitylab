import { labelsSchema, metadataSchema, planRecordsSchema } from "./observations.js"
import { Schema } from "effect"
import { secretColumnsSchema } from "./secret-table"
import { PlanClient } from "./client"
import { withDefault } from "./effect-schema-primitives"
import {
  bounds,
  QUERY_LIST_MAX,
  inputNameSchema,
  dataNameSchema,
  outputNameSchema,
  businessOperationNameSchema,
  businessUnitSchema,
  stepValueSchema,
  stepValuesSchema,
  successCriterionSchema,
  type SuccessCriterion,
  isStatusCriterion,
  stepOutputSelectorSchema,
  stepOutputReferenceSchema,
} from "./business-expressions"
import { ID, NAME, businessOperationIdSchema, stepIdSchema, jsonPointerSchema } from "./ids"
import { MAX_STEP_TIMEOUT_MS, queryStyleFields, stepHttpSchema } from "./step-http"
import { wireStepSchema } from "./wire"
import { GRPC_MESSAGE_TIMES, stepGrpcFields } from "./grpc"
import { stepChecksSchema } from "./response-checks"
import { accountSecretNameSchema } from "./secrets"
import {
  streamAccumulateRuleSchema,
  streamAssertConditionSchema,
  streamMatchSchema,
  websocketMatchSchema,
} from "./session-conditions"
import { operationIdSchema } from "./test-design-ids"
import { stepEffectSchema } from "./step-effects"
import { storeInputSchemas } from "./stores"
import { makeWorkflowProgramSchema, type Program, type EncodedProgram } from "./workflow-model"

/**
 * Business operations: named customer actions with declarative inputs, requests, success
 * criteria and outputs. Structured Arazzo workflows retain scoped calls, control flow and finite
 * budgets in their program; HTTP leaf summaries are derived for planning and reporting. Ordinary
 * request lists send each step once. Neither form accepts customer executable code.
 */

/** `random` bounds: `max - min + 1` stays a safe integer. */
const RANDOM_LIMIT = 1_000_000_000_000_000
const randomBoundSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(-RANDOM_LIMIT),
  Schema.isLessThanOrEqualTo(RANDOM_LIMIT),
)
const randomFractionSchema = Schema.Finite.check(Schema.isBetween({ minimum: -RANDOM_LIMIT, maximum: RANDOM_LIMIT }))
/** Is the number written with at most `digits` digits after the point, and exact in that unit? */
const fits = (value: number, digits: number): boolean =>
  Number(value.toFixed(digits)) === value && Number.isSafeInteger(Math.round(value * 10 ** digits))
const stringLengthSchema = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4096 }))
const CHOICE_VALUES = 1000
/** `date` offsets in days from the moment of the iteration, at most 100 years either way. */
const DATE_DAYS_LIMIT = 36_500
const dayOffsetSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(-DATE_DAYS_LIMIT),
  Schema.isLessThanOrEqualTo(DATE_DAYS_LIMIT),
)
/** Date formats: `YYYY-MM-DD` and `YYYY-MM-DDTHH:MM:SSZ` (UTC) strings, Unix seconds and milliseconds. */
export const DATE_FORMATS = ["date", "datetime", "unix", "unix_ms"] as const

export const NAUGHTY_SETS = ["unicode", "control", "numbers", "markup", "paths"] as const
const ZIPF_VALUES_MAX = 1_000_000
const zipfPowerSchema = Schema.Finite.check(Schema.isBetween({ minimum: 0.5, maximum: 2 }))
/** Which rows or elements come up more often: the first ones, or by a field. */
const skewFields = {
  skew: Schema.optionalKey(Schema.Struct({ zipf: zipfPowerSchema })),
  weight: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
}
const oneSkew = Schema.makeFilter<Readonly<{ skew?: unknown; weight?: unknown }>>(
  (input) => input.skew === undefined || input.weight === undefined || "Give `skew` or `weight`, not both",
)
/** Why the numbers of a `random` cannot be drawn. */
function distributionIssue(random: {
  readonly min: number
  readonly max: number
  readonly distribution?: "uniform" | "normal" | "exponential" | "zipf"
  readonly mean?: number
  readonly stddev?: number
  readonly zipf?: number
}): string | undefined {
  const { distribution = "uniform", min, max, mean, stddev, zipf } = random
  if (zipf !== undefined && distribution !== "zipf") return "`zipf` is the power of `distribution: zipf`"
  if (stddev !== undefined && distribution !== "normal") return "`stddev` goes with `distribution: normal`"
  if (mean !== undefined && distribution !== "normal" && distribution !== "exponential")
    return "`mean` goes with `distribution: normal` or `exponential`"
  if (distribution === "normal" && (mean === undefined || stddev === undefined))
    return "`distribution: normal` needs `mean` and `stddev`"
  if (distribution === "exponential" && (mean === undefined || mean <= min))
    return "`distribution: exponential` starts at `min` and needs a `mean` above it"
  if (distribution === "zipf" && max - min + 1 > ZIPF_VALUES_MAX)
    return "`distribution: zipf` takes at most 1,000,000 values between `min` and `max`"
  return undefined
}

const FAKE_TYPES = [
  "person",
  "first_name",
  "last_name",
  "full_name",
  "email",
  "phone",
  "username",
  "city",
  "street",
  "postcode",
  "address",
  "country",
  "company",
  "job",
  "word",
  "sentence",
  "paragraph",
  "url",
  "ipv4",
  "ipv6",
  "user_agent",
  "card",
  "iban",
  "birthdate",
] as const
const FAKE_RU_TYPES = ["inn", "inn_org", "kpp", "ogrn", "snils"] as const
/** Types that are objects: read a field, `$inputs.person#/email`. */
export const FAKE_OBJECTS = {
  person: ["first_name", "middle_name", "last_name", "full_name", "gender", "email", "phone", "birthdate", "username"],
  address: ["country", "city", "street", "house", "postcode"],
} as const

/**
 * The closed data generators, evaluated by the generator at each iteration: a UUID,
 * the iteration number, the closed model's user and that user's iteration, a uniform random integer in `[min, max]` (zero-padded to `pad` digits as a
 * string), the current UTC time plus a uniform random whole number of days in `[from, to]` (both
 * default to 0, `to` to `from`) in one of `DATE_FORMATS` (default `date`), a uniformly random
 * element of an earlier step's array output, a secret by name, or a template of literals and
 * `uuid`/`iteration`/`user`/`userIteration`/`random`/`date` inputs of at most 256 characters. Arbitrary code is not a generator: richer data is prepared ahead in a `row` file.
 */
export const dataGeneratorSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("uuid") }),
  Schema.Struct({ kind: Schema.Literal("iteration") }),
  /** Closed model: the user's number from 0, and the number of that user's own iteration from 0. */
  Schema.Struct({ kind: Schema.Literal("user") }),
  Schema.Struct({ kind: Schema.Literal("userIteration") }),
  /** `start + step × n` of the run's iteration, of the user's iteration, or of the reads within one iteration. */
  Schema.Struct({
    kind: Schema.Literal("counter"),
    start: Schema.optionalKey(randomBoundSchema),
    step: Schema.optionalKey(randomBoundSchema),
    max: Schema.optionalKey(randomBoundSchema),
    pad: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
    scope: Schema.optionalKey(Schema.Literals(["run", "user", "iteration"])),
    /** Default `fail`: the iteration fails with `counter_exhausted`. */
    onMax: Schema.optionalKey(Schema.Literals(["stop", "wrap", "fail"])),
  }).check(
    Schema.makeFilter((counter) => counter.step !== 0 || "`counter` needs a `step` other than 0"),
    Schema.makeFilter(
      (counter) =>
        counter.max === undefined ||
        ((counter.step ?? 1) > 0 && counter.max >= (counter.start ?? 0)) ||
        "`max` needs a positive `step` and `max` >= `start`",
    ),
    Schema.makeFilter(
      (counter) =>
        counter.pad === undefined ||
        ((counter.start ?? 0) >= 0 && (counter.step ?? 1) > 0) ||
        "`counter` with `pad` needs numbers from 0 up",
    ),
    Schema.makeFilter(
      (counter) => counter.onMax !== "stop" || (counter.scope ?? "run") === "run" || "`onMax: stop` needs `scope: run`",
    ),
    Schema.makeFilter((counter) => counter.onMax === undefined || counter.max !== undefined || "`onMax` needs `max`"),
  ),
  Schema.Struct({
    kind: Schema.Literal("string"),
    length: Schema.Union([stringLengthSchema, Schema.Tuple([stringLengthSchema, stringLengthSchema])]),
    charset: Schema.optionalKey(Schema.Literals(["alnum", "alpha", "digits", "hex", "lower", "upper", "unicode"])),
    /** Its own characters in place of `charset`. */
    chars: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))),
  }).check(
    Schema.makeFilter(
      ({ length }) =>
        typeof length === "number" || length[0] <= length[1] || "`length: [from, to]` needs `from` <= `to`",
    ),
    Schema.makeFilter(
      (text) => text.charset === undefined || text.chars === undefined || "`chars` replaces `charset`: keep one",
    ),
  ),
  Schema.Struct({
    kind: Schema.Literal("bytes"),
    size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3072 })),
    encoding: Schema.Literals(["hex", "base64", "base64url"]),
  }),
  /** Sign-in with a code (RFC 7636): `{verifier, challenge, method, state, nonce}`, new in every iteration. */
  Schema.Struct({ kind: Schema.Literal("pkce") }),
  /** A one-time code by RFC 6238, or by RFC 4226 with `counter`; computed anew for every attempt. */
  Schema.Struct({
    kind: Schema.Literal("totp"),
    secret: Schema.String.check(
      Schema.isPattern(
        new RegExp(`^\\$(?:inputs\\.${NAME}|steps\\.${ID}\\.outputs\\.${NAME}|user\\.${NAME})(?:#/.*)?$`, "u"),
        {
          message: "`secret` is a reference to the Base32 key: $inputs.<name>, with #/<column> for a row",
        },
      ),
    ),
    digits: Schema.optionalKey(Schema.Literals([6, 7, 8])),
    period: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300 }))),
    algorithm: Schema.optionalKey(Schema.Literals(["sha1", "sha256", "sha512"])),
    /** Seconds added to the clock. */
    offset: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: -300, maximum: 300 }))),
    counter: Schema.optionalKey(stepValueSchema),
    /** Default true: with less than 2 s of the window left the request waits for the next one. */
    waitForWindow: Schema.optionalKey(Schema.Boolean),
  }).check(
    Schema.makeFilter(
      (code) =>
        code.counter === undefined ||
        [code.period, code.offset, code.waitForWindow].every((field) => field === undefined) ||
        "`counter` replaces the clock: drop `period`, `offset` and `waitForWindow`",
    ),
  ),
  /** Plausible data of nobody: a name with its address and login, numbers with right control digits. */
  Schema.Struct({
    kind: Schema.Literal("fake"),
    type: Schema.Literals([...FAKE_TYPES, ...FAKE_RU_TYPES]),
    locale: Schema.optionalKey(Schema.Literals(["en", "ru"])),
    /** The domain of the addresses; without it example.com and example.org. */
    domain: Schema.optionalKey(
      Schema.String.check(
        Schema.isMaxLength(200),
        Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/u, {
          message: "is a domain such as load.example.com",
        }),
      ),
    ),
    unique: Schema.optionalKey(Schema.Literal(true)),
  }).check(
    Schema.makeFilter(({ type, locale, unique, domain }) =>
      FAKE_RU_TYPES.some((ru) => ru === type) && locale !== "ru"
        ? `${type} needs \`locale: ru\``
        : unique && !["email", "username", "phone"].includes(type)
          ? "`unique` goes with email, username and phone"
          : domain === undefined ||
            type === "email" ||
            type === "person" ||
            "`domain` is the domain of an address: it goes with email and person",
    ),
  ),
  Schema.Struct({
    kind: Schema.Literal("choice"),
    values: Schema.Union([
      Schema.Array(Schema.Json).check(Schema.isMinLength(1), Schema.isMaxLength(CHOICE_VALUES)),
      stepOutputReferenceSchema,
    ]),
    weights: Schema.optionalKey(
      Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 }))).check(
        Schema.isMaxLength(CHOICE_VALUES),
      ),
    ),
    /** The value is a list of this many different ones. */
    unique: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: CHOICE_VALUES }))),
  }).check(
    Schema.makeFilter(
      ({ values, weights }) =>
        weights === undefined ||
        ((typeof values === "string" || weights.length === values.length) && weights.some((weight) => weight > 0)) ||
        "`weights` has one weight for each value, at least one above 0",
    ),
    Schema.makeFilter(
      ({ values, weights, unique }) =>
        unique === undefined ||
        typeof values === "string" ||
        unique <= values.filter((_, index) => weights === undefined || (weights[index] ?? 0) > 0).length ||
        "`unique` is more than there are values",
    ),
  ),
  Schema.Struct({
    kind: Schema.Literal("random"),
    min: randomFractionSchema,
    max: randomFractionSchema,
    pad: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(20))),
    /** Default: `uniform`. */
    distribution: Schema.optionalKey(Schema.Literals(["uniform", "normal", "exponential", "zipf"])),
    mean: Schema.optionalKey(Schema.Finite),
    stddev: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
    /** `zipf`: the power, 1 by default. */
    zipf: Schema.optionalKey(zipfPowerSchema),
    /** Digits after the point; the ends are reachable. */
    digits: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 }))),
    as: Schema.optionalKey(Schema.Literals(["number", "string"])),
  }).check(
    Schema.makeFilter((random) => distributionIssue(random) ?? true),
    Schema.makeFilter(
      (random) =>
        [random.min, random.max].every((bound) => fits(bound, random.digits ?? 0)) ||
        "`min` and `max` of `random` have at most `digits` digits after the point (without `digits` they are integers)",
    ),
    Schema.makeFilter(
      (random) =>
        random.pad === undefined ||
        (random.digits === undefined && random.as === undefined) ||
        "`pad` and `digits` do not combine: `as: string` always prints all `digits`",
    ),
    Schema.makeFilter((random) => random.min <= random.max || "`random` needs `min` <= `max`"),
    Schema.makeFilter(
      (random) => random.pad === undefined || random.min >= 0 || "`random` with `pad` needs `min` >= 0",
    ),
  ),
  Schema.Struct({
    kind: Schema.Literal("date"),
    from: Schema.optionalKey(dayOffsetSchema),
    to: Schema.optionalKey(dayOffsetSchema),
    format: Schema.optionalKey(Schema.Literals(DATE_FORMATS)),
  }).check(
    Schema.makeFilter((date) => (date.from ?? 0) <= (date.to ?? date.from ?? 0) || "`date` needs `from` <= `to`"),
  ),
  Schema.Struct({ kind: Schema.Literal("pick"), from: stepOutputReferenceSchema, ...skewFields }).check(oneSkew),
  /** Strings that break applications; `sets` narrows the list. */
  Schema.Struct({
    kind: Schema.Literal("naughty"),
    sets: Schema.optionalKey(
      Schema.NonEmptyArray(Schema.Literals(NAUGHTY_SETS)).check(Schema.isUnique({ message: "Name each set once" })),
    ),
    /** Default: `sequential`. */
    order: Schema.optionalKey(Schema.Literals(["sequential", "random"])),
  }),
  /**
   * An output of the setup workflow, produced once before the load: `from` names its step output,
   * `pick` draws a random element of an array output each iteration.
   */
  Schema.Struct({
    kind: Schema.Literal("setup"),
    from: Schema.String.check(
      Schema.isPattern(new RegExp(`^\\$steps\\.${ID}\\.outputs\\.${NAME}$`, "u"), {
        message:
          "A setup input reads a whole output of the setup workflow: $steps.<stepId>.outputs.<name> (read part of it as $inputs.<input>#/<pointer>)",
      }),
    ),
    pick: Schema.optionalKey(Schema.Boolean),
    /** Которая из нескольких подготовок. */
    workflow: Schema.optionalKey(Schema.String.check(Schema.isPattern(new RegExp(`^${ID}$`, "u")))),
  }),
  Schema.Struct({ kind: Schema.Literal("secret"), name: accountSecretNameSchema }),
  ...storeInputSchemas,
  Schema.Struct({
    kind: Schema.Literal("template"),
    parts: Schema.NonEmptyArray(Schema.String.check(Schema.isMaxLength(bounds.templateCharacters))).check(
      Schema.isMaxLength(20),
    ),
  }),
  /** A row of one `LOAD/data` file; a field is read as `$inputs.<name>#/<column>`. */
  Schema.Struct({
    kind: Schema.Literal("row"),
    data: dataNameSchema,
    /** `once`: file order, never twice in the run; `shuffle`: a new order without repeats every round. */
    order: Schema.Literals(["random", "sequential", "once", "shuffle"]),
    /** Default: `stop` for `once`, `repeat` for the others. */
    onExhausted: Schema.optionalKey(Schema.Literals(["stop", "repeat", "skip"])),
    /** How long a row is held. */
    scope: Schema.optionalKey(Schema.Literals(["iteration", "user", "step"])),
    /** `scope: user`: rows in a row for each user, one an iteration. */
    block: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))),
    /** The value is a list of this many different rows. */
    count: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    /** The whole table as a list. */
    all: Schema.optionalKey(Schema.Literal(true)),
    /** A "row" is all rows with one value of this column: `{key, rows}`. */
    groupBy: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
    /** Written by the folder from `secretData` of README.md; the plan has it as `secretData` of its own. */
    secretTable: Schema.optionalKey(secretColumnsSchema),
    ...skewFields,
  }).check(
    oneSkew,
    Schema.makeFilter(
      (row) =>
        (row.skew === undefined && row.weight === undefined) ||
        (row.order === "random" && row.all === undefined) ||
        "`skew` and `weight` say how often a row comes up: they need `order: random` without `all`",
    ),
    Schema.makeFilter(
      (row) =>
        row.weight === undefined || row.groupBy === undefined || "`weight` is a column of one row: drop `groupBy`",
    ),
    Schema.makeFilter(
      (row) =>
        row.secretTable === undefined ||
        [row.count, row.all, row.groupBy, row.weight].every((field) => field === undefined) ||
        "a secret table gives one row at a time: drop `count`, `all`, `groupBy` and `weight`",
    ),
    Schema.makeFilter(
      (row) =>
        row.all === undefined ||
        [row.onExhausted, row.scope, row.block, row.count, row.groupBy].every((field) => field === undefined) ||
        "`all` takes the whole table: drop `onExhausted`, `scope`, `block`, `count` and `groupBy`",
    ),
    Schema.makeFilter(
      (row) =>
        row.scope !== "step" ||
        (row.order !== "once" && (row.onExhausted ?? "repeat") === "repeat") ||
        "`scope: step` takes a new row on every entry of a step, so how many rows a run needs is not known: use `order: random`, `sequential` or `shuffle` with `onExhausted: repeat`",
    ),
    Schema.makeFilter((row) => row.block === undefined || row.scope === "user" || "`block` needs `scope: user`"),
    Schema.makeFilter(
      (row) =>
        row.order !== "random" ||
        (row.onExhausted ?? "repeat") === "repeat" ||
        "`order: random` never runs out of rows: use `once` or `shuffle` with `onExhausted`",
    ),
  ),
])
export type DataGenerator = typeof dataGeneratorSchema.Type

/**
 * The status condition of a single step: what the operation's expected statuses imply
 * (`== s`, or `>= min` and `<= max`), so it never changes when a response succeeds.
 */
export function impliedStatusCriteria(
  expectedStatuses: readonly [number, ...number[]],
): readonly [SuccessCriterion, ...SuccessCriterion[]] {
  const minimum = Math.min(...expectedStatuses)
  const maximum = Math.max(...expectedStatuses)
  return minimum === maximum
    ? [{ left: "$statusCode", op: "==", right: minimum }]
    : [
        { left: "$statusCode", op: ">=", right: minimum },
        { left: "$statusCode", op: "<=", right: maximum },
      ]
}

/** One request parameter a step fills: a path placeholder, a query value or a header value. */
export const stepParameterSchema = Schema.Struct({
  in: Schema.Literals(["path", "query", "querystring", "header", "cookie"]),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  value: Schema.Union([
    stepValueSchema,
    Schema.Array(stepValueSchema).check(
      Schema.isMaxLength(QUERY_LIST_MAX, { expected: `at most ${QUERY_LIST_MAX} values` }),
    ),
  ]),
  // type-shape: only a query parameter that is not a plain `name=value` carries them.
  ...queryStyleFields,
})
/** One value placed into the operation's JSON body at `target`. */
export const stepReplacementSchema = Schema.Struct({
  target: jsonPointerSchema,
  value: stepValuesSchema,
  /** `add` puts a new key or list item, `remove` takes the value away; absent — an existing value is replaced. */
  mode: Schema.optionalKey(Schema.Literals(["add", "remove"])),
  /** Of `remove`: only when `value` is null. */
  when: Schema.optionalKey(Schema.Literal("empty")),
})

const maxEntries = (maximum: number, what: string) =>
  Schema.makeFilter<Readonly<Record<string, unknown>>>(
    (record) => Object.keys(record).length <= maximum || `At most ${maximum} ${what}`,
  )

/** A session duration, ms: up to 60 minutes (load-websocket, «Long sessions»). */
const sessionMs = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(3_600_000))
/** Seats of a room that run a step or an element: a non-empty list of 0…63. */
const compiledSeats = Schema.Array(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(63)),
).check(Schema.isMinLength(1), Schema.isMaxLength(64))
/**
 * A frame the session builds anew for each sending: a JSON tree whose string leaves may be `$session.<name>`,
 * `$message#/<pointer>`, `$room.id`, `$room.seat`, `$inputs` or `$steps` values and whose `{"$random": {min, max,
 * seed?}}` nodes draw an integer. With a codec it is encoded as the send message, otherwise sent as JSON text.
 */
const compiledFrameTemplate = Schema.Json
const sessionName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_]{1,32}$/u))
/** A field of a protobuf message as the engine encodes and decodes it. */
export const protobufField = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(536_870_911)),
  type: Schema.Literals([
    "double",
    "float",
    "int32",
    "int64",
    "uint32",
    "uint64",
    "sint32",
    "sint64",
    "fixed32",
    "fixed64",
    "sfixed32",
    "sfixed64",
    "bool",
    "string",
    "bytes",
    "message",
    "enum",
  ]),
  repeated: Schema.optionalKey(Schema.Literal(true)),
  packed: Schema.optionalKey(Schema.Literal(true)),
  message: Schema.optionalKey(Schema.String),
  enum: Schema.optionalKey(Schema.String),
  oneof: Schema.optionalKey(Schema.String),
  /** `proto3 optional`: decoded only when it came, `present` applies. */
  optional: Schema.optionalKey(Schema.Literal(true)),
  /** `message` is the pair `key`, `value`; stands with `repeated`. */
  map: Schema.optionalKey(Schema.Literal(true)),
  required: Schema.optionalKey(Schema.Literal(true)),
})
/** Messages and enums the steps reach in a schema: the plan's `protobuf.<name>`. */
export const protobufTypesSchema = Schema.Struct({
  messages: Schema.Record(
    Schema.String,
    Schema.Struct({ fields: Schema.Array(protobufField).check(Schema.isMaxLength(1000)) }),
  ).check(maxEntries(1000, "protobuf messages")),
  enums: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Int)).check(
    maxEntries(1000, "protobuf enums"),
  ),
})
/** The protobuf codec of a session: a schema of the plan by name, or its messages in place, as the first engines read. */
const compiledProtobufCodec = Schema.Union([
  Schema.Struct({ schema: Schema.String, send: Schema.String, receive: Schema.String }),
  Schema.Struct({ send: Schema.String, receive: Schema.String, ...protobufTypesSchema.fields }),
])
/** Messages of an HTTP step: its JSON body is sent as `request`, a protobuf answer is read as `response`. */
export const stepProtobufSchema = Schema.Struct({
  schema: Schema.String.check(Schema.isMaxLength(64)),
  request: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
  response: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
}).check(
  Schema.makeFilter(
    ({ request, response }) => request !== undefined || response !== undefined || "name request, response or both",
  ),
)
export type StepProtobuf = typeof stepProtobufSchema.Type
export const DECODE_TRANSFORMS = [
  "base64",
  "base64url",
  "hex",
  "gunzip",
  "inflate",
  "urlencoded",
  "json_string",
  "jwt_payload",
] as const
const decodeProtobufSchema = Schema.Struct({
  protobuf: Schema.Struct({
    schema: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
    message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  }),
})
/** Unwrap an answer before anything reads it: rules in order, each puts its result where the value was. */
export const stepDecodeSchema = Schema.Array(
  Schema.Struct({
    /** Absent: the whole body. */
    at: Schema.optionalKey(jsonPointerSchema.check(Schema.isMinLength(1))),
    as: Schema.Array(Schema.Union([Schema.Literals(DECODE_TRANSFORMS), decodeProtobufSchema])).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(8),
    ),
  }),
).check(Schema.isMinLength(1), Schema.isMaxLength(8))
export type StepDecode = typeof stepDecodeSchema.Type

/** Media types of a protobuf body: Twirp, the older name, Connect and gRPC. */
export const PROTOBUF_CONTENT_TYPE = /^application\/(?:(?:x-)?(?:protobuf|proto)|grpc(?:\+proto)?)(?:\s*;|$)/iu
/** Name of a measured move (ws-named-moves): its replies are counted by it in the summary. */
export const moveName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,31}$/u))

const compiledWebsocketAnswer = Schema.Union([
  // A frame sent as written (a keepalive of the first release).
  Schema.Struct({ when: websocketMatchSchema, send: Schema.String }),
  Schema.Struct({
    when: websocketMatchSchema,
    value: compiledFrameTemplate,
    /** Delay of the sending: a uniform time of [minMs, maxMs]. */
    after: Schema.optionalKey(
      Schema.Struct({
        minMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(600_000)),
        maxMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(600_000)),
      }),
    ),
    /** The answer is measured: the time to the matching frame counts in the step's reply times. */
    reply: Schema.optionalKey(Schema.Struct({ match: websocketMatchSchema, timeoutMs: sessionMs })),
    /** Socket.IO: the answer waits for its acknowledgement; `reply` checks the arguments. */
    ack: Schema.optionalKey(Schema.Literal(true)),
    /** A measured answer counted by name too (ws-named-moves). */
    name: Schema.optionalKey(moveName),
  }),
])

/** Arguments of a Socket.IO event after its name. */
export const MAX_EMIT_ARGUMENTS = 16
/** Series of messages awaited at once: one element of a session script. */
export const MAX_COLLECT = 16
export const MAX_COLLECT_COUNT = 10_000
const compiledCollect = Schema.Struct({
  collect: Schema.Array(
    Schema.Struct({
      match: websocketMatchSchema,
      count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_COLLECT_COUNT })),
      timeoutMs: sessionMs,
      first: Schema.optionalKey(moveName),
      next: Schema.optionalKey(moveName),
      checks: Schema.optionalKey(websocketMatchSchema),
      stops: Schema.optionalKey(websocketMatchSchema),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_COLLECT)),
})

const compiledSendQueue = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(65_536),
  Schema.isLessThanOrEqualTo(16_777_216),
)
const everyMs = Schema.Int.check(Schema.isGreaterThanOrEqualTo(100), Schema.isLessThanOrEqualTo(600_000))
const compiledHeartbeat = Schema.Union([
  Schema.Struct({ everyMs, send: Schema.String }),
  Schema.Struct({ everyMs, value: compiledFrameTemplate }),
])
const compiledCapture = Schema.Array(
  Schema.Struct({
    when: Schema.optionalKey(websocketMatchSchema),
    on: Schema.optionalKey(Schema.Literals(["last", "first"])),
    set: Schema.Record(sessionName, Schema.String).check(maxEntries(32, "captured variables")),
  }),
).check(Schema.isMaxLength(16))
const compiledTally = Schema.Record(sessionName, websocketMatchSchema).check(maxEntries(8, "tallies"))
const compiledAnswers = Schema.Array(compiledWebsocketAnswer).check(Schema.isMaxLength(32))

/** `severity: warn`: the message is counted by name and holds nothing up. */
const softExpect = {
  severity: Schema.optionalKey(Schema.Literal("warn")),
  name: Schema.optionalKey(moveName),
}
/** `hold: 5s-20s`: the longest of the range. */
const heldTo = Schema.optionalKey(sessionMs)
const rounds = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }))
/** Bounds of a `repeat`: the list stays flat, so message i is still element i of the body. */
const repeatMarks = [
  Schema.Struct({
    repeatStart: Schema.Struct({
      count: Schema.optionalKey(rounds),
      forMs: Schema.optionalKey(sessionMs),
      until: Schema.optionalKey(websocketMatchSchema),
      max: Schema.optionalKey(rounds),
      everyMs: Schema.optionalKey(Schema.Tuple([Schema.Int, Schema.Int])),
    }),
  }),
  Schema.Struct({ repeatEnd: Schema.Literal(true) }),
] as const
/** A binary message: its bytes, or the name of a file of the plan. */
const compiledSendBytes = Schema.Union([
  Schema.Struct({ base64: Schema.String }),
  Schema.Struct({ file: Schema.String.check(Schema.isMaxLength(256)) }),
])

const streamMatches = Schema.Array(websocketMatchSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8))
/** A gRPC call; the fields after `compression` belong to a streaming method. */
const stepGrpcSchema = Schema.Struct({
  ...stepGrpcFields,
  /** Message i sends element i of the step's JSON body; omitted — the body is the only message. */
  messages: Schema.optionalKey(
    Schema.Array(
      Schema.Union([
        Schema.Struct({ expect: websocketMatchSchema, timeoutMs: sessionMs, ...softExpect }),
        Schema.Struct({ holdMs: sessionMs, holdMaxMs: heldTo }),
        Schema.Struct({ halfClose: Schema.Literal(true) }),
        Schema.Struct({ cancel: Schema.Literal(true) }),
        ...repeatMarks,
        Schema.Struct({
          value: Schema.optionalKey(compiledFrameTemplate),
          reply: Schema.optionalKey(websocketMatchSchema),
          timeoutMs: sessionMs,
          name: Schema.optionalKey(moveName),
        }),
      ]),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  ),
  answers: Schema.optionalKey(compiledAnswers),
  heartbeat: Schema.optionalKey(compiledHeartbeat),
  sendQueueBytes: Schema.optionalKey(compiledSendQueue),
  capture: Schema.optionalKey(compiledCapture),
  tally: Schema.optionalKey(compiledTally),
  /** The client ends the stream itself, by time or by a message: a success. */
  holdMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600_000 }))),
  until: Schema.optionalKey(websocketMatchSchema),
  expect: Schema.optionalKey(streamMatches),
  error: Schema.optionalKey(streamMatches),
  assert: Schema.optionalKey(
    Schema.Array(streamAssertConditionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  ),
  /** Where the time of a message starts; `received` when omitted: the pause after the one before. */
  messageTime: Schema.optionalKey(Schema.Literals(GRPC_MESSAGE_TIMES)),
})
export type StepGrpc = typeof stepGrpcSchema.Type

const streamCommandMs = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(600_000))
const compiledStreamCommand = Schema.Union([
  Schema.Struct({ expect: streamMatchSchema, timeoutMs: streamCommandMs }),
  Schema.Struct({ holdMs: streamCommandMs }),
  Schema.Struct({
    send: Schema.Struct({
      method: Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE"]),
      path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
      headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
      body: Schema.optionalKey(Schema.Json),
      statuses: Schema.Array(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(100), Schema.isLessThanOrEqualTo(599)),
      ).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
    }),
    reply: Schema.optionalKey(streamMatchSchema),
    timeoutMs: streamCommandMs,
    name: Schema.optionalKey(moveName),
  }),
])
const streamPrice = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100_000))
const compiledStreamPricing = Schema.Struct({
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
const compiledStreamConfig = Schema.Struct({
  pricing: Schema.optionalKey(compiledStreamPricing),
  transport: Schema.optionalKey(Schema.Literals(["auto", "http1", "h2-multiplex"])),
  reconnect: Schema.optionalKey(
    Schema.Struct({
      maxAttempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(20)),
      delayMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(60_000)),
      respectRetry: Schema.Boolean,
      on: Schema.Array(Schema.Literals(["broken", "eof"])).check(Schema.isMinLength(1), Schema.isMaxLength(2)),
    }),
  ),
  capture: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        when: Schema.optionalKey(streamMatchSchema),
        on: Schema.optionalKey(Schema.Literals(["last", "first"])),
        set: Schema.Record(sessionName, Schema.String).check(maxEntries(32, "captured variables")),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  ),
  error: Schema.optionalKey(Schema.Array(streamMatchSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8))),
  expect: Schema.optionalKey(Schema.Array(streamMatchSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8))),
  tally: Schema.optionalKey(Schema.Record(sessionName, streamMatchSchema).check(maxEntries(8, "tallies"))),
  assert: Schema.optionalKey(
    Schema.Array(streamAssertConditionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  ),
  accumulate: Schema.optionalKey(
    Schema.Struct({
      text: Schema.optionalKey(
        Schema.Array(streamAccumulateRuleSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
      ),
      reasoning: Schema.optionalKey(
        Schema.Array(streamAccumulateRuleSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
      ),
    }),
  ),
  commands: Schema.optionalKey(
    Schema.Array(compiledStreamCommand).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  ),
})

const compiledVoiceTurn = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("say"),
    clip: Schema.String,
    durationMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(20), Schema.isLessThanOrEqualTo(30_000)),
  }),
  Schema.Struct({
    kind: Schema.Literal("listen"),
    timeoutMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(3_600_000)),
    silenceMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(100), Schema.isLessThanOrEqualTo(10_000)),
    thresholdDb: Schema.Finite.check(Schema.isBetween({ minimum: -60, maximum: -10 })),
  }),
  Schema.Struct({
    kind: Schema.Literal("hold"),
    ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(3_600_000)),
  }),
])
const compiledVoiceIceServer = Schema.Struct({
  urls: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
  username: Schema.optionalKey(Schema.String),
  credential: Schema.optionalKey(Schema.String),
})
const compiledVoiceConfig = Schema.Struct({
  transport: Schema.Literals(["livekit", "smallwebrtc"]),
  host: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253)),
  turns: Schema.Array(compiledVoiceTurn).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  livekit: Schema.optionalKey(Schema.Struct({ token: Schema.String, url: Schema.String })),
  smallwebrtc: Schema.optionalKey(
    Schema.Struct({
      signaling: Schema.String,
      ice: Schema.optionalKey(
        Schema.Struct({
          get: Schema.optionalKey(Schema.String),
          optional: Schema.optionalKey(Schema.Boolean),
          urls: Schema.optionalKey(Schema.String),
          username: Schema.optionalKey(Schema.String),
          credential: Schema.optionalKey(Schema.String),
        }),
      ),
      iceServers: Schema.optionalKey(Schema.Array(compiledVoiceIceServer)),
      iceTransportPolicy: Schema.optionalKey(Schema.Literals(["all", "relay"])),
    }),
  ),
})
/** How many failed requests of each cause a step keeps, and how much of a body; 0 keeps the headers alone. */
/** Шаблон сообщения шага (`debug.step-message`). */
export const stepLogSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))
export const captureFields = {
  perStep: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
  maxBytes: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_536 })),
}
const captureSchema = Schema.Struct(captureFields)
/** Where the body of an error keeps its message: a JSON Pointer. */
export const errorTextSchema = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.isPattern(/^(?:\/(?:[^~/]|~[01])*)+$/u, { expected: "a JSON Pointer such as /error/message" }),
)

/** How closely a step is measured: `full` keeps its histograms longest, `basic` has none of its own, `off` is not in the totals. */
export const measureLevelSchema = Schema.Literals(["full", "basic", "off"])
/** Сессия WebSocket между шагами: пределы просмотра назад и имён на план. */
export const MAX_LOOKBACK_MESSAGES = 1000
export const MAX_LOOKBACK_AGE_MS = 600_000
export const MAX_NAMED_SESSIONS = 8
const stepSessionSchema = Schema.Struct({
  name: moveName,
  op: Schema.Literals(["open", "use", "close"]),
  lookback: Schema.optionalKey(
    Schema.Struct({
      messages: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_LOOKBACK_MESSAGES })),
      ageMs: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_LOOKBACK_AGE_MS })),
    }),
  ),
})
export type StepSession = typeof stepSessionSchema.Type

/** One step: an operation of the Workload with its declared inputs, criteria and outputs. */
export const businessOperationStepSchema = Schema.Struct({
  stepId: stepIdSchema,
  operationId: operationIdSchema,
  // type-shape: native Arazzo Step.timeout may be omitted; preserve that wire omission.
  timeoutMilliseconds: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MAX_STEP_TIMEOUT_MS)),
  ),
  // type-shape: only a step of another protocol (`endpoints`) carries it; its computed values are the JSON body.
  wire: Schema.optionalKey(wireStepSchema),
  // type-shape: only a step whose scenario sets `measure` carries it.
  measure: Schema.optionalKey(measureLevelSchema),
  // type-shape: only a step that reads the Server-Timing header of its answers carries it.
  serverTiming: Schema.optionalKey(Schema.Literal(true)),
  // type-shape: only a step whose scenario labels its requests, records its own metrics or notes its examples carries them.
  labels: Schema.optionalKey(labelsSchema),
  record: Schema.optionalKey(planRecordsSchema),
  metadata: Schema.optionalKey(metadataSchema),
  protobuf: Schema.optionalKey(stepProtobufSchema),
  decode: Schema.optionalKey(stepDecodeSchema),
  grpc: Schema.optionalKey(stepGrpcSchema),
  // type-shape: only a step of a WebSocket session that lives between steps carries it.
  session: Schema.optionalKey(stepSessionSchema),
  // type-shape: only a step whose HTTP client differs from the usual one carries it.
  http: Schema.optionalKey(stepHttpSchema),
  // type-shape: only a streaming step carries it (`x-capacitylab-stream`: `"sse"` or `{format: "ndjson"}`).
  stream: Schema.optionalKey(Schema.Literals(["sse", "ndjson"])),
  // type-shape: a voice step carries its compiled turns script and transport references.
  voice: Schema.optionalKey(compiledVoiceConfig),
  // type-shape: only a feed (`x-capacitylab-stream: {hold}`) carries it: the client closes it then.
  streamHoldMs: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(600_000)),
  ),
  // type-shape: omitted when no advanced stream options are declared (wire-compatible with older plans).
  streamConfig: Schema.optionalKey(compiledStreamConfig),
  /** A step of MCP: the JSON-RPC message is the body of the operation, the engine keeps the session and the headers. */
  mcp: Schema.optionalKey(
    Schema.Struct({
      version: Schema.Literals(["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"]),
      /** Name after `Mcp-Param-` and the place of the value in `arguments`. */
      headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      timeoutMs: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1000), Schema.isLessThanOrEqualTo(600_000)),
      ),
    }),
  ),
  // type-shape: only a WebSocket step carries it; message i sends element i of the step's JSON body.
  websocket: Schema.optionalKey(
    Schema.Struct({
      // A LiveKit participant of the session (livekit-media): token GET path parts and pointers; host — what the key allows.
      media: Schema.optionalKey(
        Schema.Struct({
          when: websocketMatchSchema,
          livekit: Schema.Struct({
            tokenPath: Schema.Array(Schema.String.check(Schema.isMaxLength(512))).check(
              Schema.isMinLength(1),
              Schema.isMaxLength(16),
            ),
            tokenPointer: Schema.String.check(Schema.isMaxLength(256)),
            url: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048))),
            urlPointer: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
            host: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253)),
            publish: Schema.Literals(["speech", "tone", "silence", "none"]),
            // type-shape: only a camera (`video: camera`) carries it; VP8 640x360 from the generator's clip.
            video: Schema.optionalKey(Schema.Literal("camera")),
            subscribe: Schema.Union([Schema.Boolean, Schema.Literal("server")]),
          }),
        }),
      ),
      // A string, or 1–8 elements: literals, `$inputs`, `$steps`, `$room.id` values or whole secrets.
      subprotocol: Schema.optionalKey(
        Schema.Union([
          Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
          Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))).check(
            Schema.isMinLength(1),
            Schema.isMaxLength(8),
          ),
        ]),
      ),
      sendQueueBytes: Schema.optionalKey(compiledSendQueue),
      codec: Schema.optionalKey(Schema.Struct({ protobuf: compiledProtobufCodec })),
      heartbeat: Schema.optionalKey(compiledHeartbeat),
      ping: Schema.optionalKey(
        Schema.Struct({
          everyMs: Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 600_000 })),
          timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600_000 })),
          close: Schema.Boolean,
        }),
      ),
      close: Schema.optionalKey(
        Schema.Struct({
          code: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 4999 }))),
          reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(123))),
          timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 30_000 }))),
          expect: Schema.optionalKey(
            Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 4999 }))).check(
              Schema.isMaxLength(16),
            ),
          ),
        }),
      ),
      // type-shape: only a step with `error` / `strictSubprotocol` carries them.
      error: Schema.optionalKey(Schema.Array(websocketMatchSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8))),
      strictSubprotocol: Schema.optionalKey(Schema.Literal(true)),
      // type-shape: only a Socket.IO step carries it; `auth` — the element of the body after the messages has its values.
      socketio: Schema.optionalKey(
        Schema.Struct({
          transport: Schema.optionalKey(Schema.Literal("polling")),
          namespace: Schema.String.check(Schema.isMaxLength(256)),
          auth: Schema.optionalKey(Schema.Literal(true)),
        }),
      ),
      // type-shape: only a step with `compression` / `reconnect` / `onConnected` carries them.
      compression: Schema.optionalKey(Schema.Literal("deflate")),
      compressMinBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_536 }))),
      reconnect: Schema.optionalKey(
        Schema.Struct({
          maxAttempts: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
          delayMs: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60_000 })),
          backoff: Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
          maxDelayMs: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300_000 })),
          jitter: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
          on: Schema.Array(
            Schema.Union([
              Schema.Literal("broken"),
              Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 4999 })),
            ]),
          ).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
        }),
      ),
      onConnected: Schema.optionalKey(
        Schema.Array(
          Schema.Union([
            Schema.Struct({ expect: websocketMatchSchema, timeoutMs: sessionMs }),
            Schema.Struct({
              sendBytes: Schema.optionalKey(compiledSendBytes),
              value: Schema.optionalKey(compiledFrameTemplate),
              ack: Schema.optionalKey(Schema.Literal(true)),
              reply: Schema.optionalKey(websocketMatchSchema),
              timeoutMs: sessionMs,
              name: Schema.optionalKey(moveName),
            }),
          ]),
        ).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
      ),
      capture: Schema.optionalKey(compiledCapture),
      tally: Schema.optionalKey(compiledTally),
      answers: Schema.optionalKey(compiledAnswers),
      // type-shape: only a step that opens a session (`session.op: open`) may have none.
      messages: Schema.optionalKey(
        Schema.Array(
          Schema.Union([
            Schema.Struct({ barrier: sessionName, timeoutMs: sessionMs, seats: Schema.optionalKey(compiledSeats) }),
            compiledCollect,
            Schema.Struct({
              expect: websocketMatchSchema,
              timeoutMs: sessionMs,
              seats: Schema.optionalKey(compiledSeats),
              ...softExpect,
            }),
            Schema.Struct({ holdMs: sessionMs, holdMaxMs: heldTo, seats: Schema.optionalKey(compiledSeats) }),
            ...repeatMarks,
            Schema.Struct({
              sendBytes: Schema.optionalKey(compiledSendBytes),
              value: Schema.optionalKey(compiledFrameTemplate),
              ack: Schema.optionalKey(Schema.Literal(true)),
              reply: Schema.optionalKey(websocketMatchSchema),
              timeoutMs: sessionMs,
              seats: Schema.optionalKey(compiledSeats),
              name: Schema.optionalKey(moveName),
            }),
          ]),
        ).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
      ),
    }),
  ),
  // type-shape: only a step of a room workflow carries it (`x-capacitylab-room.seats`): those seats alone run it.
  seats: Schema.optionalKey(compiledSeats),
  // type-shape: resolved client behavior of an ordinary step (`x-capacitylab-load.client` + `x-capacitylab-client`).
  client: Schema.optionalKey(PlanClient),
  // type-shape: HTTP client settings of the step (`x-capacitylab-load` of the document, source, workflow and step).
  // type-shape: a derived visit bound accompanies workflow leaves; ordinary request steps send once.
  maxExecutions: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1_000_000)),
  ),
  parameters: Schema.Array(stepParameterSchema)
    .check(Schema.isMaxLength(bounds.parametersPerStep))
    .pipe((schema) => withDefault(schema, [])),
  replacements: Schema.Array(stepReplacementSchema)
    .check(Schema.isMaxLength(bounds.replacementsPerStep))
    .pipe((schema) => withDefault(schema, [])),
  /** Never empty: the status condition first-class, then any other criterion (Arazzo). */
  successCriteria: Schema.NonEmptyArray(successCriterionSchema).check(
    Schema.isMaxLength(bounds.successCriteriaPerStep),
    Schema.makeFilter(
      (criteria) =>
        criteria.some(isStatusCriterion) ||
        'A step\'s success criteria include its status condition, for example {"left": "$statusCode", "op": "==", "right": 200}',
    ),
  ),
  // type-shape: only a step whose operation uses names, `not`, `any` or `severity` carries it; `responseChecks` is empty then.
  checks: Schema.optionalKey(stepChecksSchema),
  /** Failed requests of the step kept whole: the first `perStep` of each cause, bodies up to `maxBytes`. */
  capture: Schema.optionalKey(captureSchema),
  /** The summary counts the messages of failed answers; `errorValues: false` leaves out what a check received. */
  errorText: Schema.optionalKey(errorTextSchema),
  errorValues: Schema.optionalKey(Schema.Literal(false)),
  outputs: Schema.Record(outputNameSchema, stepOutputSelectorSchema)
    .check(maxEntries(bounds.outputsPerStep, "outputs per step"))
    .pipe((schema) => withDefault(schema, {})),
  /** Своё слово шага: печатается у первых итераций прогона и в журнале, остальные только считаются. */
  log: Schema.optionalKey(stepLogSchema),
  /** Действия после последней попытки, по порядку; действие с невычисленным значением проваливает шаг. */
  effects: Schema.optionalKey(Schema.Array(stepEffectSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16))),
})
export type BusinessOperationStep = typeof businessOperationStepSchema.Type

/** A reusable program is supplied only for structured workflows, not ordinary request lists. */
type EncodedBusinessOperationStep = typeof businessOperationStepSchema.Encoded
type EncodedDataGenerator = typeof dataGeneratorSchema.Encoded
const workflowProgram = makeWorkflowProgramSchema<
  BusinessOperationStep,
  EncodedBusinessOperationStep,
  DataGenerator,
  EncodedDataGenerator
>(businessOperationStepSchema, dataGeneratorSchema)
type WorkflowProgramShape = Program<BusinessOperationStep, Readonly<Record<string, DataGenerator>>>
type EncodedWorkflowProgramShape = EncodedProgram<
  EncodedBusinessOperationStep,
  Readonly<Record<string, EncodedDataGenerator>>
>
/** Named interfaces keep consumer codec declarations below TypeScript's serialization bound. */
export interface WorkflowProgram {
  readonly entry: WorkflowProgramShape["entry"]
  readonly workflows: WorkflowProgramShape["workflows"]
  readonly limits: WorkflowProgramShape["limits"]
}
export interface EncodedWorkflowProgram {
  readonly entry: EncodedWorkflowProgramShape["entry"]
  readonly workflows: EncodedWorkflowProgramShape["workflows"]
  readonly limits?: NonNullable<EncodedWorkflowProgramShape["limits"]>
}
export const workflowProgramSchema: Schema.Codec<WorkflowProgram, EncodedWorkflowProgram> = workflowProgram
export type WorkflowDefinition = WorkflowProgram["workflows"][string]
export type WorkflowNode = WorkflowDefinition["steps"][number]

/** Bytes one output of a step may take, and all outputs of an iteration together. */
export const outputLimitsSchema = Schema.Struct({
  maxOutputBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1_048_576)),
  ),
  maxOutputsBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(4_194_304)),
  ),
})

/** The fields of a business operation other than its id. */
export const businessOperationFields = {
  name: businessOperationNameSchema,
  unit: businessUnitSchema,
  inputs: Schema.Record(inputNameSchema, dataGeneratorSchema)
    .check(maxEntries(bounds.inputs, "inputs"))
    .pipe((schema) => withDefault(schema, {})),
  // type-shape: this optional authored artifact is absent on ordinary lists, not a lifecycle stage.
  program: Schema.optionalKey(workflowProgramSchema),
  steps: Schema.NonEmptyArray(businessOperationStepSchema).check(Schema.isMaxLength(bounds.steps)),
  // type-shape: present only when the author raised or lowered the limits of step outputs.
  outputLimits: Schema.optionalKey(outputLimitsSchema),
} as const

/** One business operation of a Workload. */
export const businessOperationSchema = Schema.Struct({
  id: businessOperationIdSchema,
  ...businessOperationFields,
})
export type BusinessOperation = typeof businessOperationSchema.Type
/** A business operation without its id, as a map keyed by id holds it. */
export type PinnedBusinessOperation = Omit<BusinessOperation, "id">
