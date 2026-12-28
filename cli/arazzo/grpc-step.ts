// Шаг gRPC (`x-capacitylab-load.grpc`): метод и сообщения берутся из описания сервиса, тело пишется как JSON.
// Чистые функции.
import { messagesPayload } from "./session-messages.js"
import { Predicate, Result, Schema } from "effect"
import type { Json, JsonObject } from "./arazzo-document.js"
import type { ArazzoDocumentStep } from "../contracts/index.js"
import { ARAZZO_LOAD_KEY as L } from "../contracts/index.js"
import {
  authoredAnswer,
  authoredCapture,
  authoredGrpcMessages,
  authoredHeartbeat,
  authoredSendQueue,
  authoredTally,
} from "../contracts/arazzo.js"
import { streamAssertConditionSchema, websocketMatchSchema } from "../../shared/program/session-conditions.js"
import type { StepGrpc } from "../../shared/program/program.js"
import {
  GRPC_CODECS,
  GRPC_CONTENT_TYPE,
  GRPC_MESSAGE_LIMITS,
  GRPC_MESSAGE_TIMES,
  grpcAuthority,
  isGrpcOwnHeader,
  MAX_GRPC_DEADLINE_MS,
  MAX_GRPC_STREAM_DEADLINE_MS,
} from "../../shared/program/grpc.js"
import { noSchema, type ProtoSchemas, serviceMethod } from "../protobuf-schema.js"
import { durationMs } from "../duration.js"
import { parseBytes } from "./step-checks.js"
import {
  type AuthoredSession,
  compileWebsocket,
  matchIssues,
  sessionCodec,
  sessionUpperMs,
  type StepIssue,
  websocketIssues,
} from "./websocket-step.js"
import { GRPC_CODES } from "../../shared/schema-fields.js"

const codes = Schema.Array(Schema.Literals(GRPC_CODES)).check(Schema.isMinLength(1), Schema.isUnique())
const DEFAULT_DEADLINE_MS = 60_000
/** What the default deadline adds to the holds and timeouts of `messages`. */
const DEADLINE_RESERVE_MS = 10_000
const MAX_HOLD_MS = 600_000
const matches = Schema.Array(websocketMatchSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8))
/** The fields only a streaming method takes. */
const STREAM_FIELDS = [
  "messages",
  "answer",
  "heartbeat",
  "sendQueue",
  "capture",
  "tally",
  "hold",
  "until",
  "expect",
  "error",
  "assert",
  "messageTime",
] as const

const messageSize = Schema.String.check(
  Schema.makeFilter((text: string) => {
    const bytes = parseBytes(text)
    return (
      (bytes !== undefined && bytes >= GRPC_MESSAGE_LIMITS.minimum && bytes <= GRPC_MESSAGE_LIMITS.maximum) ||
      "a message limit is 1KiB…64MiB, e.g. 8MiB"
    )
  }),
)

const authoredCodec = Schema.Struct({
  contentType: Schema.String.check(
    Schema.isMaxLength(128),
    Schema.isPattern(/^application\/grpc(?:[+;][!-~ ]*)?$/u, { message: "contentType starts with application/grpc" }),
  ),
  body: Schema.Literals(GRPC_CODECS),
})
/** `grpc: {schema, deadline, ok, refusals, …}`. */
export const authoredGrpcSchema = Schema.Struct({
  schema: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  codec: Schema.optionalKey(authoredCodec),
  deadline: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter((text: string) => {
        const ms = durationMs(text)
        return (
          (ms !== undefined && ms >= 1 && ms <= MAX_GRPC_STREAM_DEADLINE_MS) ||
          `deadline is 1ms…${MAX_GRPC_DEADLINE_MS / 60_000}m (a stream: 1ms…60m), written with ms, s or m, e.g. 2s`
        )
      }),
    ),
  ),
  ok: Schema.optionalKey(codes),
  authority: Schema.optionalKey(grpcAuthority),
  maxReceive: Schema.optionalKey(messageSize),
  maxSend: Schema.optionalKey(messageSize),
  compression: Schema.optionalKey(Schema.Literal("gzip")),
  refusals: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/u)), codes })).check(
      Schema.isMaxLength(16),
    ),
  ),
  messages: Schema.optionalKey(authoredGrpcMessages),
  answer: Schema.optionalKey(authoredAnswer),
  heartbeat: Schema.optionalKey(authoredHeartbeat),
  sendQueue: Schema.optionalKey(authoredSendQueue),
  capture: Schema.optionalKey(authoredCapture),
  tally: Schema.optionalKey(authoredTally),
  hold: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter((text: string) => {
        const ms = durationMs(text)
        return (ms !== undefined && ms >= 1 && ms <= MAX_HOLD_MS) || "hold is 1ms…600s, e.g. 30s"
      }),
    ),
  ),
  until: Schema.optionalKey(websocketMatchSchema),
  expect: Schema.optionalKey(matches),
  error: Schema.optionalKey(matches),
  assert: Schema.optionalKey(
    Schema.Array(streamAssertConditionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  ),
  messageTime: Schema.optionalKey(Schema.Struct({ from: Schema.Literals(GRPC_MESSAGE_TIMES) })),
})
export type AuthoredGrpc = typeof authoredGrpcSchema.Type

