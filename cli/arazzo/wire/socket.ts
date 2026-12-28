// Шаг `socket`: свой протокол поверх TCP или TLS — границы сообщений и список «отправить — дождаться».
import { Result, Schema } from "effect"
import type { Json, JsonObject } from "../arazzo-document.js"
import { ProtoSchemas } from "../../protobuf-schema.js"
import { sessionCodec } from "../websocket-step.js"
import {
  bytesSchema,
  byteLength,
  connectSchema,
  expectSchema,
  intBetween,
  list,
  ms,
  planPool,
  poolSchema,
  text,
  waitSchema,
  wireProtocol,
} from "./protocol.js"
import { settingDuration } from "../../../shared/program/http-settings.js"

const NO_FRAMING = "socket needs framing: how does a message end?"
const framingSchema = Schema.Union([
  Schema.Struct({ until: bytesSchema }),
  Schema.Struct({
    length: Schema.Literals([1, 2, 4]),
    endian: Schema.optionalKey(Schema.Literals(["big", "little"])),
    includesHeader: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ size: intBetween(1, 1_048_576) }),
  Schema.Struct({ close: Schema.Literal(true) }),
  Schema.Struct({ silence: settingDuration("10ms", "5s") }),
])
const codesSchema = list(text(128), 256)
const socketSchema = Schema.Struct({
  framing: Schema.optionalKey(framingSchema),
  codec: Schema.optionalKey(
    Schema.Struct({ protobuf: Schema.Struct({ schema: text(64), send: text(256), receive: text(256) }) }),
  ),
  messages: list(
    Schema.Struct({
      send: Schema.optionalKey(Schema.Union([bytesSchema, Schema.Struct({ protobuf: Schema.Json })])),
      expect: Schema.optionalKey(expectSchema),
      timeout: Schema.optionalKey(waitSchema),
      hold: Schema.optionalKey(waitSchema),
      close: Schema.optionalKey(Schema.Literal("write")),
    }).check(
      Schema.makeFilter(
        (message) =>
          ["send", "expect", "hold", "close"].some((key) => key in message) ||
          "A message sends, expects, holds or closes: write at least one of send, expect, hold, close",
      ),
      Schema.makeFilter(
        (message) => message.timeout === undefined || message.expect !== undefined || "timeout belongs to expect",
      ),
    ),
    64,
  ),
  failWhen: Schema.optionalKey(
    Schema.Struct({
      code: Schema.Struct({ between: Schema.Tuple([Schema.String, Schema.String]) }),
      in: Schema.optionalKey(codesSchema),
      notIn: Schema.optionalKey(codesSchema),
    }).check(
      Schema.makeFilter(
        (rule) => (rule.in === undefined) !== (rule.notIn === undefined) || "failWhen takes one of in and notIn",
      ),
      Schema.makeFilter(
        (rule) => rule.code.between.some((edge) => edge !== "") || "between needs at least one of its two marks",
      ),
    ),
  ),
})

const DEFAULT_WAIT_MS = 10_000

function planFraming(framing: typeof framingSchema.Type): JsonObject {
  if ("until" in framing) return { kind: "until", mark: framing.until as Json }
  if ("length" in framing)
    return {
      kind: "length",
      bytes: framing.length,
      ...(framing.endian === "little" ? { little: true } : {}),
      ...(framing.includesHeader === true ? { includesHeader: true } : {}),
    }
  if ("size" in framing) return { kind: "size", bytes: framing.size }
  if ("close" in framing) return { kind: "close" }
  return { kind: "silence", ms: ms(framing.silence, 0) }
}

export const socket = wireProtocol({
  protocol: "socket",
  schemes: { tcp: "tcp", tls: "tls" },
  endpoint: Schema.Struct({
    connectTimeout: Schema.optionalKey(connectSchema),
    pool: Schema.optionalKey(poolSchema),
  }),
  step: socketSchema,
  plan: ({ connectTimeout, pool }) => ({
    connectMs: ms(connectTimeout, DEFAULT_WAIT_MS),
    ...(pool === undefined ? {} : planPool(pool)),
  }),
  compile: (step, { scheme, protos, issue }) => {
    if (step.framing === undefined) issue([], NO_FRAMING)
    else if ("until" in step.framing) {
      const length = byteLength(step.framing.until)
      if (length === undefined || length < 1 || length > 16)
        issue(["framing", "until"], "until is a literal mark of 1 to 16 bytes")
    }
    const codec = sessionCodec(
      { ...(step.codec === undefined ? {} : { codec: step.codec }), messages: [] },
      new ProtoSchemas(protos),
    )
    if (Result.isFailure(codec)) issue(["codec", "protobuf", ...codec.failure.path], codec.failure.message)
    for (const [index, message] of step.messages.entries()) {
      if (message.close !== undefined && scheme === "tls")
        issue(["messages", index, "close"], "close: write needs plain tcp://: a TLS connection closes as a whole")
      if (typeof message.send === "object" && "protobuf" in message.send && step.codec === undefined)
        issue(["messages", index, "send"], "{protobuf} needs codec: {protobuf: {schema, send, receive}}")
    }
    const compiled = Result.getOrUndefined(codec)
    return {
      wire: {
        ...(step.framing === undefined ? {} : { framing: planFraming(step.framing) }),
        ...(compiled === undefined ? {} : { codec: compiled as unknown as Json }),
        ...(step.failWhen === undefined
          ? {}
          : {
              failWhen: {
                left: step.failWhen.code.between[0],
                right: step.failWhen.code.between[1],
                ...(step.failWhen.notIn === undefined ? {} : { allowed: true }),
                codes: step.failWhen.in ?? step.failWhen.notIn ?? [],
              },
            }),
      },
      input: step.messages.map((message) => ({
        ...(message.send === undefined ? {} : { send: message.send as Json }),
        ...(message.close === undefined ? {} : { close: message.close }),
        ...(message.expect === undefined
          ? {}
          : { expect: message.expect as Json, timeoutMs: ms(message.timeout, DEFAULT_WAIT_MS) }),
        ...(message.hold === undefined ? {} : { holdMs: ms(message.hold, 0) }),
      })),
      verb: "SOCKET",
    }
  },
})
