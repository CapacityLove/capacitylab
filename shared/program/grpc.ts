// Вызов gRPC в плане: имена кодов — как в `google.rpc.Code`.
import { Schema } from "effect"
import { GRPC_CODES } from "../schema-fields"

export const GRPC_CONTENT_TYPE = /^application\/grpc(?:\+proto)?(?:\s*;|$)/iu
/** Metadata the call itself writes. */
export const isGrpcOwnHeader = (name: string) => /^(?:grpc-.*|:.*|te|content-type|connection)$/iu.test(name)
export const MAX_GRPC_DEADLINE_MS = 600_000
/** A stream lives longer: an hour of its messages and a reserve. */
export const MAX_GRPC_STREAM_DEADLINE_MS = 3_610_000

const code = Schema.Literals(GRPC_CODES)
const messageName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
export const grpcAuthority = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._[\]:-]{1,255}$/u))
export const GRPC_MESSAGE_LIMITS = { minimum: 1024, maximum: 64 * 1024 ** 2 } as const
const messageLimit = Schema.Int.check(Schema.isBetween(GRPC_MESSAGE_LIMITS))
/** Сообщение без `.proto`: уходит как написано, ответ читается так же. */
export const GRPC_CODECS = ["json", "text", "bytes"] as const
/** `schema`, `request` и `response` — у сообщений protobuf, `codec` — у прочих. */
export const stepGrpcFields = {
  schema: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  request: Schema.optionalKey(messageName),
  response: Schema.optionalKey(messageName),
  codec: Schema.optionalKey(Schema.Literals(GRPC_CODECS)),
  kind: Schema.Literals(["unary", "server", "client", "bidi"]),
  deadlineMs: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_GRPC_STREAM_DEADLINE_MS })),
  /** Omitted: only OK. */
  ok: Schema.optionalKey(Schema.Array(code)),
  refusals: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String, codes: Schema.Array(code) }))),
  authority: Schema.optionalKey(grpcAuthority),
  /** Bytes of one message, as in its frame and unpacked; 4 MiB when omitted. */
  maxReceiveBytes: Schema.optionalKey(messageLimit),
  maxSendBytes: Schema.optionalKey(messageLimit),
  compression: Schema.optionalKey(Schema.Literal("gzip")),
}
export const GRPC_MESSAGE_TIMES = ["start", "sent", "received"] as const
