/**
 * `capacitylab-load echo` (6.24): a target on this computer that tells back what it was sent and answers as asked:
 * `?delay=100ms~20ms&status=503&errors=5%&size=10kb`, or the same line in the header `x-echo`. For checking a
 * scenario and a report without a service of one's own; it is slower than the generator, so it measures nothing.
 */
import { createHash } from "node:crypto"
import { Result } from "effect"
import { durationMs } from "./duration.js"

export const ECHO_LIMITS = {
  delayMs: 60_000,
  sizeBytes: 10 * 1024 * 1024,
  atOnce: 10_000,
  redirects: 20,
  events: 10_000,
  /** How much of a sent body the answer repeats; its hash covers all of it. */
  bodyShown: 64 * 1024,
} as const
const DEFAULT_INTERVAL_MS = 100

export type EchoOrder = Readonly<{
  delay: Readonly<{ ms: number; spreadMs: number }>
  status: number
  /** Share of the answers that get `status` (500 without one); the others get 200. */
  errors?: number
  size?: number
  redirect?: number
  sse?: number
  intervalMs: number
  headers: readonly (readonly [string, string])[]
  cookies: readonly (readonly [string, string])[]
}>

const SIZE = /^(\d+(?:\.\d+)?)(b|kb|mb|kib|mib)?$/iu
const UNIT: Readonly<Record<string, number>> = { b: 1, kb: 1000, mb: 1_000_000, kib: 1024, mib: 1024 * 1024 }
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u
/** What the server itself writes: changing it would break the answer. */
const OWN_HEADERS = new Set(["content-length", "transfer-encoding", "connection", "date", "location"])

const whole = (raw: string, most: number): number | undefined =>
  /^\d{1,9}$/u.test(raw) && Number(raw) <= most ? Number(raw) : undefined

/** Reads the order of one request: the query, then `x-echo`, whose fields win. Unknown names are the scenario's own. */
export function parseEchoOrder(query: URLSearchParams, header: string | null): Result.Result<EchoOrder, string> {
  const given = new Map([...query, ...new URLSearchParams(header ?? "")])
  const headers: (readonly [string, string])[] = []
  const cookies: (readonly [string, string])[] = []
  for (const [name, value] of given) {
    const part = /^(header|cookie)\.(.+)$/su.exec(name)
    if (part === null) continue
    const [, kind, key = ""] = part
    if (!TOKEN.test(key) || !/^[\t\u0020-\u007e]*$/u.test(value) || (kind === "cookie" && value.includes(";")))
      return Result.fail(`${name} is not a ${kind} an answer can carry`)
    if (kind === "header" && OWN_HEADERS.has(key.toLowerCase()))
      return Result.fail(`${name} is written by the server itself`)
    ;(kind === "header" ? headers : cookies).push([key, value])
  }
  const [mean = "", spread, ...more] = (given.get("delay") ?? "0ms").split("~")
  const ms = durationMs(mean)
  const spreadMs = spread === undefined ? 0 : durationMs(spread)
  if (ms === undefined || spreadMs === undefined || more.length > 0 || ms + spreadMs > ECHO_LIMITS.delayMs)
    return Result.fail("delay is a time or time~spread, up to 60s: delay=100ms~20ms")
  const errors = /^(\d+(?:\.\d+)?)%$/u.exec(given.get("errors") ?? "0%")?.[1]
  if (errors === undefined || Number(errors) > 100) return Result.fail("errors is a share: errors=5%")
  const status = whole(given.get("status") ?? (given.has("errors") ? "500" : "200"), 599)
  if (status === undefined || status < 200) return Result.fail("status is 200 to 599")
  const [, amount, unit = "b"] = SIZE.exec(given.get("size") ?? "0b") ?? []
  const size = Math.round(Number(amount) * UNIT[unit.toLowerCase()]!)
  if (amount === undefined || size > ECHO_LIMITS.sizeBytes) return Result.fail("size is up to 10MiB: size=10kb")
  const redirect = whole(given.get("redirect") ?? "0", ECHO_LIMITS.redirects)
  if (redirect === undefined) return Result.fail(`redirect is 0 to ${ECHO_LIMITS.redirects}`)
  const sse = whole(given.get("sse") ?? "0", ECHO_LIMITS.events)
  if (sse === undefined) return Result.fail(`sse is 0 to ${ECHO_LIMITS.events} events`)
  const intervalMs = given.has("interval") ? durationMs(given.get("interval")) : DEFAULT_INTERVAL_MS
  if (intervalMs === undefined || intervalMs > ECHO_LIMITS.delayMs) return Result.fail("interval is a time up to 60s")
  return Result.succeed({
    delay: { ms, spreadMs },
    status,
    ...(given.has("errors") ? { errors: Number(errors) / 100 } : {}),
    ...(given.has("size") ? { size } : {}),
    ...(redirect === 0 ? {} : { redirect }),
    ...(sse === 0 ? {} : { sse }),
    intervalMs,
    headers,
    cookies,
  })
}

