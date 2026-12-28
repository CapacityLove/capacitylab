// Клиент gRPC для команд CLI: один поток поверх `node:http2`, кадры и статус из трейлеров. Нагрузку он не создаёт.
import { connect, constants, type IncomingHttpHeaders } from "node:http2"
import { rootCertificates } from "node:tls"
import { GRPC_CODES } from "../shared/schema-fields.js"

export type GrpcCodeName = (typeof GRPC_CODES)[number]

/** Чем кончился вызов, если не OK. `answered` — код назвал сервер, а не отсутствие связи. */
export class GrpcFailure extends Error {
  constructor(
    readonly code: GrpcCodeName,
    message: string,
    readonly answered: boolean,
  ) {
    super(message)
  }
}

export type GrpcTarget = Readonly<{
  /** `https://host[:port]` или `http://host[:port]`. */
  origin: string
  authority?: string
  metadata: Readonly<Record<string, string | readonly string[]>>
  /** Корневые сертификаты PEM сверх системных. */
  ca?: string
}>

const PREFIX = 5
const HTTP_CODES: Readonly<Record<number, GrpcCodeName>> = {
  400: "INTERNAL",
  401: "UNAUTHENTICATED",
  403: "PERMISSION_DENIED",
  404: "UNIMPLEMENTED",
  429: "UNAVAILABLE",
  502: "UNAVAILABLE",
  503: "UNAVAILABLE",
  504: "UNAVAILABLE",
}

function frame(message: Uint8Array): Buffer {
  const head = Buffer.alloc(PREFIX)
  head.writeUInt32BE(message.length, 1)
  return Buffer.concat([head, message])
}

/** Код и текст статуса: из трейлеров, из заголовков ответа без тела или по статусу HTTP. */
export function statusOf(
  headers: IncomingHttpHeaders,
  trailers: IncomingHttpHeaders,
): Readonly<{ code: GrpcCodeName; message: string }> {
  const from = trailers["grpc-status"] === undefined ? headers : trailers
  const raw = from["grpc-status"]
  const http = Number(headers[":status"] ?? 0)
  if (raw === undefined) return { code: HTTP_CODES[http] ?? "UNKNOWN", message: `no grpc-status, HTTP ${http}` }
  const text = String(from["grpc-message"] ?? "")
  try {
    return { code: GRPC_CODES[Number(raw)] ?? "UNKNOWN", message: decodeURIComponent(text) }
  } catch {
    return { code: GRPC_CODES[Number(raw)] ?? "UNKNOWN", message: text }
  }
}

export type GrpcDialog = Readonly<{
  /** Шлёт сообщение и ждёт следующего ответа. */
  ask: (message: Uint8Array) => Promise<Uint8Array>
}>

/** Открывает поток `path`, ведёт на нём разговор и закрывает соединение. `limitBytes` — предел всех ответов вместе. */
export async function grpcDialog<A>(
  target: GrpcTarget,
  path: string,
  options: Readonly<{ deadlineMs: number; limitBytes: number }>,
  talk: (dialog: GrpcDialog) => Promise<A>,
): Promise<A> {
  const session = connect(target.origin, target.ca === undefined ? {} : { ca: [...rootCertificates, target.ca] })
  let waiting: { resolve: (message: Uint8Array) => void; reject: (failure: GrpcFailure) => void } | undefined
  let over: GrpcFailure | undefined
  const ready: Uint8Array[] = []
  const end = (failure: GrpcFailure) => {
    over ??= failure
    waiting?.reject(over)
    waiting = undefined
  }
  const timer = setTimeout(
    () => end(new GrpcFailure("DEADLINE_EXCEEDED", `no answer in ${options.deadlineMs / 1000} s`, false)),
    options.deadlineMs,
  )
  session.on("error", (error: Error) => end(new GrpcFailure("UNAVAILABLE", error.message, false)))
  try {
    const stream = session.request({
      ":method": "POST",
      ":path": path,
      ...(target.authority === undefined ? {} : { ":authority": target.authority }),
      "content-type": "application/grpc",
      te: "trailers",
      "grpc-timeout": `${options.deadlineMs}m`,
      ...target.metadata,
    })
    let headers: IncomingHttpHeaders = {}
    let trailers: IncomingHttpHeaders = {}
    let rest = Buffer.alloc(0)
    let received = 0
    stream.on("response", (got) => (headers = got))
    stream.on("trailers", (got) => (trailers = got))
    stream.on("data", (chunk: Buffer) => {
      received += chunk.length
      if (received > options.limitBytes) {
        end(new GrpcFailure("RESOURCE_EXHAUSTED", `the answers are larger than ${options.limitBytes} bytes`, true))
        stream.close(constants.NGHTTP2_CANCEL)
        return
      }
      rest = Buffer.concat([rest, chunk])
      while (rest.length >= PREFIX && rest.length >= PREFIX + rest.readUInt32BE(1)) {
        const size = rest.readUInt32BE(1)
        if (rest[0] !== 0) end(new GrpcFailure("INTERNAL", "a compressed message nobody asked for", true))
        ready.push(rest.subarray(PREFIX, PREFIX + size))
        rest = rest.subarray(PREFIX + size)
      }
      if (waiting !== undefined && ready.length > 0) {
        waiting.resolve(ready.shift()!)
        waiting = undefined
      }
    })
    stream.on("error", (error: Error) => end(new GrpcFailure("UNAVAILABLE", error.message, false)))
    stream.on("close", () => {
      if (headers[":status"] === undefined)
        return end(new GrpcFailure("UNAVAILABLE", "the connection closed without an answer", false))
      const status = statusOf(headers, trailers)
      end(new GrpcFailure(status.code, status.message, true))
    })
    const result = await talk({
      ask: (message) => {
        if (over !== undefined) return Promise.reject(over)
        const queued = ready.shift()
        if (queued !== undefined) return Promise.resolve(queued)
        const { promise, resolve, reject } = Promise.withResolvers<Uint8Array>()
        waiting = { resolve, reject }
        stream.write(frame(message))
        return promise
      },
    })
    stream.end()
    return result
  } finally {
    clearTimeout(timer)
    session.destroy()
  }
}
