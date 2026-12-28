// Шаг WebSocket LOAD/ (`x-capacitylab-websocket`, load-websocket и load-rooms): компиляция в форму плана и
// проверки `check` — длительности, кодек protobuf, условия, места комнаты. Чистые функции.
import { Result } from "effect"
import { noSchema, type ProtoSchemas, type ProtobufCodec } from "../protobuf-schema.js"
import { pointerField, presenceOf, valueIssues } from "../protobuf-values.js"
import { MAX_SESSION_MS, parseSessionDurationMs } from "../stop.js"
import { parseBytes } from "./step-checks.js"
import { type DocumentSteps, documentSteps, noTables, roomSizeOf } from "./document-steps.js"
import { MAX_SEND_BYTES } from "../../shared/program/session-conditions.js"
import { parseSessionOutputSelector } from "../../shared/program/business-expressions.js"
import { outputContext } from "../../shared/program/json-selection.js"
import { messagesBounds } from "../../shared/engine-load.js"
import {
  type AuthoredRepeat,
  type FlatMessage,
  flatMessages,
  helloMessages,
  rendersLate,
  socketPayload,
} from "./session-messages.js"
import { openingOf } from "./session-step.js"
import { type AuthoredMedia, compileMedia } from "./media-step.js"

type Path = readonly PropertyKey[]
export type StepIssue = Readonly<{ path: Path; message: string }>

type Condition = Readonly<Record<string, unknown>>
export type Match = Condition | readonly Condition[]
type Seats = readonly (number | string)[]
/** Ряд сообщений, которых ждут вперемешку с другими (`collect`). */
type AuthoredSeries = Readonly<{
  match: Match
  count?: number
  timeout?: string | number
  first?: string
  next?: string
  checks?: Match
  stops?: Match
}>
export type AuthoredSession = Readonly<{
  subprotocol?: string | readonly string[]
  codec?: Readonly<{ protobuf: Readonly<{ schema: string; send: string; receive: string }> }>
  heartbeat?: Readonly<{ every: string | number; send: unknown }>
  sendQueue?: string | number
  tally?: Readonly<Record<string, Match>>
  ping?: Readonly<{ every: string | number; timeout?: string | number; onTimeout?: "count" | "close" }>
  close?: Readonly<{ code?: number; reason?: string; timeout?: string | number; expect?: readonly number[] }>
  error?: readonly Match[]
  strictSubprotocol?: boolean
  socketio?: Readonly<{
    transport?: "websocket" | "polling"
    namespace?: string
    auth?: Readonly<Record<string, unknown>>
  }>
  compression?: "deflate"
  compressMin?: number
  reconnect?: Readonly<{
    maxAttempts?: number
    delay?: string | number
    backoff?: number
    maxDelay?: string | number
    jitter?: number
    on?: readonly ("broken" | number)[]
  }>
  onConnected?: readonly Readonly<Record<string, unknown>>[]
  capture?: readonly Readonly<{ when?: Match; on?: "first" | "last"; set: Readonly<Record<string, string>> }>[]
  answer?: readonly Readonly<{
    when: Match
    send: unknown
    ack?: true
    after?: string | number
    reply?: Match
    timeout?: string | number
    name?: string
  }>[]
  messages: readonly Readonly<Record<string, unknown>>[]
  media?: Readonly<{ livekit: AuthoredMedia }>
}>

/** Move names of a WebSocket or streaming step: the engine refuses more (`session.MaxMoves`). */
export const MAX_MOVES = 16
export const MOVE_NAME = /^[a-z][a-z0-9_]{0,31}$/u

/** How long a message or stream command waits for its reply or expected event when it sets no timeout. */
export const DEFAULT_REPLY_TIMEOUT_MS = 10_000
const DEFAULT_HEARTBEAT_MS = 1000
const PING_MIN_MS = 1000
const MAX_MESSAGES = 64
const MAX_ROUNDS = 100_000
/** Pings that wait for their pong at once. */
const MAX_PINGS = 16
const MAX_COMPRESS_MIN = 65_536
const MAX_RETRY_DELAY_MS = 60_000
const MAX_RETRY_PAUSE_MS = 300_000
const MAX_CLOSE_REASON = 123
const MAX_CLOSE_WAIT_MS = 30_000
const MAX_AFTER_MS = 600_000
/** Bounds of `sendQueue`: bytes a session may keep unsent. */
export const SEND_QUEUE_MIN = 65_536
export const SEND_QUEUE_MAX = 16_777_216

/** `sendQueue` in bytes; undefined — malformed or out of bounds. */
export function sendQueueBytes(value: string | number): number | undefined {
  const bytes = parseBytes(value)
  return bytes === undefined || !Number.isInteger(bytes) || bytes < SEND_QUEUE_MIN || bytes > SEND_QUEUE_MAX
    ? undefined
    : bytes
}
export const SESSION_NAME = /^[A-Za-z0-9_]{1,32}$/u
const TCHAR = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u
const ITERATION_VALUE = /^\$(?:inputs\.|steps\.|room\.)/u