/** The answer is JSON of exactly `size` bytes when it fits: spaces after JSON change nothing. */
function sized(json: string, size: number | undefined): Uint8Array {
  const body = Buffer.from(`${json}\n`)
  if (size === undefined) return body
  return size >= body.length ? Buffer.concat([body, Buffer.alloc(size - body.length, " ")]) : Buffer.alloc(size, "x")
}

/** A client that left does not hold its place until the end of the delay. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(resolve, ms)
  signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true })
  return promise
}

/** Where the next request of a chain goes: the same address with one redirect less. */
function nextHop(url: URL, header: string | null, left: number): string {
  const next = new URL(url)
  // The header is sent again by the client, and its field would win: the count moves on only in the query.
  if (new URLSearchParams(header ?? "").has("redirect")) return ""
  next.searchParams.set("redirect", String(left - 1))
  return `${next.pathname}${next.search}`
}

function events(count: number, intervalMs: number, signal: AbortSignal): ReadableStream<Uint8Array> {
  let sent = 0
  return new ReadableStream({
    async pull(controller) {
      if (sent > 0) await Bun.sleep(intervalMs)
      if (signal.aborted) return controller.close()
      controller.enqueue(Buffer.from(`id: ${sent}\ndata: ${JSON.stringify({ event: sent })}\n\n`))
      sent += 1
      if (sent === count) controller.close()
    },
  })
}

export const startEcho = ({ port, hostname }: Readonly<{ port: number; hostname: string }>) => {
  let atOnce = 0
  const answer = async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const header = request.headers.get("x-echo")
    const parsed = parseEchoOrder(url.searchParams, header)
    const bytes = new Uint8Array(await request.arrayBuffer())
    if (Result.isFailure(parsed))
      return Response.json({ error: parsed.failure }, { status: 400, headers: { "x-echo-error": "1" } })
    const order = parsed.success
    const wait = order.delay.ms + (Math.random() * 2 - 1) * order.delay.spreadMs
    if (wait > 0) await pause(wait, request.signal)
    const headers = new Headers(order.headers.map(([name, value]) => [name, value]))
    for (const [name, value] of order.cookies) headers.append("set-cookie", `${name}=${value}; Path=/`)
    if (order.redirect !== undefined) {
      const location = nextHop(url, header, order.redirect)
      if (location === "") return Response.json({ error: "redirect goes in the query, not in x-echo" }, { status: 400 })
      headers.set("location", location)
      return new Response(null, { status: 302, headers })
    }
    const status = order.errors === undefined || Math.random() < order.errors ? order.status : 200
    if (order.sse !== undefined) {
      headers.set("content-type", "text/event-stream")
      headers.set("cache-control", "no-store")
      return new Response(events(order.sse, order.intervalMs, request.signal), { status, headers })
    }
    // These statuses have no body.
    if ([204, 205, 304].includes(status)) return new Response(null, { status, headers })
    const body = Buffer.from(bytes)
    const told = {
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(
        [...new Set(url.searchParams.keys())].map((name) => {
          const all = url.searchParams.getAll(name)
          return [name, all.length === 1 ? all[0] : all]
        }),
      ),
      headers: Object.fromEntries(request.headers),
      body: body.subarray(0, ECHO_LIMITS.bodyShown).toString("utf8"),
      ...(body.length > ECHO_LIMITS.bodyShown ? { bodyBytes: body.length } : {}),
      bodySha256: createHash("sha256").update(body).digest("hex"),
    }
    if (!headers.has("content-type"))
      headers.set(
        "content-type",
        order.size !== undefined && order.size < JSON.stringify(told).length ? "text/plain" : "application/json",
      )
    headers.set("x-content-type-options", "nosniff")
    return new Response(sized(JSON.stringify(told), order.size), { status, headers })
  }
  return Bun.serve({
    port,
    hostname,
    // Longer than the longest delay.
    idleTimeout: 120,
    maxRequestBodySize: 64 * 1024 * 1024,
    websocket: {
      idleTimeout: 960,
      message: (socket, message) => void socket.send(message),
    },
    async fetch(request, server) {
      if (new URL(request.url).pathname === "/ws" && server.upgrade(request)) return undefined
      if (atOnce >= ECHO_LIMITS.atOnce)
        return Response.json(
          { error: "too many requests at once" },
          { status: 503, headers: { "x-echo-overload": "1" } },
        )
      atOnce += 1
      try {
        return await answer(request)
      } finally {
        atOnce -= 1
      }
    },
  })
}
