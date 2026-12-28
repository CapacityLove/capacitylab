// Подписки GraphQL (`x-capacitylab-load.graphql.subscriptions`): слой раскладывает их в обычный шаг WebSocket.
import { isDeepStrictEqual } from "node:util"
import { Schema } from "effect"
import type { OperationDefinitionNode } from "graphql/language/ast.js"
import { MAX_COLLECT, MAX_COLLECT_COUNT } from "../../shared/program/program.js"
import { GRAPHQL_ERRORS } from "../../shared/program/operation.js"
import { websocketMatchSchema } from "../../shared/program/session-conditions.js"
import { durationSchema } from "../contracts/arazzo.js"
import type { Match } from "./websocket-step.js"

const PROTOCOLS = ["graphql-transport-ws", "graphql-ws"] as const
type Protocol = (typeof PROTOCOLS)[number]
const ACK_TIMEOUT = "10s"
const EVENTS_TIMEOUT = "30s"
/** Имя хода — 32 знака: столько остаётся имени подписки. */
const MOVE_CHARACTERS = 24

export const authoredSubscriptionsSchema = Schema.Struct({
  protocol: Schema.optionalKey(Schema.Literals(PROTOCOLS)),
  connectionParams: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  errors: Schema.optionalKey(Schema.Literals(GRAPHQL_ERRORS)),
  subscriptions: Schema.Array(
    Schema.Struct({
      document: Schema.String.check(Schema.isMinLength(1)),
      operation: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[_A-Za-z][_0-9A-Za-z]*$/u))),
      variables: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
      events: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_COLLECT_COUNT }))),
      timeout: Schema.optionalKey(durationSchema),
      checks: Schema.optionalKey(websocketMatchSchema),
      capture: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_COLLECT)),
})
export type AuthoredSubscriptions = typeof authoredSubscriptionsSchema.Type
export type AuthoredSubscription = AuthoredSubscriptions["subscriptions"][number]
/** Подписка с проверенным документом; `label` — имя операции в отчёте. */
export type ReadSubscription = AuthoredSubscription &
  Readonly<{ text: string; node: OperationDefinitionNode; label: string }>

/** Соединение: его подписки по имени — номер и чем подписались. Именованную сессию продолжают следующие шаги. */
export type Connection = {
  protocol: Protocol
  readonly ids: Map<string, Readonly<{ id: string; text: string; variables: AuthoredSubscription["variables"] }>>
}
export const newConnection = (authored: AuthoredSubscriptions): Connection => ({
  protocol: authored.protocol ?? "graphql-transport-ws",
  ids: new Map(),
})

const WORDS = {
  "graphql-transport-ws": { start: "subscribe", event: "next", stop: "complete", errors: ["error"] },
  "graphql-ws": { start: "start", event: "data", stop: "stop", errors: ["error", "connection_error"] },
} as const

const conditionsOf = (match: Match) => (Array.isArray(match) ? match : [match]) as readonly Record<string, unknown>[]
const under = (prefix: string, condition: Readonly<Record<string, unknown>>): Record<string, unknown> => ({
  ...condition,
  ...(typeof condition["pointer"] === "string" ? { pointer: `${prefix}${condition["pointer"]}` } : {}),
  ...("not" in condition ? { not: under(prefix, condition["not"] as Record<string, unknown>) } : {}),
  ...("any" in condition
    ? { any: (condition["any"] as readonly Record<string, unknown>[]).map((one) => under(prefix, one)) }
    : {}),
})

/** Ошибка сервера: своё сообщение и непустой `payload.errors` события — по режиму. */
function errorsOf(protocol: Protocol, mode: (typeof GRAPHQL_ERRORS)[number]): readonly Match[] {
  const given = { pointer: "/payload/errors", length: { min: 1 } }
  const noData = {
    any: [{ pointer: "/payload/data", equals: null }, { not: { pointer: "/payload/data", present: true } }],
  }
  return [
    ...WORDS[protocol].errors.map((type) => ({ pointer: "/type", equals: type })),
    ...(mode === "any_error" ? [given] : mode === "no_data" ? [[given, noData]] : []),
  ]
}

/** Сколько событий ждёт шаг: на соединении, которое живёт дальше, новая подписка только подписывает. */
const eventsOf = (one: ReadSubscription, fresh: boolean, stays: boolean): number =>
  one.events ?? (stays && fresh ? 0 : 1)

/** Чем подписка шага не годится на этом соединении: номер подписки, её поле и причина. */
export const subscriptionRefusals = (
  subscriptions: readonly ReadSubscription[],
  { ids }: Connection,
  stays: boolean,
): readonly Readonly<{ index: number; field: string; message: string }>[] =>
  subscriptions.flatMap((one, index) => {
    const known = ids.get(one.label)
    const other =
      known === undefined || (known.text === one.text && isDeepStrictEqual(known.variables ?? {}, one.variables ?? {}))
        ? []
        : [
            {
              index,
              field: known.text === one.text ? "variables" : "document",
              message: `\`${one.label}\` is already subscribed on this session with ${known.text === one.text ? "other variables" : "another text"}: repeat them to wait for its events, or give the operation another name to subscribe again`,
            },
          ]
    const unchecked =
      one.checks === undefined || eventsOf(one, known === undefined, stays) > 0
        ? []
        : [
            {
              index,
              field: "checks",
              message:
                "The step waits for no events, so these checks would never run: set `events` here, or move them to the step that waits",
            },
          ]
    return [...other, ...unchecked]
  })

