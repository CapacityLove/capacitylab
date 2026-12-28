// Шаг `redis`: команды одним конвейером. Движок понимает и Valkey: протокол у них общий.
import { Schema } from "effect"
import type { Json } from "../arazzo-document.js"
import {
  connectSchema,
  intBetween,
  list,
  ms,
  planPool,
  poolSchema,
  secretSchema,
  text,
  waitSchema,
  wireProtocol,
} from "./protocol.js"

/** Команды, которые ломают чужое или останавливают сервер: только по имени в `allowDangerous`. */
const DANGEROUS = [
  "FLUSHALL",
  "FLUSHDB",
  "CONFIG",
  "KEYS",
  "SHUTDOWN",
  "DEBUG",
  "SCRIPT",
  "REPLICAOF",
  "MIGRATE",
] as const
/** Держат соединение за собой: на общем такая команда остановила бы чужие шаги или попала бы в чужую транзакцию. */
const OWN_CONNECTION = new Set([
  "BLPOP",
  "BRPOP",
  "BLMOVE",
  "BRPOPLPUSH",
  "BLMPOP",
  "BZPOPMIN",
  "BZPOPMAX",
  "BZMPOP",
  "SUBSCRIBE",
  "PSUBSCRIBE",
  "SSUBSCRIBE",
  "MULTI",
  "EXEC",
  "DISCARD",
  "WATCH",
  "SELECT",
  "AUTH",
  "HELLO",
  "MONITOR",
])
const MAX_BYTES = 1_048_576

const argument = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]).annotate({
  message: "A command argument is a string, a number or true/false",
})

export const redis = wireProtocol({
  protocol: "redis",
  schemes: { redis: "tcp", rediss: "tls" },
  port: { redis: 6379, rediss: 6379 },
  pooled: true,
  endpoint: Schema.Struct({
    username: Schema.optionalKey(text(256)),
    password: Schema.optionalKey(secretSchema),
    database: Schema.optionalKey(intBetween(0, 15)),
    resp: Schema.optionalKey(Schema.Literals([2, 3])),
    connectTimeout: Schema.optionalKey(connectSchema),
    readTimeout: Schema.optionalKey(waitSchema),
    pool: Schema.optionalKey(poolSchema),
    allowDangerous: Schema.optionalKey(list(Schema.Literals(DANGEROUS), DANGEROUS.length)),
  }).check(
    Schema.makeFilter(
      (endpoint) => endpoint.username === undefined || endpoint.password !== undefined || "username needs a password",
    ),
  ),
  step: Schema.Struct({ commands: list(list(argument, 1024), 100), timeout: Schema.optionalKey(waitSchema) }),
  plan: (endpoint) => ({
    connectMs: ms(endpoint.connectTimeout, 5000),
    readMs: ms(endpoint.readTimeout, 3000),
    version: endpoint.resp ?? 2,
    ...(endpoint.username === undefined ? {} : { username: endpoint.username }),
    ...(endpoint.password === undefined ? {} : { password: endpoint.password }),
    ...(endpoint.database === undefined ? {} : { database: String(endpoint.database) }),
    ...planPool(endpoint.pool),
  }),
  compile: (step, { endpoint, connection, issue }) => {
    const names = step.commands.map((command, index) => {
      const [first] = command
      if (typeof first !== "string" || !/^[A-Za-z][A-Za-z0-9_.-]*$/u.test(first)) {
        issue(["commands", index, 0], "The command itself is a literal word: only its arguments take values")
        return "?"
      }
      const name = first.toUpperCase()
      const at = ["commands", index]
      if (DANGEROUS.some((one) => one === name) && !endpoint.allowDangerous?.some((one) => one === name))
        issue(at, `${name} harms more than this scenario: allow it by name in endpoints.<target>.allowDangerous`)
      const blocks =
        OWN_CONNECTION.has(name) ||
        (/^XREAD(?:GROUP)?$/u.test(name) &&
          command.some((one) => typeof one === "string" && one.toUpperCase() === "BLOCK"))
      if (blocks && connection === undefined)
        issue(at, `${name} holds its connection: give the step \`connection: <name>\``)
      return name
    })
    if (Buffer.byteLength(JSON.stringify(step.commands)) > MAX_BYTES)
      issue(["commands"], "The commands of one step take at most 1 MiB")
    return {
      wire: {
        ...(step.commands.length === 1 ? { one: true } : {}),
        ...(step.timeout === undefined ? {} : { readMs: ms(step.timeout, 0) }),
      },
      input: step.commands as unknown as Json,
      verb: /^[A-Z][A-Z0-9_]{0,15}$/u.test(names[0]!) && names.length === 1 ? names[0]! : "PIPELINE",
      label: names.length === 1 ? "redis" : names.join(" "),
    }
  },
})
