// Шаг Socket.IO (`x-capacitylab-load.socketio`): слой раскладывает его в обычный шаг WebSocket. Событие для условий —
// список `[имя, аргументы…]`, подтверждение — `[null, аргументы…]`.
import { Predicate, Result, Schema } from "effect"
import { MAX_EMIT_ARGUMENTS } from "../../shared/program/program.js"
import { insideOf, websocketMatchSchema } from "../../shared/program/session-conditions.js"
import { ARAZZO_LOAD_KEY, jsonPointer, type RefusalIssue } from "../contracts/index.js"
import { authoredReconnect, durationSchema } from "../contracts/arazzo.js"
import type { Path } from "./arazzo-document.js"
import { flatMessages } from "./session-messages.js"
import type { Match } from "./websocket-step.js"

const emit = Schema.TupleWithRest(Schema.Tuple([Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))]), [
  Schema.Json,
]).check(
  Schema.makeFilter(
    (value) =>
      value.length <= MAX_EMIT_ARGUMENTS + 1 || `An event has at most ${MAX_EMIT_ARGUMENTS} arguments after its name`,
  ),
)
const ack = Schema.Struct({
  args: Schema.optionalKey(websocketMatchSchema),
  timeout: Schema.optionalKey(durationSchema),
})
const event = Schema.Struct({
  event: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  args: Schema.optionalKey(websocketMatchSchema),
})
const name = Schema.optionalKey(Schema.String)
const emitMessage = Schema.Struct({ emit, ack: Schema.optionalKey(ack), name })
const expectMessage = Schema.Struct({ expect: event, timeout: Schema.optionalKey(durationSchema) })
const holdMessage = Schema.Struct({ hold: durationSchema })
const messages = [emitMessage, expectMessage, holdMessage] as const

export const authoredSocketioSchema = Schema.Struct({
  transport: Schema.optionalKey(Schema.Literals(["websocket", "polling"])),
  namespace: Schema.optionalKey(
    Schema.String.check(
      Schema.isMaxLength(256),
      Schema.isPattern(/^\/[^,?\s]*$/u, {
        message: "A namespace starts with / and has no comma, question mark or space",
      }),
    ),
  ),
  auth: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  onConnected: Schema.optionalKey(
    Schema.Array(Schema.Union([emitMessage, expectMessage])).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  ),
  messages: Schema.optionalKey(
    Schema.Array(
      Schema.Union([
        ...messages,
        Schema.Struct({
          repeat: Schema.Struct({
            count: Schema.optionalKey(Schema.Int),
            for: Schema.optionalKey(durationSchema),
            until: Schema.optionalKey(event),
            max: Schema.optionalKey(Schema.Int),
            every: Schema.optionalKey(durationSchema),
            messages: Schema.Array(Schema.Union(messages)).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
          }),
        }),
      ]),
    ).check(Schema.isMaxLength(64)),
  ),
  capture: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        event: event.fields.event,
        args: event.fields.args,
        on: Schema.optionalKey(Schema.Literals(["last", "first"])),
        set: Schema.Record(Schema.String, Schema.String),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  ),
  tally: Schema.optionalKey(Schema.Record(Schema.String, event)),
  answer: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        when: event,
        emit,
        after: Schema.optionalKey(durationSchema),
        ack: Schema.optionalKey(ack),
        name,
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  ),
  reconnect: Schema.optionalKey(authoredReconnect),
})
type Authored = typeof authoredSocketioSchema.Type
type Emit = typeof emitMessage.Type
type Message = NonNullable<Authored["messages"]>[number]

const decode = Schema.decodeUnknownResult(authoredSocketioSchema, { onExcessProperty: "error" })
/** Что автор может добавить к соединению сам: остальное пишет слой. */
const OWN_SOCKET = new Set(["ping", "close", "sendQueue", "compression", "compressMin"])
const ARGUMENT = /^\/(\d{1,2})(\/.*)?$/u

/** `/0/text` аргументов → `/1/text` события; `undefined` — не место в аргументах. */
const shifted = (pointer: string): string | undefined => {
  const [, index, rest] = ARGUMENT.exec(pointer) ?? []
  return index === undefined ? undefined : `/${Number(index) + 1}${rest ?? ""}`
}