type AuthoredBytes = Readonly<{ hex: string } | { base64: string } | { file: string }>
const bytesOf = (value: AuthoredBytes): Buffer =>
  "hex" in value ? Buffer.from(value.hex, "hex") : Buffer.from("base64" in value ? value.base64 : "", "base64")
const planBytes = (value: AuthoredBytes) =>
  "file" in value ? { file: value.file } : { base64: bytesOf(value).toString("base64") }

const pingMs = (value: string | number) => parseSessionDurationMs(value, MAX_AFTER_MS) ?? PING_MIN_MS

const conditions = (match: Match): readonly Condition[] => (Array.isArray(match) ? match : [match as Condition])

/** `"1-9"`, `3` → seat numbers; undefined when a range is malformed. */
export function expandSeats(seats: Seats): number[] | undefined {
  const out: number[] = []
  for (const seat of seats) {
    if (typeof seat === "number") {
      if (!Number.isInteger(seat)) return undefined
      out.push(seat)
      continue
    }
    const range = /^\s*(\d+)\s*-\s*(\d+)\s*$/u.exec(seat) ?? /^\s*(\d+)\s*$/u.exec(seat)
    if (range === null) return undefined
    const from = Number(range[1])
    const to = Number(range[2] ?? range[1])
    if (to < from) return undefined
    for (let n = from; n <= to; n++) out.push(n)
  }
  return out
}

/** `2s` or `1s-5s` → [min, max] ms up to `most`, 10 minutes when not named. */
export function parseAfter(value: string | number, most = MAX_AFTER_MS): readonly [number, number] | undefined {
  if (typeof value === "string" && value.includes("-")) {
    const [from, to] = value.split("-")
    const min = parseSessionDurationMs(from, most, 0)
    const max = parseSessionDurationMs(to, most, 0)
    return min === undefined || max === undefined || max < min ? undefined : [min, max]
  }
  const ms = parseSessionDurationMs(value, most, 0)
  return ms === undefined ? undefined : [ms, ms]
}

/** An answer or heartbeat value: `{random: {...}}` becomes the engine's `{"$random": {...}}`. */
function template(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(template)
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
    if (entries.length === 1 && entries[0]![0] === "random") return { $random: entries[0]![1] }
    return Object.fromEntries(entries.map(([key, item]) => [key, template(item)]))
  }
  return value
}

const dynamic = (value: unknown): boolean => {
  const text = JSON.stringify(value) ?? ""
  return /"\$(?:session|message|inputs|steps|room)\b/u.test(text) || /"random"\s*:/u.test(text)
}
const frameText = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value))
const withSeats = (seats: Seats | undefined) => {
  const expanded = seats === undefined ? undefined : expandSeats(seats)
  return expanded === undefined ? {} : { seats: [...new Set(expanded)].sort((a, b) => a - b) }
}