/** `OrderChanged` → `order_changed`; повтор и имя без букв получают номер. */
function moveNames(subscriptions: readonly ReadSubscription[]): readonly string[] {
  const taken = new Set<string>()
  return subscriptions.map(({ node }, index) => {
    const snake = (node.name?.value ?? "")
      .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
      .toLowerCase()
      .replace(/^[^a-z]+/u, "")
      .slice(0, MOVE_CHARACTERS)
    const name = snake === "" || taken.has(snake) ? `${snake || "s"}${index + 1}` : snake
    taken.add(name)
    return name
  })
}

/**
 * Поля `x-capacitylab-websocket` шага. `opens` — шаг открывает соединение, `stays` — оно живёт дальше шага. `sends[i]` —
 * подписка, чьё тело несёт сообщение i.
 */
export function subscriptionSession(
  authored: AuthoredSubscriptions,
  subscriptions: readonly ReadSubscription[],
  connection: Connection,
  { opens, stays }: Readonly<{ opens: boolean; stays: boolean }>,
) {
  const { protocol, ids } = connection
  const words = WORDS[protocol]
  const names = moveNames(subscriptions)
  const placed = subscriptions.map((one, index) => {
    const known = ids.get(one.label)
    const id = known?.id ?? String(ids.size + 1)
    ids.set(one.label, { id, text: one.text, variables: one.variables })
    return { ...one, id, index, fresh: known === undefined, name: names[index]! }
  })
  const ofId = (type: string, id: string) => [
    { pointer: "/type", equals: type },
    { pointer: "/id", equals: id },
  ]
  const hello = opens
    ? [
        {
          send: {
            type: "connection_init",
            ...(authored.connectionParams === undefined ? {} : { payload: authored.connectionParams }),
          },
          reply: { pointer: "/type", equals: "connection_ack" },
          timeout: ACK_TIMEOUT,
          name: "ack",
        },
      ]
    : []
  const fresh = placed.filter((one) => one.fresh)
  // Соединение переживает шаг, и повтор шага или цикл подписались бы под занятым номером: сервер рвёт за это сессию.
  // `complete` незнакомого номера протокол велит пропускать, поэтому первый проход он не портит.
  const freed = opens ? [] : [undefined]
  const awaited = placed.filter((one) => eventsOf(one, one.fresh, stays) > 0)
  const capture = placed.flatMap(({ id, capture: values }) =>
    values === undefined
      ? []
      : [
          {
            when: ofId(words.event, id),
            set: Object.fromEntries(Object.entries(values).map(([name, at]) => [name, `/payload${at}`])),
          },
        ],
  )
  return {
    sends: [...hello.map(() => undefined), ...fresh.flatMap(({ index }) => [...freed, index])],
    session: {
      ...(opens
        ? {
            subprotocol: protocol,
            strictSubprotocol: true,
            error: errorsOf(protocol, authored.errors ?? "any_error"),
            ...(protocol === "graphql-transport-ws"
              ? { answer: [{ when: { pointer: "/type", equals: "ping" }, send: { type: "pong" } }] }
              : {}),
          }
        : {}),
      ...(capture.length === 0 ? {} : { capture }),
      messages: [
        ...hello,
        ...fresh.flatMap(({ id, text, variables, node }) => [
          ...freed.map(() => ({ send: { type: words.stop, id } })),
          {
            send: {
              type: words.start,
              id,
              payload: {
                query: text,
                ...(variables === undefined ? {} : { variables }),
                ...(node.name === undefined ? {} : { operationName: node.name.value }),
              },
            },
          },
        ]),
        ...(awaited.length === 0
          ? []
          : [
              {
                collect: awaited.map(({ id, events, timeout, checks, name, fresh: asked }) => ({
                  match: ofId(words.event, id),
                  count: events ?? 1,
                  timeout: timeout ?? EVENTS_TIMEOUT,
                  ...(asked ? { first: `${name}_first` } : {}),
                  next: `${name}_next`,
                  ...(checks === undefined
                    ? {}
                    : { checks: conditionsOf(checks as Match).map((one) => under("/payload", one)) }),
                  // Старый сервер отвечает `complete` и на наш `stop`: от конца новой подписки его не отличить.
                  ...(asked && !opens && protocol === "graphql-ws" ? {} : { stops: ofId("complete", id) }),
                })),
              },
            ]),
        ...(stays ? [] : placed.map(({ id }) => ({ send: { type: words.stop, id } }))),
      ],
    },
  }
}