/** Разложенный шаг и места, где автор написал не то. */
function sessionOf(authored: Authored, uses: boolean) {
  const issues: Readonly<{ path: Path; message: string }>[] = []
  const shift = (condition: Readonly<Record<string, unknown>>, at: Path): Record<string, unknown> => {
    if ("session" in condition) return { ...condition }
    if ("not" in condition) return { not: shift(condition["not"] as Record<string, unknown>, [...at, "not"]) }
    if ("any" in condition)
      return { any: insideOf(condition as never).map((one, index) => shift(one, [...at, "any", index])) }
    const pointer = condition["pointer"]
    const moved = typeof pointer === "string" ? shifted(pointer) : undefined
    if (moved === undefined)
      issues.push({
        path: typeof pointer === "string" ? [...at, "pointer"] : at,
        message: "Arguments of an event are a list: conditions on them go by pointer, /0 is the first argument",
      })
    return { ...condition, pointer: moved ?? "/1" }
  }
  const argumentsOf = (match: Match, at: Path) =>
    Array.isArray(match)
      ? match.map((one, index) => shift(one, [...at, index]))
      : [shift(match as Readonly<Record<string, unknown>>, at)]
  const eventOf = ({ event: called, args }: typeof event.Type, at: Path) => [
    { pointer: "/0", equals: called },
    ...(args === undefined ? [] : argumentsOf(args as Match, [...at, "args"])),
  ]
  const ackOf = (one: Pick<Emit, "ack" | "name">, at: Path) => {
    if (one.ack === undefined) {
      if (one.name !== undefined)
        issues.push({ path: [...at, "name"], message: "A name measures the time to an acknowledgement: add ack" })
      return {}
    }
    return {
      ack: true,
      ...(one.ack.args === undefined ? {} : { reply: argumentsOf(one.ack.args as Match, [...at, "ack", "args"]) }),
      ...(one.ack.timeout === undefined ? {} : { timeout: one.ack.timeout }),
      ...(one.name === undefined ? {} : { name: one.name }),
    }
  }
  const messageOf = (message: Message, at: Path): Record<string, unknown> => {
    if ("repeat" in message) {
      const { until, messages: inner, ...rest } = message.repeat
      return {
        repeat: {
          ...rest,
          ...(until === undefined ? {} : { until: eventOf(until, [...at, "repeat", "until"]) }),
          messages: inner.map((one, index) => messageOf(one, [...at, "repeat", "messages", index])),
        },
      }
    }
    if ("emit" in message) return { send: message.emit, ...ackOf(message, at) }
    if ("expect" in message) return { ...message, expect: eventOf(message.expect, [...at, "expect"]) }
    return message
  }
  const { transport, namespace, auth, onConnected, capture, tally, answer, reconnect } = authored
  if (uses)
    for (const key of ["transport", "namespace", "auth"] as const)
      if (authored[key] !== undefined)
        issues.push({ path: [key], message: `${key} belongs to the step that opens the session` })
  const session = {
    ...(uses
      ? {}
      : {
          socketio: {
            ...(transport === undefined ? {} : { transport }),
            ...(namespace === undefined ? {} : { namespace }),
            ...(auth === undefined ? {} : { auth }),
          },
        }),
    ...(reconnect === undefined ? {} : { reconnect }),
    ...(onConnected === undefined
      ? {}
      : { onConnected: onConnected.map((one, index) => messageOf(one, ["onConnected", index])) }),
    ...(capture === undefined
      ? {}
      : {
          capture: capture.map(({ on, set, ...when }, index) => ({
            when: eventOf(when, ["capture", index]),
            ...(on === undefined ? {} : { on }),
            set: Object.fromEntries(
              Object.entries(set).map(([key, pointer]) => {
                const moved = shifted(pointer)
                if (moved === undefined)
                  issues.push({
                    path: ["capture", index, "set", key],
                    message: "A pointer to an argument of the event starts with its number: /0 is the first one",
                  })
                return [key, moved ?? "/1"]
              }),
            ),
          })),
        }),
    ...(tally === undefined
      ? {}
      : { tally: Object.fromEntries(Object.entries(tally).map(([key, one]) => [key, eventOf(one, ["tally", key])])) }),
    ...(answer === undefined
      ? {}
      : {
          answer: answer.map((one, index) => ({
            when: eventOf(one.when, ["answer", index, "when"]),
            send: one.emit,
            ...(one.after === undefined ? {} : { after: one.after }),
            ...ackOf(one, ["answer", index]),
          })),
        }),
    messages: (authored.messages ?? []).map((one, index) => messageOf(one, ["messages", index])),
  }
  return { issues, session }
}