/** The plan's `websocket` of a step; its schema goes into `schemas` unless the plan of the first engines carries it. */
export function compileWebsocket(session: AuthoredSession, schemas: ProtoSchemas): unknown {
  const codec = Result.getOrUndefined(sessionCodec(session, schemas))
  const declared = session.codec?.protobuf
  const binary = codec !== undefined
  return {
    ...(session.subprotocol === undefined ? {} : { subprotocol: session.subprotocol }),
    ...(codec === undefined || declared === undefined
      ? {}
      : { codec: { protobuf: schemas.inline(declared.schema, codec) ? codec : schemas.use(declared, codec) } }),
    ...(session.heartbeat === undefined
      ? {}
      : {
          heartbeat: {
            everyMs: parseSessionDurationMs(session.heartbeat.every, MAX_AFTER_MS, 100) ?? DEFAULT_HEARTBEAT_MS,
            ...(binary || dynamic(session.heartbeat.send)
              ? { value: template(session.heartbeat.send) }
              : { send: frameText(session.heartbeat.send) }),
          },
        }),
    ...(session.sendQueue === undefined ? {} : { sendQueueBytes: sendQueueBytes(session.sendQueue) ?? SEND_QUEUE_MIN }),
    ...(session.ping === undefined
      ? {}
      : {
          ping: {
            everyMs: pingMs(session.ping.every),
            timeoutMs: pingMs(session.ping.timeout ?? session.ping.every),
            close: session.ping.onTimeout === "close",
          },
        }),
    ...(session.close === undefined
      ? {}
      : {
          close: {
            ...(session.close.code === undefined ? {} : { code: session.close.code }),
            ...(session.close.reason === undefined ? {} : { reason: session.close.reason }),
            ...(session.close.timeout === undefined
              ? {}
              : { timeoutMs: parseSessionDurationMs(session.close.timeout, MAX_CLOSE_WAIT_MS, 0) ?? 0 }),
            ...(session.close.expect === undefined ? {} : { expect: session.close.expect }),
          },
        }),
    ...(session.error === undefined ? {} : { error: session.error }),
    ...(session.strictSubprotocol === true ? { strictSubprotocol: true } : {}),
    ...(session.socketio === undefined
      ? {}
      : {
          socketio: {
            ...(session.socketio.transport === "polling" ? { transport: "polling" } : {}),
            namespace: session.socketio.namespace ?? "/",
            ...(session.socketio.auth === undefined ? {} : { auth: true }),
          },
        }),
    ...(session.compression === undefined ? {} : { compression: session.compression }),
    ...(session.compressMin === undefined ? {} : { compressMinBytes: session.compressMin }),
    ...(session.reconnect === undefined
      ? {}
      : {
          reconnect: {
            maxAttempts: session.reconnect.maxAttempts ?? 10,
            delayMs: parseSessionDurationMs(session.reconnect.delay, MAX_RETRY_DELAY_MS) ?? 1000,
            backoff: session.reconnect.backoff ?? 2,
            maxDelayMs: parseSessionDurationMs(session.reconnect.maxDelay, MAX_RETRY_PAUSE_MS) ?? 30_000,
            jitter: session.reconnect.jitter ?? 0.5,
            on: session.reconnect.on ?? ["broken"],
          },
        }),
    ...(session.onConnected === undefined ? {} : { onConnected: compileMessages(helloMessages(session.onConnected)) }),
    ...(session.capture === undefined ? {} : { capture: session.capture }),
    ...(session.media === undefined ? {} : { media: compileMedia(session.media) }),
    ...(session.tally === undefined ? {} : { tally: session.tally }),
    ...(session.answer === undefined
      ? {}
      : {
          answers: session.answer.map((answer) => {
            const after = answer.after === undefined ? undefined : parseAfter(answer.after)
            const measured = answer.reply !== undefined || answer.ack === true
            if (!binary && !measured && after === undefined && !dynamic(answer.send))
              return { when: answer.when, send: frameText(answer.send) }
            return {
              when: answer.when,
              value: template(answer.send),
              ...(after === undefined ? {} : { after: { minMs: after[0], maxMs: after[1] } }),
              ...(answer.ack === true ? { ack: true } : {}),
              ...(measured
                ? {
                    reply: {
                      match: answer.reply ?? { pointer: "/0", equals: null },
                      timeoutMs: parseSessionDurationMs(answer.timeout) ?? DEFAULT_REPLY_TIMEOUT_MS,
                    },
                  }
                : {}),
              ...(measured && answer.name !== undefined ? { name: answer.name } : {}),
            }
          }),
        }),
    ...(session.messages.length === 0
      ? {}
      : {
          messages: compileMessages(flatMessages(session.messages)),
        }),
  }
}

const isMeasured = (message: Readonly<Record<string, unknown>>) =>
  message["reply"] !== undefined || message["ack"] === true

function compileMessages(messages: readonly FlatMessage[]): readonly Readonly<Record<string, unknown>>[] {
  return messages.map((item) => {
    if (item.kind === "end") return { repeatEnd: true }
    if (item.kind === "start") {
      const { count, until, max } = item.repeat
      const every = item.repeat.every === undefined ? undefined : parseAfter(item.repeat.every, MAX_SESSION_MS)
      return {
        repeatStart: {
          ...(count === undefined ? {} : { count }),
          ...(item.repeat.for === undefined ? {} : { forMs: parseSessionDurationMs(item.repeat.for) ?? 1 }),
          ...(until === undefined ? {} : { until }),
          ...(max === undefined ? {} : { max }),
          ...(every === undefined ? {} : { everyMs: every }),
        },
      }
    }
    const { message } = item
    const seats = withSeats(message["seats"] as Seats | undefined)
    const timeoutMs = parseSessionDurationMs(message["timeout"]) ?? DEFAULT_REPLY_TIMEOUT_MS
    if ("halfClose" in message) return { halfClose: true }
    if ("cancel" in message) return { cancel: true }
    if ("collect" in message)
      return {
        collect: (message["collect"] as readonly AuthoredSeries[]).map(({ count, timeout, ...series }) => ({
          ...series,
          count: count ?? 1,
          timeoutMs: parseSessionDurationMs(timeout) ?? DEFAULT_REPLY_TIMEOUT_MS,
        })),
      }
    if ("hold" in message) {
      const [least, most] = parseAfter(message["hold"] as string | number, MAX_SESSION_MS) ?? [1, 1]
      return { holdMs: Math.max(least, 1), ...(most > least ? { holdMaxMs: most } : {}), ...seats }
    }
    if ("barrier" in message)
      return {
        barrier: message["barrier"],
        timeoutMs: parseSessionDurationMs(message["timeout"]) ?? 60_000,
        ...seats,
      }
    if ("expect" in message)
      return {
        expect: message["expect"],
        timeoutMs,
        ...seats,
        ...(message["severity"] === "warn" ? { severity: "warn", name: message["name"] } : {}),
      }
    return {
      ...("sendBytes" in message ? { sendBytes: planBytes(message["sendBytes"] as AuthoredBytes) } : {}),
      ...(rendersLate(item) ? { value: template(message["send"]) } : {}),
      ...(message["ack"] === true ? { ack: true } : {}),
      ...(message["reply"] === undefined ? {} : { reply: message["reply"] }),
      ...(isMeasured(message) && message["name"] !== undefined ? { name: message["name"] } : {}),
      timeoutMs,
      ...seats,
    }
  })
}

