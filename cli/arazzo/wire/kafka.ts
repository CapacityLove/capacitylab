// Шаг `kafka`: одна запись в тему или ожидание записи из неё. Пачки и соединения с лидерами разделов ведёт движок.
import { Schema } from "effect"
import type { Json, JsonObject } from "../arazzo-document.js"
import { settingDuration } from "../../../shared/program/http-settings.js"
import {
  bytesSchema,
  connectSchema,
  intBetween,
  list,
  matchSchema,
  ms,
  secretSchema,
  text,
  waitSchema,
  wireProtocol,
} from "./protocol.js"

const MAX_BYTES = 1_048_576
export const topicSchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9._-]{1,249}$/u, {
    message: "A topic is a literal name of letters, digits, . _ and -, at most 249 characters",
  }),
)

const topic = topicSchema
const keySchema = Schema.Union([bytesSchema, Schema.Finite])

export const kafka = wireProtocol({
  protocol: "kafka",
  schemes: { tcp: "tcp", tls: "tls" },
  unnamed: true,
  addresses: "brokers",
  endpoint: Schema.Struct({
    acks: Schema.optionalKey(Schema.Literals([0, 1, "0", "1", "all"])),
    linger: Schema.optionalKey(Schema.Union([Schema.Literals([0, "0"]), settingDuration("1ms", "1s")])),
    batchBytes: Schema.optionalKey(intBetween(1, MAX_BYTES)),
    connectTimeout: Schema.optionalKey(connectSchema),
    sasl: Schema.optionalKey(
      Schema.Struct({
        mechanism: Schema.Literals(["plain", "scram-sha-256", "scram-sha-512"]),
        username: text(256),
        password: secretSchema,
      }),
    ),
    // Без схемы отказ был бы безликим «неизвестное поле».
    compression: Schema.optionalKey(
      Schema.Never.annotate({
        message:
          "Compression is not supported: records go uncompressed, so the network carries more than with a real client",
      }),
    ),
  }),
  step: Schema.Struct({
    produce: Schema.optionalKey(
      Schema.Struct({
        topic,
        key: Schema.optionalKey(keySchema),
        value: Schema.Union([bytesSchema, Schema.Json]),
        headers: Schema.optionalKey(list(Schema.Tuple([text(256), bytesSchema]), 64)),
        partition: Schema.optionalKey(Schema.Union([intBetween(0, 1_000_000), Schema.String])),
      }),
    ),
    expect: Schema.optionalKey(
      Schema.Struct({
        topic,
        key: Schema.optionalKey(keySchema),
        header: Schema.optionalKey(Schema.Record(text(256), bytesSchema)),
        when: Schema.optionalKey(matchSchema),
        timeout: Schema.optionalKey(waitSchema),
      }),
    ),
    timeout: Schema.optionalKey(waitSchema),
  }),
  plan: (endpoint) => ({
    connectMs: ms(endpoint.connectTimeout, 10_000),
    acks: String(endpoint.acks ?? "all"),
    lingerMs: String(endpoint.linger) === "0" ? 0 : ms(endpoint.linger as string | undefined, 5),
    batchBytes: endpoint.batchBytes ?? 16_384,
    ...(endpoint.sasl === undefined
      ? {}
      : {
          mechanism: endpoint.sasl.mechanism,
          username: endpoint.sasl.username,
          password: endpoint.sasl.password,
        }),
  }),
  check: (endpoint, scheme) =>
    endpoint.sasl?.mechanism === "plain" && scheme !== "tls"
      ? "sasl plain sends the password as it is: write tls:// addresses, or a scram mechanism"
      : undefined,
  compile: ({ produce, expect, timeout }, { endpoint, issue }) => {
    if ((produce === undefined) === (expect === undefined)) {
      issue([], "A kafka step does exactly one thing: produce or expect")
      return { wire: {} as JsonObject, input: null, verb: "" }
    }
    if (expect !== undefined) {
      const { topic: name, timeout: wait, ...found } = expect
      if (timeout !== undefined) issue(["timeout"], "The timeout of a wait is `expect.timeout`")
      if (Object.keys(found).length === 0 || Object.keys(expect.header ?? { any: 0 }).length === 0)
        issue(["expect"], "Say which record: key, header or when. Without them the first record of anybody would do")
      if ([expect.when ?? []].flat().some((one) => "session" in one))
        issue(["expect", "when"], "A kafka step has no session: compare a pointer or the text")
      return {
        wire: { action: "expect", topic: name, readMs: ms(wait, 60_000) } as JsonObject,
        input: found as unknown as Json,
        verb: "EXPECT",
        label: name,
      }
    }
    const { topic: name, ...record } = produce!
    if (Buffer.byteLength(JSON.stringify(record)) > MAX_BYTES) issue(["produce"], "A record has at most 1 MiB")
    const acked = String(endpoint.acks ?? "all") !== "0"
    return {
      wire: { action: "produce", topic: name, readMs: ms(timeout, 30_000) } as JsonObject,
      input: record as unknown as Json,
      verb: "PRODUCE",
      label: name,
      ...(acked ? {} : { untimed: true as const }),
    }
  },
})