/** Документ, где шаги Socket.IO уже разложены; `origin` ведёт отказ обратно к месту в документе автора. */
export function writeSocketioSteps(document: unknown) {
  const issues: RefusalIssue[] = []
  /** Шаг → место элемента тела: сообщение `i`, а после последнего — `auth`. */
  const written = new Map<string, readonly Path[]>()
  const step = (value: Record<string, unknown>, at: Path): Record<string, unknown> => {
    const block = value[ARAZZO_LOAD_KEY]
    if (!Predicate.isObject(block)) return value
    const { socketio, ...load } = block as Record<string, unknown>
    // Форму блока назовёт схема настроек.
    const decoded = socketio === undefined ? undefined : decode(socketio)
    if (decoded === undefined || Result.isFailure(decoded)) return value
    const place = [...at, ARAZZO_LOAD_KEY, "socketio"]
    const refuse = (path: Path, message: string) => issues.push({ pointer: jsonPointer(path), message })
    const socket = value["x-capacitylab-websocket"]
    for (const key of Predicate.isObject(socket) ? Object.keys(socket).filter((one) => !OWN_SOCKET.has(one)) : [])
      refuse(
        [...at, "x-capacitylab-websocket", key],
        `socketio writes ${key} itself; beside it a step sets only ${[...OWN_SOCKET].join(", ")}`,
      )
    const parameters = Array.isArray(value["parameters"]) ? (value["parameters"] as readonly unknown[]) : []
    parameters.forEach((one, index) => {
      if (Predicate.isObject(one) && (one["name"] === "EIO" || one["name"] === "transport"))
        refuse([...at, "parameters", index], `socketio writes ${String(one["name"])} itself: drop this parameter`)
    })
    const session = Predicate.isObject(load["session"]) ? (load["session"] as Record<string, unknown>) : {}
    const uses = typeof session["use"] === "string"
    const compiled = sessionOf(decoded.success, uses)
    for (const { path, message } of compiled.issues) refuse([...place, ...path], message)
    written.set(jsonPointer(at), [
      ...flatMessages(compiled.session.messages).map(({ at: inside }) => ["messages", ...inside]),
      ["auth"],
    ])
    const { [ARAZZO_LOAD_KEY]: _load, parameters: _parameters, ...rest } = value
    return {
      successCriteria: [{ condition: "$statusCode == 101" }],
      ...rest,
      parameters: [
        ...parameters,
        { name: "EIO", in: "query", value: "4" },
        { name: "transport", in: "query", value: "websocket" },
      ],
      ...(Object.keys(load).length === 0 ? {} : { [ARAZZO_LOAD_KEY]: load }),
      "x-capacitylab-websocket": { ...(Predicate.isObject(socket) ? socket : {}), ...compiled.session },
    }
  }
  const walk = (value: unknown, at: Path): unknown => {
    if (Array.isArray(value)) return value.map((item, index) => walk(item, [...at, index]))
    if (!Predicate.isObject(value)) return value
    const inner = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, [...at, key])]))
    return typeof inner["stepId"] === "string" ? step(inner, at) : inner
  }
  const body = /^(.*)\/requestBody(?:\/payload(?:\/(\d+)(.*))?)?$/u
  const socket =
    /^(.*)\/x-capacitylab-websocket\/((?:socketio|messages|onConnected|capture|tally|answer|reconnect).*)$/u
  return {
    document: walk(document, []),
    issues,
    origin: (pointer: string): string => {
      const [, at, number, inner] = body.exec(pointer) ?? []
      const places = at === undefined ? undefined : written.get(at)
      if (places !== undefined) {
        const place = number === undefined ? [] : (places[Number(number)] ?? [])
        const value = place[0] === "messages" ? "/emit" : ""
        return `${at}/${ARAZZO_LOAD_KEY}/socketio${jsonPointer(place)}${number === undefined ? "" : `${value}${inner ?? ""}`}`
      }
      const [, step, rest] = socket.exec(pointer) ?? []
      if (step === undefined || !written.has(step)) return pointer
      const own = rest!
        .replace(/^socketio\/?/u, "")
        .replace(/^((?:messages|onConnected|answer)\/.*?)\/send(?=\/|$)/u, "$1/emit")
        .replace(/^((?:messages|onConnected|answer)\/.*?)\/reply(?:\/.*)?$/u, "$1/ack/args")
        .replace(/^((?:messages|onConnected|answer)\/.*?)\/timeout$/u, "$1")
        .replace(/(\/(?:expect|until|when)|^tally\/[^/]+)\/.*$/u, "$1")
      return `${step}/${ARAZZO_LOAD_KEY}/socketio${own === "" ? "" : `/${own}`}`
    },
  }
}