/** The longest route of a session among `seats` (or all): holds, repeats and the timeouts of expect, reply and barrier. */
export function sessionUpperMs(session: AuthoredSession, seats: readonly number[]): number {
  const messages = compileMessages([...helloMessages(session.onConnected ?? []), ...flatMessages(session.messages)])
  return seats.length === 0
    ? messagesBounds(messages).drain
    : Math.max(...seats.map((seat) => messagesBounds(messages, seat).drain))
}

export type WebsocketContext = Readonly<{
  /** The compiled codec, when the session declares one and it compiled. */
  codec?: ProtobufCodec
  /** Room size of the workflow; undefined — no room. */
  roomSize?: number
  /** Seats of the step (`x-capacitylab-room`); undefined — all. */
  stepSeats?: readonly number[]
  /** Binary files of `data`. */
  binaryFiles?: BinaryFiles
  /** The step works on a Socket.IO session opened earlier. */
  socketio?: boolean
  /** Variables that the other steps of a named session capture. */
  sharedVariables?: ReadonlySet<string>
}>
type BinaryFiles = Readonly<Record<string, Readonly<{ content: string }>>>

/** Issues of `seats` against a room of `size` (undefined — the workflow has no room). */
export function seatsIssues(seats: Seats, size: number | undefined, path: Path): StepIssue[] {
  if (size === undefined)
    return [{ path, message: "seats belong to a room: declare x-capacitylab-load.rooms.<workflowId>: {size}" }]
  const expanded = expandSeats(seats)
  if (expanded === undefined) return [{ path, message: 'seats are integers and "a-b" ranges such as "1-9"' }]
  if (expanded.some((seat) => seat < 0 || seat >= size))
    return [{ path, message: `seats of a room of ${size} are 0…${size - 1}` }]
  if (new Set(expanded).size !== expanded.length) return [{ path, message: "seats repeat or ranges overlap" }]
  return []
}

/** Issues of a condition on messages; with `codec` — of pointers against the message it receives. */
export function matchIssues(match: Match, where: Path, codec: ProtobufCodec | undefined): StepIssue[] {
  const issues: StepIssue[] = []
  const issue = (path: Path, message: string) => issues.push({ path, message })
  const check = (condition: Condition, at: Path): void => {
    if ("not" in condition) return check(condition["not"] as Condition, [...at, "not"])
    if ("any" in condition)
      return (condition["any"] as readonly Condition[]).forEach((inner, index) => check(inner, [...at, "any", index]))
    if (codec !== undefined && ["contains", "exactly", "matches"].some((kind) => kind in condition))
      issue(
        at,
        "With a protobuf codec frames are messages, not text: match them by pointer, jsonpath or bytes, not contains, exactly or matches",
      )
    if (typeof condition["session"] === "string" && !SESSION_NAME.test(condition["session"]))
      issue([...at, "session"], "A session variable name is [A-Za-z0-9_], at most 32 characters")
    const pointer = condition["pointer"]
    if (typeof pointer !== "string") return
    if (pointer !== "" && !pointer.startsWith("/")) {
      issue([...at, "pointer"], "pointer is a JSON Pointer: empty or starting with /")
      return
    }
    if (codec === undefined) return
    const found = pointerField(codec, codec.receive, pointer)
    if (typeof found === "string") issue([...at, "pointer"], found)
    else if ("present" in condition && found !== undefined && !presenceOf(found))
      issue(
        [...at, "present"],
        `present applies to a message, a oneof member or a proto3 optional field; ${found.name} always decodes (its zero value)`,
      )
  }
  conditions(match).forEach((condition, index) => check(condition, Array.isArray(match) ? [...where, index] : where))
  return issues
}