/** Base64, plain or for URLs, with padding or without. */
const isBase64 = (text: string) => /^[A-Za-z0-9+/_-]*={0,2}$/u.test(text) && text.replace(/=+$/u, "").length % 4 !== 1

/** `{hex: "000102"}` of a `-bin` metadata, as base64; another value stays. */
export function binaryMetadata(name: string, value: Json): Json {
  if (!/-bin$/iu.test(name) || !Predicate.isObject(value) || Array.isArray(value)) return value
  const { hex, ...rest } = value as JsonObject
  return typeof hex === "string" && Object.keys(rest).length === 0 && /^(?:[0-9a-f]{2})+$/iu.test(hex)
    ? Buffer.from(hex, "hex").toString("base64")
    : value
}

type Kind = StepGrpc["kind"]
type Stream = Readonly<{ kind: Kind; request: string; response: string }>

/** The stream as a session of messages: the conditions, captures and answers are those of a WebSocket step. */
const sessionOf = (grpc: AuthoredGrpc, { request, response }: Stream): AuthoredSession => ({
  codec: { protobuf: { schema: grpc.schema ?? "", send: request, receive: response } },
  ...(grpc.heartbeat === undefined ? {} : { heartbeat: grpc.heartbeat }),
  ...(grpc.sendQueue === undefined ? {} : { sendQueue: grpc.sendQueue }),
  ...(grpc.tally === undefined ? {} : { tally: grpc.tally }),
  ...(grpc.capture === undefined ? {} : { capture: grpc.capture }),
  ...(grpc.answer === undefined ? {} : { answer: grpc.answer }),
  messages: grpc.messages ?? [],
})

/** Issues of the fields of a stream, paths from the step. */
function streamIssues(
  step: ArazzoDocumentStep,
  grpc: AuthoredGrpc,
  method: Stream,
  schemas: ProtoSchemas,
): readonly StepIssue[] {
  const at = [L, "grpc"]
  const { kind } = method
  const refuse = (path: StepIssue["path"], message: string): StepIssue => ({ path: [...at, ...path], message })
  if (kind === "unary")
    return STREAM_FIELDS.filter((field) => grpc[field] !== undefined).map((field) =>
      refuse([field], `${field} belongs to a streaming method, this one is unary`),
    )
  const issues: StepIssue[] = []
  if (kind === "server" && grpc.messages !== undefined)
    issues.push(
      ...grpc.messages.flatMap((message, index) =>
        "send" in message || "halfClose" in message
          ? [refuse(["messages", index], "a server stream takes one message: put it in requestBody.payload")]
          : [],
      ),
      refuse(["messages"], "messages belong to a client or bidirectional stream; read this one with hold and until"),
    )
  if (kind === "server")
    for (const field of ["answer", "heartbeat", "sendQueue"] as const)
      if (grpc[field] !== undefined)
        issues.push(refuse([field], `${field} sends messages, and a server stream sends only its request`))
  if (kind === "client")
    for (const field of ["hold", "until", "expect", "error", "answer", "messageTime"] as const)
      if (grpc[field] !== undefined)
        issues.push(refuse([field], `${field} reads a stream of messages, and this method answers with one at its end`))
  if (kind === "server" && grpc.messageTime?.from === "sent")
    issues.push(
      refuse(["messageTime", "from"], "sent is for a bidirectional stream: this one sends nothing after its start"),
    )
  const sends = grpc.messages === undefined ? undefined : messagesPayload(grpc.messages)
  if (sends !== undefined && JSON.stringify(step.requestBody?.payload) !== JSON.stringify(sends))
    issues.push({ path: ["requestBody"], message: "messages are the body of the stream: drop requestBody" })
  let closed: "halfClose" | "cancel" | undefined
  for (const [index, message] of (grpc.messages ?? []).entries()) {
    const sending = "send" in message || "halfClose" in message
    if (closed === "cancel") issues.push(refuse(["messages", index], "nothing runs after cancel: the call is over"))
    else if (closed === "halfClose" && sending)
      issues.push(refuse(["messages", index], "the client has closed its half: nothing is sent after halfClose"))
    if ("halfClose" in message) closed ??= "halfClose"
    if ("cancel" in message) closed = "cancel"
  }
  const session = sessionOf(grpc, method)
  const codec = Result.getOrUndefined(sessionCodec(session, schemas))
  issues.push(...websocketIssues(session, at, codec === undefined ? {} : { codec }))
  if (grpc.until !== undefined) issues.push(...matchIssues(grpc.until, [...at, "until"], codec))
  for (const field of ["expect", "error"] as const)
    for (const [index, match] of (grpc[field] ?? []).entries())
      issues.push(...matchIssues(match, [...at, field, index], codec))
  const spent = sessionUpperMs(session, [])
  if (grpc.deadline !== undefined && spent > durationMs(grpc.deadline)!)
    issues.push(refuse(["deadline"], `the holds and timeouts of messages add up to ${spent} ms: raise deadline`))
  const captured = new Set((grpc.capture ?? []).flatMap(({ set }) => Object.keys(set)))
  const reads = [
    ...step.successCriteria.map((criterion, index) => [["successCriteria", index], criterion] as const),
    ...Object.entries(step.outputs).map(([name, output]) => [["outputs", name], output] as const),
  ]
  for (const [path, value] of reads) {
    const text = JSON.stringify(value)
    if (kind !== "client" && text.includes("$response.body"))
      issues.push({
        path,
        message: "A stream has many messages: keep a value with grpc.capture and read $session.<name>",
      })
    for (const [, name] of text.matchAll(/\$session\.([A-Za-z0-9_]+)/gu))
      if (!captured.has(name!)) issues.push({ path, message: `\`$session.${name}\` is not declared in grpc.capture` })
  }
  return issues
}

