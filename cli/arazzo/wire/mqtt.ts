// Шаг `mqtt`: одно действие на соединении, которое живёт до конца итерации (или пользователя).
import { Schema } from "effect"
import type { Json, JsonObject, Path } from "../arazzo-document.js"
import { settingDuration } from "../../../shared/program/http-settings.js"
import {
  bytesSchema,
  captureSchema,
  connectSchema,
  intBetween,
  list,
  matchSchema,
  ms,
  secretSchema,
  tallySchema,
  text,
  waitSchema,
  wireProtocol,
} from "./protocol.js"

const MAX_PAYLOAD = 1_048_576
const qos = Schema.optionalKey(Schema.Literals([0, 1, 2]))
const flag = Schema.optionalKey(Schema.Boolean)
const short = Schema.String.check(Schema.isMaxLength(4096))
const topic = text(4096)
const payload = Schema.Union([bytesSchema, Schema.Json])
const userProperties = Schema.optionalKey(
  Schema.Record(text(256), short).check(Schema.isMaxProperties(32, { message: "At most 32 user properties" })),
)
const u32 = intBetween(0, 4_294_967_295)
/** Свойства сообщения MQTT 5. */
const messageProperties = {
  contentType: Schema.optionalKey(short),
  messageExpiry: Schema.optionalKey(u32),
  responseTopic: Schema.optionalKey(topic),
  correlationData: Schema.optionalKey(bytesSchema),
  userProperties,
}
const message = { topic, payload, qos, retain: flag, ...messageProperties }
const HOUR_MS = 3_600_000
const keepAlive = Schema.Union([Schema.Literals([0, "0"]), settingDuration("5s", "18h")])
const connect = Schema.Struct({
  version: Schema.optionalKey(Schema.Literals(["3.1.1", "5"])),
  clientId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(65_535))),
  username: Schema.optionalKey(short),
  password: Schema.optionalKey(
    Schema.String.check(
      Schema.isPattern(/^\$/u, {
        message:
          "A literal password does not belong in LOAD/: write a value such as $inputs.token, or {secret: NAME} at the endpoint",
      }),
    ),
  ),
  cleanSession: flag,
  keepAlive: Schema.optionalKey(keepAlive),
  will: Schema.optionalKey(Schema.Struct(message)),
  timeout: Schema.optionalKey(connectSchema),
  keep: Schema.optionalKey(Schema.Literals(["iteration", "user"])),
  sessionExpiry: Schema.optionalKey(u32),
  receiveMaximum: Schema.optionalKey(intBetween(1, 65_535)),
  userProperties,
})
const filter = Schema.Struct({ filter: topic, qos, noLocal: flag, retainAsPublished: flag })
const expectName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/u, { message: "A name starts with a letter, at most 32 characters" }),
)
const ACTIONS = ["connect", "publish", "subscribe", "unsubscribe", "expect", "await", "disconnect", "abort"] as const
const OF_SUBSCRIBE = ["tally", "capture", "answer", "subscriptionIdentifier"] as const
const TIMED = ["subscribe", "unsubscribe"] as const
const step = Schema.Struct({
  connect: Schema.optionalKey(connect),
  publish: Schema.optionalKey(Schema.Struct({ ...message, timeout: Schema.optionalKey(waitSchema) })),
  subscribe: Schema.optionalKey(list(filter, 32)),
  unsubscribe: Schema.optionalKey(list(topic, 32)),
  expect: Schema.optionalKey(
    Schema.Struct({
      topic,
      when: Schema.optionalKey(matchSchema),
      count: Schema.optionalKey(intBetween(1, 10_000)),
      timeout: Schema.optionalKey(waitSchema),
      mode: Schema.optionalKey(Schema.Literals(["here", "later"])),
      name: Schema.optionalKey(expectName),
    }),
  ),
  await: Schema.optionalKey(expectName),
  disconnect: Schema.optionalKey(Schema.Literal(true)),
  abort: Schema.optionalKey(Schema.Literal(true)),
  timeout: Schema.optionalKey(waitSchema),
  tally: Schema.optionalKey(tallySchema),
  capture: Schema.optionalKey(captureSchema),
  answer: Schema.optionalKey(
    list(Schema.Struct({ when: matchSchema, publish: Schema.Struct({ topic, payload }) }), 32),
  ),
  subscriptionIdentifier: Schema.optionalKey(intBetween(1, 268_435_455)),
})
type Step = typeof step.Type