/** Every issue of one WebSocket step; `base` — the path of `x-capacitylab-websocket`. */
export function websocketIssues(session: AuthoredSession, base: Path, context: WebsocketContext): StepIssue[] {
  const issues: StepIssue[] = []
  const issue = (path: Path, message: string) => issues.push({ path, message })
  const { codec, roomSize } = context
  const room = roomSize !== undefined
  if (!room && /"\$room\./u.test(JSON.stringify(session)))
    issue(base, "$room values belong to a room: declare x-capacitylab-load.rooms.<workflowId>: {size}")
  const checkMatch = (match: Match, where: Path) => issues.push(...matchIssues(match, where, codec))
  const checkSend = (value: unknown, where: Path) => {
    if (codec !== undefined) for (const found of valueIssues(codec, codec.send, value, where)) issues.push(found)
  }
  const duration = (value: unknown, where: Path, what: string, maxMs = MAX_SESSION_MS, minMs = 1) => {
    if (parseSessionDurationMs(value, maxMs, minMs) === undefined)
      issue(
        where,
        `${what} is ${minMs}ms…${maxMs >= 60_000 ? `${maxMs / 60_000}m` : `${maxMs}ms`}, written with ms, s or m, e.g. 30s`,
      )
  }
  if (Array.isArray(session.subprotocol))
    session.subprotocol.forEach((element, index) => {
      if (!element.startsWith("$") && !TCHAR.test(element))
        issue(
          [...base, "subprotocol", index],
          "A subprotocol element is an HTTP token: letters, digits and !#$%&'*+.^_`|~-",
        )
      if (element.startsWith("$") && !ITERATION_VALUE.test(element))
        issue(
          [...base, "subprotocol", index],
          "A subprotocol element is a literal or a whole $inputs, $steps or $room.id value",
        )
    })
  const soft = new Set<string>()
  if (session.sendQueue !== undefined && sendQueueBytes(session.sendQueue) === undefined)
    issue([...base, "sendQueue"], "sendQueue is 64KiB…16MiB, e.g. 1MiB")
  if (session.heartbeat !== undefined) {
    duration(session.heartbeat.every, [...base, "heartbeat", "every"], "every", MAX_AFTER_MS, 100)
    checkSend(session.heartbeat.send, [...base, "heartbeat", "send"])
  }
  if (session.ping !== undefined) {
    duration(session.ping.every, [...base, "ping", "every"], "every", MAX_AFTER_MS, PING_MIN_MS)
    if (session.ping.timeout !== undefined) {
      duration(session.ping.timeout, [...base, "ping", "timeout"], "timeout", MAX_AFTER_MS)
      if (pingMs(session.ping.timeout) > pingMs(session.ping.every) * MAX_PINGS)
        issue(
          [...base, "ping", "timeout"],
          `At most ${MAX_PINGS} pings wait at once: make timeout shorter or every longer`,
        )
    }
  }
  if (session.close !== undefined) {
    const { code, reason, timeout, expect } = session.close
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999))
      issue([...base, "close", "code"], `A client closes with 1000 or 3000 to 4999, not ${code}`)
    const bytes = Buffer.byteLength(reason ?? "")
    if (bytes > MAX_CLOSE_REASON)
      issue(
        [...base, "close", "reason"],
        `The reason of a close is at most ${MAX_CLOSE_REASON} bytes, this one is ${bytes}`,
      )
    if (timeout !== undefined) duration(timeout, [...base, "close", "timeout"], "timeout", MAX_CLOSE_WAIT_MS, 0)
    expect?.forEach((one, index) => {
      if (one < 1000 || one > 4999) issue([...base, "close", "expect", index], "A close code is 1000 to 4999")
    })
  }
  if (session.compressMin !== undefined) {
    if (session.compression === undefined)
      issue([...base, "compressMin"], "compressMin belongs to compression: deflate")
    if (session.compressMin < 0 || session.compressMin > MAX_COMPRESS_MIN)
      issue([...base, "compressMin"], `compressMin is 0 to ${MAX_COMPRESS_MIN} bytes`)
  }
  if (session.reconnect !== undefined) {
    const { maxAttempts, delay, backoff, maxDelay, jitter, on } = session.reconnect
    const at = [...base, "reconnect"]
    if (session.media !== undefined) issue(at, "A session with media does not reconnect")
    if (maxAttempts !== undefined && (maxAttempts < 1 || maxAttempts > 20))
      issue([...at, "maxAttempts"], "maxAttempts is 1 to 20 attempts in a row")
    if (delay !== undefined) duration(delay, [...at, "delay"], "delay", MAX_RETRY_DELAY_MS)
    if (maxDelay !== undefined) duration(maxDelay, [...at, "maxDelay"], "maxDelay", MAX_RETRY_PAUSE_MS)
    if (backoff !== undefined && (backoff < 1 || backoff > 10)) issue([...at, "backoff"], "backoff is 1 to 10")
    if (jitter !== undefined && (jitter < 0 || jitter > 1)) issue([...at, "jitter"], "jitter is 0 to 1")
    on?.forEach((one, index) => {
      if (one !== "broken" && (one < 1000 || one > 4999))
        issue([...at, "on", index], "A reason to reconnect is broken or a close code 1000 to 4999")
    })
  }
  // Подтверждения и список `[имя, …]` есть только у Socket.IO; у шага на открытой сессии о нём знает её открытие.
  if (session.socketio === undefined && context.socketio !== true) {
    const acked = [...session.messages, ...(session.onConnected ?? []), ...(session.answer ?? [])]
    if (JSON.stringify(acked).includes('"ack":true') && acked.some((one) => (one as { ack?: unknown }).ack === true))
      issue(base, "ack is an acknowledgement of Socket.IO: write the step as x-capacitylab-load.socketio")
  }
  session.error?.forEach((match, index) => checkMatch(match, [...base, "error", index]))
  if (session.strictSubprotocol === true && session.subprotocol === undefined)
    issue([...base, "strictSubprotocol"], "strictSubprotocol compares the answer with subprotocol: name one")
  for (const [name, match] of Object.entries(session.tally ?? {})) {
    if (!SESSION_NAME.test(name)) issue([...base, "tally", name], "A tally name is [A-Za-z0-9_], at most 32 characters")
    checkMatch(match, [...base, "tally", name])
  }
  if (Object.keys(session.tally ?? {}).length > 8) issue([...base, "tally"], "At most 8 tallies")
  const variables = new Set<string>()
  session.capture?.forEach((rule, index) => {
    if (rule.when !== undefined) checkMatch(rule.when, [...base, "capture", index, "when"])
    for (const [name, pointer] of Object.entries(rule.set)) {
      variables.add(name)
      if (!SESSION_NAME.test(name))
        issue(
          [...base, "capture", index, "set", name],
          "A session variable name is [A-Za-z0-9_], at most 32 characters",
        )
      checkMatch({ pointer }, [...base, "capture", index, "set", name])
    }
  })
  if (variables.size > 32) issue([...base, "capture"], "At most 32 session variables")
  if (session.media !== undefined) checkMatch(session.media.livekit.when, [...base, "media", "livekit", "when"])
  // ws-named-moves: a name measures a move, so it needs a reply; at most MAX_MOVES different names a step.
  const moves = new Set<string>()
  const checkName = (name: unknown, measured: boolean, at: Path) => {
    if (name === undefined) return
    if (typeof name !== "string" || !MOVE_NAME.test(name))
      issue([...at, "name"], "A move name is [a-z][a-z0-9_], at most 32 characters, e.g. night_move")
    else if (!measured)
      issue([...at, "name"], "A name measures a move: it needs a reply to measure (add reply, or drop the name)")
    else moves.add(name)
  }
  session.answer?.forEach((answer, index) => {
    const at = [...base, "answer", index]
    checkName(answer.name, answer.reply !== undefined || answer.ack === true, at)
    checkMatch(answer.when, [...at, "when"])
    checkSend(answer.send, [...at, "send"])
    if (answer.after !== undefined && parseAfter(answer.after) === undefined)
      issue([...at, "after"], "after is a time such as 2s or a range such as 1s-5s, up to 10m")
    if (answer.reply !== undefined) checkMatch(answer.reply, [...at, "reply"])
    if (answer.timeout !== undefined) {
      if (answer.reply === undefined && answer.ack !== true)
        issue([...at, "timeout"], "timeout belongs to a measured answer: add reply")
      duration(answer.timeout, [...at, "timeout"], "timeout")
    }
  })
  const flat = flatMessages(session.messages)
  if (flat.length > MAX_MESSAGES)
    issue(
      [...base, "messages"],
      `At most ${MAX_MESSAGES} messages a step, a repeat and its end count as two: got ${flat.length}`,
    )
  const placed = [
    ...helloMessages(session.onConnected ?? []).map((item) => ({ item, at: [...base, "onConnected", ...item.at] })),
    ...flat.map((item) => ({ item, at: [...base, "messages", ...item.at] })),
  ]
  placed.forEach(({ item, at }) => {
    if (item.kind === "end") return
    if (item.kind === "start") {
      issues.push(...repeatIssues(item.repeat, at))
      if (item.repeat.until !== undefined) checkMatch(item.repeat.until, [...at, "until"])
      return
    }
    const { message } = item
    if (rendersLate(item) && /\{\$/u.test(JSON.stringify(message["send"]) ?? ""))
      issue(
        [...at, "send"],
        "Here a value takes a whole string, `$inputs.room`, not a part of a text: it is computed at every sending",
      )
    if (rendersLate(item))
      for (const [, name] of (JSON.stringify(message["send"]) ?? "").matchAll(/"\$session\.([A-Za-z0-9_]+)/gu))
        if (!variables.has(name!) && context.sharedVariables?.has(name!) !== true)
          issue([...at, "send"], `\`$session.${name}\` is not declared in capture`)
    if ("halfClose" in message || "cancel" in message) return
    if ("collect" in message) {
      if (session.reconnect !== undefined)
        issue([...at, "collect"], "A session with collect does not reconnect: the series would start anew")
      return (message["collect"] as readonly AuthoredSeries[]).forEach((series, index) => {
        const place = [...at, "collect", index]
        duration(series.timeout ?? DEFAULT_REPLY_TIMEOUT_MS, [...place, "timeout"], "timeout")
        checkMatch(series.match, [...place, "match"])
        if (series.checks !== undefined) checkMatch(series.checks, [...place, "checks"])
        if (series.stops !== undefined) checkMatch(series.stops, [...place, "stops"])
      })
    }
    if (message["severity"] === "warn") {
      if (message["name"] === undefined)
        issue([...at, "name"], "severity: warn counts by name: give the expect a name such as has_price")
      else if (!MOVE_NAME.test(String(message["name"])))
        issue([...at, "name"], "A name is [a-z][a-z0-9_], at most 32 characters, e.g. has_price")
      else soft.add(String(message["name"]))
    } else checkName(message["name"], isMeasured(message) && !("expect" in message) && !("hold" in message), at)
    if (message["seats"] !== undefined)
      issues.push(...seatsIssues(message["seats"] as Seats, roomSize, [...at, "seats"]))
    if ("hold" in message) {
      if (parseAfter(message["hold"] as string | number, MAX_SESSION_MS) === undefined)
        issue([...at, "hold"], "hold is a time such as 30s or a range such as 5s-20s, up to 60m")
      return
    }
    duration(message["timeout"], [...at, "timeout"], "timeout")
    if ("barrier" in message) {
      if (!room)
        issue(
          [...at, "barrier"],
          "A barrier waits for the seats of a room: declare x-capacitylab-load.rooms.<workflowId>: {size}",
        )
      if (!SESSION_NAME.test(String(message["barrier"])))
        issue([...at, "barrier"], "A barrier name is [A-Za-z0-9_], at most 32 characters")
      return
    }
    if ("expect" in message) return checkMatch(message["expect"] as Match, [...at, "expect"])
    if (message["reply"] !== undefined) checkMatch(message["reply"] as Match, [...at, "reply"])
    if ("sendBytes" in message) {
      const bytes = message["sendBytes"] as AuthoredBytes
      if (codec !== undefined)
        issue(
          [...at, "sendBytes"],
          "With a protobuf codec messages are encoded from send: sendBytes is for a session without one",
        )
      const file = "file" in bytes ? context.binaryFiles?.[bytes.file] : undefined
      if ("file" in bytes && file === undefined)
        issue([...at, "sendBytes", "file"], `No binary file \`${bytes.file}\` in \`data\` of README.md`)
      const size = file === undefined ? bytesOf(bytes).length : Buffer.byteLength(file.content, "base64")
      if (size > MAX_SEND_BYTES) issue([...at, "sendBytes"], `A message is at most 1 MiB, this one is ${size} bytes`)
      return
    }
    checkSend(message["send"], [...at, "send"])
  })
  if (soft.size > MAX_MOVES) issue(base, `At most ${MAX_MOVES} names of severity: warn a step, got ${soft.size}`)
  if (moves.size > MAX_MOVES) issue(base, `At most ${MAX_MOVES} move names a step, got ${moves.size}`)
  const seats = context.stepSeats ?? (roomSize === undefined ? [] : Array.from({ length: roomSize }, (_, seat) => seat))
  const upper = sessionUpperMs(session, seats)
  if (upper > MAX_SESSION_MS)
    issue(
      [...base, "messages"],
      `A session lasts at most 60 minutes: its holds, repeats and the timeouts of expect, reply and barrier add up to ${Math.round(upper / 60_000)} minutes on its longest route`,
    )
  return issues
}

/** The rules of a `repeat`: one way to end it, and a bound for the ways without their own. */
function repeatIssues(repeat: AuthoredRepeat, at: Path): StepIssue[] {
  const { count, until, max } = repeat
  const issues: StepIssue[] = []
  if ([count, repeat.for, until].filter((way) => way !== undefined).length !== 1)
    issues.push({ path: at, message: "A repeat ends one way: count, for or until" })
  if (max === undefined && (until !== undefined || (repeat.for !== undefined && repeat.every === undefined)))
    issues.push({
      path: at,
      message: "Add max: how many rounds at most (until always needs it, for needs it without every)",
    })
  for (const [field, value] of [
    ["count", count],
    ["max", max],
  ] as const)
    if (value !== undefined && (value < 1 || value > MAX_ROUNDS))
      issues.push({ path: [...at, field], message: `${field} is 1 to ${MAX_ROUNDS}` })
  if (repeat.for !== undefined && parseSessionDurationMs(repeat.for) === undefined)
    issues.push({ path: [...at, "for"], message: "for is 1ms…60m, written with ms, s or m, e.g. 10m" })
  if (repeat.every !== undefined && parseAfter(repeat.every, MAX_SESSION_MS) === undefined)
    issues.push({ path: [...at, "every"], message: "every is a time such as 2s or a range such as 2s-5s, up to 60m" })
  return issues
}

/** The compiled protobuf codec a session declares; a failure says where in `codec.protobuf` and why. */
export function sessionCodec(
  session: AuthoredSession,
  schemas: ProtoSchemas,
): Result.Result<ProtobufCodec | undefined, StepIssue> {
  const declared = session.codec?.protobuf
  if (declared === undefined) return Result.succeed(undefined)
  if (!schemas.files.has(declared.schema)) return Result.fail({ path: ["schema"], message: noSchema(declared.schema) })
  return Result.mapBoth(schemas.types(declared.schema, [declared.send, declared.receive]), {
    onFailure: (message) => ({ path: [], message }),
    onSuccess: (types) => ({ send: declared.send, receive: declared.receive, ...types }),
  })
}

/** Outputs of a WebSocket step: captured values, the status and the headers of the handshake. */
function outputIssues(
  outputs: Readonly<Record<string, unknown>>,
  captured: ReadonlySet<string>,
  stepAt: Path,
): StepIssue[] {
  return Object.entries(outputs).flatMap(([name, output]): StepIssue[] => {
    const path = [...stepAt, "outputs", name]
    const selector = outputContext(output as Parameters<typeof outputContext>[0])
    if (selector === "$statusCode" || selector.startsWith("$response.header.")) return []
    if (!selector.startsWith("$session."))
      return [
        {
          path,
          message:
            "A WebSocket has no body: keep a value with x-capacitylab-websocket.capture and read $session.<name>; $response.header.<name> and $statusCode are those of the handshake",
        },
      ]
    const parsed = parseSessionOutputSelector(selector)
    if (Result.isFailure(parsed)) return [{ path, message: parsed.failure }]
    if (captured.has(parsed.success.name)) return []
    return [{ path, message: `\`$session.${parsed.success.name}\` is not declared in x-capacitylab-websocket.capture` }]
  })
}

/**
 * WebSocket steps (`x-capacitylab-websocket`) in the document: one session on its own path of the target, a GET
 * upgraded with 101, its messages as its body; outputs read what `capture` kept.
 */
export function websocketDocumentIssues(
  document: DocumentSteps,
  schemas: ProtoSchemas,
  binaryFiles: BinaryFiles = {},
): StepIssue[] {
  return documentSteps(document.workflows).flatMap((place) => {
    const { workflowId, step, at } = place
    const session = step["x-capacitylab-websocket"]
    if (session === undefined) return []
    const base: Path = [...at, "x-capacitylab-websocket"]
    const found: StepIssue[] = []
    const refuse = (message: string, path: Path = base) => found.push({ path, message })
    if (document.roles.has(workflowId))
      refuse("setup, teardown and background workflows cannot open a WebSocket: put the step in a load workflow")
    if (step["x-capacitylab-stream"] !== undefined)
      refuse("A step is either a WebSocket session or a streaming response, not both")
    if (!/\/get$/u.test(step.operationPath ?? ""))
      refuse("A WebSocket opens with a GET: end operationPath with /get", [...at, "operationPath"])
    const named = document.sessions.get(step)
    if (session.messages.length === 0 && named === undefined)
      refuse("A WebSocket step needs messages", [...base, "messages"])
    const sends = socketPayload(session)
    if (JSON.stringify(step.requestBody?.payload ?? []) !== JSON.stringify(sends))
      refuse("A WebSocket step sends its messages: drop its requestBody and put the values in messages[].send", [
        ...at,
        "requestBody",
      ])
    // Переменные именованной сессии общие: их захватывают и её открытие, и соседние шаги.
    const sources =
      named === undefined
        ? [session]
        : documentSteps(document.workflows).flatMap(({ step: other }) =>
            document.sessions.get(other)?.name === named.name ? [other["x-capacitylab-websocket"]] : [],
          )
    const captured = new Set(sources.flatMap((one) => one?.capture ?? []).flatMap(({ set }) => Object.keys(set)))
    found.push(...outputIssues(step.outputs, captured, at))
    if (
      step.successCriteria.some((criterion) =>
        /\$response\.body/.test(`${criterion.condition} ${criterion.context ?? ""}`),
      )
    )
      refuse("A WebSocket step is judged by its handshake status and replies, not by a body")
    if (!step.successCriteria.some((criterion) => /^\s*\$statusCode\s*==\s*101\s*$/u.test(criterion.condition)))
      refuse('A WebSocket step expects the upgrade: its successCriteria needs "$statusCode == 101"', [
        ...at,
        "successCriteria",
      ])
    found.push(...noTables(document.load, place, "A WebSocket step", "messages[].reply"))
    // Кадры сессии читает и пишет кодек её открытия.
    const opening = named?.op === "use" ? openingOf(document, named.name)?.step["x-capacitylab-websocket"] : undefined
    const codec = sessionCodec(opening ?? session, schemas)
    if (Result.isFailure(codec)) refuse(codec.failure.message, [...base, "codec", "protobuf", ...codec.failure.path])
    const compiled = Result.getOrUndefined(codec)
    const room = roomSizeOf(document.load, workflowId)
    const seats = step["x-capacitylab-room"]?.seats
    const stepSeats = seats === undefined ? undefined : expandSeats(seats)
    found.push(
      ...websocketIssues(session, base, {
        ...(compiled === undefined ? {} : { codec: compiled }),
        binaryFiles,
        sharedVariables: captured,
        ...(opening?.socketio === undefined ? {} : { socketio: true }),
        ...(room === undefined ? {} : { roomSize: room }),
        ...(stepSeats === undefined ? {} : { stepSeats }),
      }),
    )
    return found
  })
}
