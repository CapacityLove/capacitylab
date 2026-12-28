/** What the engine sends and checks for one operation of the target: the method, the body, the statuses. */
import { Schema } from "effect"
import { requestBinaryBodySchema, requestFormBodySchema } from "./request-forms"
import { responseCheckSchema } from "./response-checks"
import { utf8ByteLength } from "./utf8"

/** An HTTP method as it goes on the wire. CONNECT opens a tunnel, not a request. */
export const httpMethodSchema = Schema.String.check(
  Schema.isPattern(/^(?!CONNECT$)[A-Z][A-Z0-9-]{0,31}$/u, { expected: "a method such as GET, except CONNECT" }),
)
/** Methods every engine sends. */
export const COMMON_METHODS: readonly string[] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]
/** Methods whose request never has a body. */
export const BODYLESS_METHODS: readonly string[] = ["HEAD", "TRACE"]
export type HttpMethod = typeof httpMethodSchema.Type
/** At most 64 KiB of JSON/text or form declaration; binary bytes are pinned separately. */
export const requestBodySchema = Schema.Union([
  requestFormBodySchema,
  requestBinaryBodySchema,
  Schema.Struct({ kind: Schema.Literal("json"), value: Schema.Json }),
  Schema.Struct({
    kind: Schema.Literal("text"),
    value: Schema.String.check(Schema.isMaxLength(65536)),
  }),
]).check(Schema.makeFilter((body) => utf8ByteLength(JSON.stringify(body)) <= 65536 || "Operation body exceeds 64 KiB"))
export const expectedStatusesSchema = Schema.NonEmptyArray(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(100), Schema.isLessThanOrEqualTo(599)),
).check(Schema.isUnique())

/**
 * An expected business outcome of an operation: a refusal the application gives by design,
 * such as sold out or a limit reached. A response with one of `statuses` that also passes `match`
 * (when declared) is a `business_refusal`: neither an error nor a failed response check, its
 * latency measured, counted per operation in the result. A business operation iteration ends at one. Without
 * `match`, every response with one of `statuses` is the refusal, so they cannot be expected ones.
 */
export const businessRefusalSchema = Schema.Struct({
  /** A short name the Report shows, e.g. `sold_out`. */
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,39}$/u)),
  statuses: expectedStatusesSchema,
  match: Schema.optionalKey(responseCheckSchema),
})

/** Какие `errors` ответа GraphQL — провал шага. */
export const GRAPHQL_ERRORS = ["any_error", "no_data", "ignore"] as const
export const graphqlRuleSchema = Schema.Struct({
  errors: Schema.Literals(GRAPHQL_ERRORS),
  /** Сперва хеш запроса, текст — когда сервер его попросит. */
  persisted: Schema.optionalKey(Schema.Literal("automatic")),
})
/** Сервис, чей отказ бывает и при статусе 200: где он написан, знает движок. */
export const CLOUD_SERVICES = ["lambda", "sqs", "sns", "kinesis", "eventbridge", "pubsub", "s3"] as const
export const cloudServiceSchema = Schema.Literals(CLOUD_SERVICES)
export type CloudService = (typeof CLOUD_SERVICES)[number]
export const soapRuleSchema = Schema.Struct({ fault: Schema.Literals(["fail", "expect"]) })

export const maxResponseBytesBounds = { minimum: 1024, maximum: 67_108_864 } as const
/**
 * The largest JSON body a step of the operation parses for criteria and outputs; a larger body
 * fails the step. It bounds what the generator parses, never what the target may send.
 */
export const maxResponseBytesSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(maxResponseBytesBounds.minimum),
  Schema.isLessThanOrEqualTo(maxResponseBytesBounds.maximum),
)