/** The fields of a stream in the plan. */
function streamPlan(grpc: AuthoredGrpc, method: Stream, schemas: ProtoSchemas): Partial<StepGrpc> {
  if (method.kind === "unary") return {}
  const {
    codec: _,
    messages,
    ...session
  } = compileWebsocket(sessionOf(grpc, method), schemas) as Partial<StepGrpc> & {
    codec: unknown
  }
  return {
    ...(grpc.messages === undefined ? {} : { messages: messages! }),
    ...session,
    ...(grpc.hold === undefined ? {} : { holdMs: durationMs(grpc.hold)! }),
    ...(grpc.until === undefined ? {} : { until: grpc.until }),
    ...(grpc.expect === undefined ? {} : { expect: grpc.expect }),
    ...(grpc.error === undefined ? {} : { error: grpc.error }),
    ...(grpc.assert === undefined ? {} : { assert: grpc.assert }),
    ...(grpc.messageTime === undefined ? {} : { messageTime: grpc.messageTime.from }),
  }
}

/** The call as the plan carries it, or the issues of the step (paths from the step). */
export function grpcStep(
  step: ArazzoDocumentStep,
  grpc: AuthoredGrpc,
  operation: Readonly<{ method: string; path: string }>,
  schemas: ProtoSchemas,
): Result.Result<StepGrpc, readonly StepIssue[]> {
  const issues: StepIssue[] = []
  const at = [L, "grpc"]
  const { codec, schema } = grpc
  const file = schema === undefined ? undefined : schemas.files.get(schema)
  if (codec !== undefined && schema !== undefined)
    issues.push({ path: [...at, "codec"], message: "schema writes protobuf and codec writes anything else: keep one" })
  else if (codec === undefined && file === undefined)
    issues.push({
      path: [...at, "schema"],
      message: schema === undefined ? "A gRPC step needs schema, or codec without a .proto file" : noSchema(schema),
    })
  if (codec !== undefined) issues.push(...codecIssues(step, grpc, codec, at))
  if (operation.method !== "POST")
    issues.push({ path: ["operationPath"], message: `A gRPC call is a POST, not ${operation.method}` })
  if (codec === undefined && !GRPC_CONTENT_TYPE.test(step.requestBody?.contentType ?? ""))
    issues.push({
      path: ["requestBody"],
      message: "A gRPC step needs a requestBody: {contentType: application/grpc, payload: {…}}",
    })
  if (step["x-capacitylab-stream"] !== undefined)
    issues.push({
      path: ["x-capacitylab-stream"],
      message: "A gRPC call is not an event stream: drop the stream block",
    })
  for (const [index, { condition }] of step.successCriteria.entries())
    if (condition.includes("$statusCode"))
      issues.push({
        path: ["successCriteria", index, "condition"],
        message: "The HTTP status of gRPC is always 200: name the expected codes in `grpc.ok`",
      })
  for (const [index, { in: place, name, value }] of step.parameters.entries()) {
    if (place !== "header") continue
    if (isGrpcOwnHeader(name))
      issues.push({
        path: ["parameters", index, "name"],
        message: `The call writes \`${name}\` itself: use \`grpc.authority\`, \`deadline\` or \`compression\``,
      })
    for (const one of [value].flat())
      if (/-bin$/iu.test(name) && typeof one === "string" && !one.includes("$") && !isBase64(one))
        issues.push({
          path: ["parameters", index, "value"],
          message: `\`${name}\` is binary metadata: write base64 or {hex: …}`,
        })
  }
  const ok = grpc.ok ?? ["OK"]
  const refusals = grpc.refusals ?? []
  const both = refusals.flatMap(({ codes }) => codes).find((code) => ok.includes(code))
  if (both !== undefined) issues.push({ path: [...at, "refusals"], message: `${both} is both in ok and in refusals` })
  const name = /^\/([\w.]+)\/(\w+)$/u.exec(operation.path)
  if (name === null)
    issues.push({
      path: ["operationPath"],
      message: `The path of a gRPC call is /package.Service/Method, not ${operation.path}`,
    })
  const method = file === undefined || name === null ? undefined : serviceMethod(file.root, name[1]!, name[2]!)
  if (method !== undefined && Result.isFailure(method))
    issues.push({ path: ["operationPath"], message: method.failure })
  if (method !== undefined && Result.isSuccess(method)) {
    issues.push(...streamIssues(step, grpc, method.success, schemas))
    if (method.success.kind === "unary" && durationMs(grpc.deadline ?? "1ms")! > MAX_GRPC_DEADLINE_MS)
      issues.push({
        path: [...at, "deadline"],
        message: `deadline is 1ms…${MAX_GRPC_DEADLINE_MS / 60_000}m for a unary call`,
      })
  }
  const call = {
    ...(grpc.ok === undefined ? {} : { ok: grpc.ok }),
    ...(refusals.length === 0 ? {} : { refusals }),
    ...(grpc.authority === undefined ? {} : { authority: grpc.authority }),
    ...(grpc.maxReceive === undefined ? {} : { maxReceiveBytes: parseBytes(grpc.maxReceive)! }),
    ...(grpc.maxSend === undefined ? {} : { maxSendBytes: parseBytes(grpc.maxSend)! }),
    ...(grpc.compression === undefined ? {} : { compression: grpc.compression }),
  }
  if (codec !== undefined && issues.length === 0)
    return Result.succeed({
      codec: codec.body,
      kind: "unary",
      deadlineMs: durationMs(grpc.deadline ?? "") ?? DEFAULT_DEADLINE_MS,
      ...call,
    })
  if (issues.length > 0 || method === undefined || Result.isFailure(method)) return Result.fail(issues)
  return Result.succeed({
    schema: schema!,
    ...method.success,
    deadlineMs: grpc.deadline === undefined ? defaultDeadlineMs(grpc, method.success) : durationMs(grpc.deadline)!,
    ...call,
    ...streamPlan(grpc, method.success, schemas),
  })
}