const objectOf = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null ? (value as Readonly<Record<string, unknown>>) : {}
const present = (fields: Readonly<Record<string, unknown>>): JsonObject =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as JsonObject
const propertiesOf = (value: Readonly<Record<string, unknown>>, names: readonly string[]) => {
  const found = present(Object.fromEntries(names.map((name) => [name, value[name]])))
  return Object.keys(found).length === 0 ? {} : { properties: found }
}
const MESSAGE = Object.keys(messageProperties)
const CONNECT_5 = ["sessionExpiry", "receiveMaximum", "userProperties"]

/** Почему фильтр не годится; `undefined` — годится. */
export function filterIssue(value: string): string | undefined {
  const levels = value.split("/")
  const shared = levels[0] === "$share"
  if (shared && (levels.length < 3 || levels[1] === "" || /[+#]/u.test(levels[1]!)))
    return "A shared subscription is $share/<group>/<filter>"
  if (levels.some((level, index) => level.includes("#") && (level !== "#" || index !== levels.length - 1)))
    return "# stands alone and only as the last level"
  // Подстановка внутри уровня — не знак `+`.
  if (levels.some((level) => level.replaceAll(/\{\$[^}]*\}/gu, "").includes("+") && level !== "+"))
    return "+ takes a whole level"
  return undefined
}

export const mqtt = wireProtocol({
  protocol: "mqtt",
  schemes: { mqtt: "tcp", mqtts: "tls", ws: "ws", wss: "wss" },
  port: { mqtt: 1883, mqtts: 8883, ws: 80, wss: 443 },
  endpoint: Schema.Struct({
    username: Schema.optionalKey(text(256)),
    password: Schema.optionalKey(secretSchema),
    connectTimeout: Schema.optionalKey(connectSchema),
    headers: Schema.optionalKey(
      Schema.Record(text(128), Schema.Union([Schema.String, secretSchema])).check(Schema.isMaxProperties(32)),
    ),
  }),
  step,
  plan: (endpoint, scheme) => ({
    connectMs: ms(endpoint.connectTimeout, 10_000),
    ...(endpoint.username === undefined ? {} : { username: endpoint.username }),
    ...(endpoint.password === undefined ? {} : { password: endpoint.password }),
    ...(scheme.startsWith("ws") ? { ws: true, headers: (endpoint.headers ?? {}) as Json } : {}),
  }),
  compile: (value: Step, { endpoint, scheme, connection, siblings, lasting, issue, warn }) => {
    const [action = "disconnect", second] = ACTIONS.filter((name) => value[name] !== undefined)
    if (value[action] === undefined || second !== undefined)
      issue([], `An mqtt step does exactly one thing: ${ACTIONS.join(", ")}`)
    if (endpoint.headers !== undefined && !scheme.startsWith("ws"))
      issue([], "headers of an mqtt endpoint belong to ws:// and wss://")
    for (const name of OF_SUBSCRIBE)
      if (value[name] !== undefined && action !== "subscribe") issue([name], `${name} belongs to subscribe`)
    if (value.timeout !== undefined && !TIMED.some((name) => name === action))
      issue(["timeout"], `timeout of ${action} stands inside it`)
    // Версию выбирает connect того же соединения.
    const five = siblings.some((one) => objectOf(objectOf(one)["connect"])["version"] === "5")
    const refuseFields = (at: Path, fields: Readonly<Record<string, unknown>>, names: readonly string[]) => {
      if (five) return
      for (const name of names)
        if (fields[name] !== undefined) issue([...at, name], `${name} needs MQTT 5: write version: "5" in connect`)
    }
    const checkMessage = (at: Path, one: Readonly<Record<string, unknown>>) => {
      refuseFields(at, one, MESSAGE)
      if (/[+#]/u.test(String(one["topic"]).replaceAll(/\{\$[^}]*\}/gu, "")))
        issue([...at, "topic"], "A message goes to one topic: + and # belong to filters")
      if (Buffer.byteLength(JSON.stringify(one["payload"])) > MAX_PAYLOAD)
        issue([...at, "payload"], "A payload has at most 1 MiB")
    }
    const parts = (wire: Readonly<Record<string, unknown>>, input: unknown, label?: string, untimed?: boolean) => ({
      wire: {
        action,
        connection: connection ?? "mqtt",
        ...(five ? { version: 5 } : {}),
        ...present(wire),
      },
      input: input as Json,
      verb: action.toUpperCase(),
      ...(label === undefined ? {} : { label }),
      ...(untimed === true ? { untimed: true as const } : {}),
    })
    if (value.connect !== undefined) {
      const { will, ...one } = value.connect
      refuseFields(["connect"], one, CONNECT_5)
      if (one.keep === "user" && !lasting)
        issue(
          ["connect", "keep"],
          "keep: user needs users that outlive an iteration: add the `user` block to the workflow",
        )
      if (one.cleanSession === false && one.clientId === undefined)
        issue(["connect", "clientId"], "A session that outlives its connection needs a clientId")
      if (one.clientId && !one.clientId.includes("$"))
        warn(
          `clientId "${one.clientId}" is the same in every iteration, and the broker disconnects a client when another one comes with its id: make it differ, for example "${one.clientId}-{$inputs.id}", or leave it out`,
        )
      if (will !== undefined) checkMessage(["connect", "will"], will)
      return parts(
        {
          readMs: ms(one.timeout, 10_000),
          keepAliveMs: String(one.keepAlive) === "0" ? 0 : Math.min(ms(one.keepAlive as string, 60_000), 18 * HOUR_MS),
          clean: one.cleanSession === false ? false : undefined,
          keep: one.keep === "user" ? true : undefined,
          ...(will === undefined ? {} : { willQos: will.qos ?? 0, willRetain: will.retain }),
        },
        present({
          clientId: one.clientId,
          username: one.username,
          password: one.password,
          ...propertiesOf(one, CONNECT_5),
          ...(will === undefined
            ? {}
            : { will: { topic: will.topic, payload: will.payload, ...propertiesOf(will, MESSAGE) } }),
        }),
      )
    }
    if (value.publish !== undefined) {
      const one = value.publish
      checkMessage(["publish"], one)
      if (one.timeout !== undefined && (one.qos ?? 0) === 0)
        issue(["publish", "timeout"], "Nobody confirms qos 0: there is nothing to time out")
      return parts(
        {
          qos: one.qos ?? 0,
          retain: one.retain,
          ...((one.qos ?? 0) === 0 ? {} : { readMs: ms(one.timeout, 10_000) }),
        },
        { topic: one.topic, payload: one.payload, ...propertiesOf(one, MESSAGE) },
        one.topic,
        (one.qos ?? 0) === 0,
      )
    }
    if (value.subscribe !== undefined) {
      value.subscribe.forEach((one, index) => {
        const at = ["subscribe", index]
        refuseFields(at, one, ["noLocal", "retainAsPublished"])
        const wrong = filterIssue(one.filter)
        if (wrong !== undefined) issue([...at, "filter"], wrong)
        if (one.noLocal === true && one.filter.startsWith("$share/"))
          issue([...at, "noLocal"], "MQTT 5 forbids noLocal on a shared subscription")
      })
      refuseFields([], value, ["subscriptionIdentifier"])
      return parts(
        {
          readMs: ms(value.timeout, 3000),
          filters: value.subscribe.map(
            (one) => (one.qos ?? 0) + (one.noLocal === true ? 4 : 0) + (one.retainAsPublished === true ? 8 : 0),
          ),
        },
        present({
          filters: value.subscribe.map((one) => one.filter),
          tally: value.tally,
          capture: value.capture,
          answer: value.answer,
          ...propertiesOf(value, ["subscriptionIdentifier"]),
        }),
        value.subscribe.map((one) => one.filter).join(" "),
      )
    }
    if (value.unsubscribe !== undefined)
      return parts({ readMs: ms(value.timeout, 3000) }, { filters: value.unsubscribe }, value.unsubscribe.join(" "))
    if (value.expect !== undefined) {
      const one = value.expect
      const wrong = filterIssue(one.topic)
      if (wrong !== undefined) issue(["expect", "topic"], wrong)
      const later = one.mode === "later"
      if (later !== (one.name !== undefined))
        issue(["expect", "name"], "mode: later has a name for `await: <name>`, and mode: here has none")
      if (later && !siblings.some((other) => objectOf(other)["await"] === one.name))
        issue(["expect"], `Nobody awaits ${one.name}: end the workflow with a step \`mqtt: {await: ${one.name}}\``)
      return parts(
        {
          readMs: ms(one.timeout, 10_000),
          count: one.count,
          later: later ? true : undefined,
          name: one.name,
        },
        present({ topic: one.topic, when: one.when }),
        one.topic,
        later,
      )
    }
    if (value.await !== undefined) {
      if (!siblings.some((other) => objectOf(objectOf(other)["expect"])["name"] === value.await))
        issue(["await"], `No step expects ${value.await} with mode: later`)
      // Срок — у самого ожидания; этот только сторож.
      return parts({ name: value.await, readMs: 601_000 }, {}, value.await)
    }
    return parts({}, {}, undefined, true)
  },
})