/** A call without a schema is unary: nothing says that its method streams. */
function codecIssues(
  step: ArazzoDocumentStep,
  grpc: AuthoredGrpc,
  { contentType, body }: NonNullable<AuthoredGrpc["codec"]>,
  at: readonly string[],
): readonly StepIssue[] {
  const own = step.requestBody?.contentType
  const { payload } = step.requestBody ?? {}
  return [
    ...STREAM_FIELDS.filter((field) => grpc[field] !== undefined).map((field) => ({
      path: [...at, field],
      message: `${field} belongs to a streaming method, and a call with codec is unary`,
    })),
    ...(durationMs(grpc.deadline ?? "1ms")! > MAX_GRPC_DEADLINE_MS
      ? [{ path: [...at, "deadline"], message: `deadline is 1ms…${MAX_GRPC_DEADLINE_MS / 60_000}m for a unary call` }]
      : []),
    ...(payload === undefined
      ? [{ path: ["requestBody"], message: "A gRPC step needs a requestBody with a payload, the message" }]
      : []),
    ...(own === undefined || own === contentType
      ? []
      : [
          {
            path: ["requestBody", "contentType"],
            message: `grpc.codec sends ${contentType}: drop the contentType of requestBody`,
          },
        ]),
    ...(body === "bytes" && grpc.compression !== undefined && Predicate.isObject(payload) && "file" in payload
      ? [{ path: [...at, "compression"], message: "a message from a file goes out as it is: drop compression" }]
      : []),
  ]
}

/** Omitted: the holds and timeouts of `messages`, or `hold`, and a reserve; 60s without them. */
function defaultDeadlineMs(grpc: AuthoredGrpc, method: Stream): number {
  if (grpc.messages !== undefined) return sessionUpperMs(sessionOf(grpc, method), []) + DEADLINE_RESERVE_MS
  return Math.max(DEFAULT_DEADLINE_MS, grpc.hold === undefined ? 0 : durationMs(grpc.hold)! + DEADLINE_RESERVE_MS)
}
