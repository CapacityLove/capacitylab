// Шаг `sql`: запрос PostgreSQL с параметрами, пакеты и транзакции на соединении общего пула.
import { Schema } from "effect"
import type { Json, JsonObject } from "../arazzo-document.js"
import { settingDuration } from "../../../shared/program/http-settings.js"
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

const MAX_QUERY = 65_536
const SCALARS = [
  "int2",
  "int4",
  "int8",
  "float4",
  "float8",
  "numeric",
  "bool",
  "text",
  "uuid",
  "date",
  "timestamptz",
  "json",
  "jsonb",
  "bytea",
] as const
/** Значение, тип которого выводит сервер, или `{тип: значение}`; список — массив типа. */
const param = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Null,
  Schema.Record(Schema.Literals(SCALARS), Schema.optionalKey(Schema.Json)).check(
    Schema.makeFilter(
      (value) => Object.keys(value).length === 1 || "A parameter has one type, for example {int8: $inputs.user}",
    ),
  ),
]).annotate({ message: `A parameter is a value, null or {type: value}; the types are ${SCALARS.join(", ")}` })
type Param = typeof param.Type
const params = list(param, 1000, 0)
const bounds = Schema.Union([
  intBetween(0, 1_000_000_000),
  Schema.Struct({
    min: Schema.optionalKey(intBetween(0, 1_000_000_000)),
    max: Schema.optionalKey(intBetween(0, 1_000_000_000)),
  }),
])
const ISOLATION = ["read committed", "repeatable read", "serializable"] as const
export const transactionFields = {
  isolation: Schema.optionalKey(Schema.Literals(ISOLATION)),
  readOnly: Schema.optionalKey(Schema.Boolean),
}
const ACTIONS = ["query", "begin", "commit", "rollback"] as const

/** `postgres://host:5432/db?sslmode=…`: адрес, база и нужен ли TLS. */
function split(raw: string): Readonly<{ url: string; fields: Readonly<Record<string, unknown>> }> | string {
  const [, rest = "", database = "", query = ""] =
    /^postgres(?:ql)?:\/\/([^/?]*)(?:\/([^?]*))?(?:\?(.*))?$/su.exec(raw) ?? []
  const options = new URLSearchParams(query)
  const mode = options.get("sslmode") ?? "verify-full"
  if (mode !== "verify-full" && mode !== "disable")
    return `sslmode=${mode} does not check who answers: write verify-full, or disable for a database on your own network`
  for (const key of options.keys())
    if (key !== "sslmode") return `The address takes only sslmode: ${key} is not supported`
  return {
    url: `${mode === "disable" ? "postgres+clear" : "postgres"}://${rest}`,
    fields: database === "" ? {} : { database: decodeURIComponent(database) },
  }
}

const typeOf = (value: Param): string => {
  if (typeof value !== "object" || value === null) return ""
  const [[name, inner] = [""]] = Object.entries(value)
  return Array.isArray(inner) && name !== "json" && name !== "jsonb" ? `${name}[]` : name
}
const valueOf = (value: Param): Json =>
  typeof value === "object" && value !== null ? (Object.values(value)[0] as Json) : value

/** Наибольший `$N` запроса; строки, имена в кавычках и комментарии не считаются. */
function placeholders(query: string): number {
  const code = query.replaceAll(
    /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|\$(\w*)\$[\s\S]*?\$\1\$/gu,
    " ",
  )
  return Math.max(0, ...[...code.matchAll(/\$(\d+)/gu)].map(([, digits]) => Number(digits)))
}

export const sql = wireProtocol({
  protocol: "sql",
  schemes: { postgres: "tls", postgresql: "tls", "postgres+clear": "tcp" },
  port: { postgres: 5432, postgresql: 5432, "postgres+clear": 5432 },
  pooled: true,
  split,
  fromSecret: "connection",
  endpoint: Schema.Struct({
    connection: Schema.optionalKey(secretSchema),
    username: Schema.optionalKey(text(256)),
    password: Schema.optionalKey(secretSchema),
    database: Schema.optionalKey(text(256)),
    connectTimeout: Schema.optionalKey(connectSchema),
    statementTimeout: Schema.optionalKey(waitSchema),
    pool: Schema.Struct({
      ...poolSchema.fields,
      size: intBetween(1, 10_000),
      warm: Schema.optionalKey(Schema.Boolean),
      check: Schema.optionalKey(Schema.Union([Schema.Literals([0, "0"]), settingDuration("1s", "1h")])),
      mode: Schema.optionalKey(Schema.Literals(["shared", "user"])),
      init: Schema.optionalKey(Schema.Union([text(4096), list(text(4096), 8)])),
    }),
  }).check(
    Schema.makeFilter(
      (endpoint) =>
        (endpoint.connection === undefined) !== (endpoint.username === undefined) ||
        "An sql endpoint takes either connection: {secret: DATABASE_URL}, or url with username and password",
    ),
  ),
  step: Schema.Struct({
    query: Schema.optionalKey(text(MAX_QUERY)),
    begin: Schema.optionalKey(Schema.Struct(transactionFields)),
    commit: Schema.optionalKey(Schema.Literal(true)),
    rollback: Schema.optionalKey(Schema.Literal(true)),
    params: Schema.optionalKey(params),
    batch: Schema.optionalKey(list(params, 1000)),
    prepare: Schema.optionalKey(Schema.Literals(["named", "unnamed"])),
    maxRows: Schema.optionalKey(intBetween(1, 10_000)),
    fetchSize: Schema.optionalKey(intBetween(1, 100_000)),
    timeout: Schema.optionalKey(settingDuration("1ms", "600s")),
    expect: Schema.optionalKey(
      Schema.Struct({
        rows: Schema.optionalKey(bounds),
        affected: Schema.optionalKey(bounds),
        column: Schema.optionalKey(Schema.Struct({ name: text(128), equals: Schema.Json })),
      }),
    ),
  }),
  plan: (endpoint) => ({
    connectMs: ms(endpoint.connectTimeout, 10_000),
    ...(endpoint.statementTimeout === undefined ? {} : { readMs: ms(endpoint.statementTimeout, 0) }),
    ...(endpoint.connection === undefined ? {} : { connection: endpoint.connection }),
    ...(endpoint.username === undefined ? {} : { username: endpoint.username }),
    ...(endpoint.password === undefined ? {} : { password: endpoint.password }),
    ...(endpoint.database === undefined ? {} : { database: endpoint.database }),
    pool: {
      ...(planPool(endpoint.pool)["pool"] as Readonly<Record<string, Json>>),
      ...(endpoint.pool.warm === false ? {} : { warm: true }),
      checkMs: String(endpoint.pool.check) === "0" ? 0 : ms(endpoint.pool.check as string | undefined, 30_000),
      ...(endpoint.pool.mode === "user" ? { byUser: true } : {}),
      ...(endpoint.pool.init === undefined
        ? {}
        : { init: typeof endpoint.pool.init === "string" ? [endpoint.pool.init] : endpoint.pool.init }),
    },
  }),
  compile: (step, { endpoint, connection, lasting, issue }) => {
    if (endpoint.pool.mode === "user" && !lasting)
      issue(["target"], "pool.mode: user needs users that outlive an iteration: add the `user` block to the workflow")
    const [action = "query", second] = ACTIONS.filter((name) => step[name] !== undefined)
    if (step[action] === undefined || second !== undefined)
      issue([], `An sql step does exactly one thing: ${ACTIONS.join(", ")}`)
    const readMs: JsonObject = step.timeout === undefined ? {} : { readMs: ms(step.timeout, 0) }
    if (action !== "query") {
      if (connection === undefined) issue([], `${action} needs \`connection: <name>\`: the transaction lives on it`)
      for (const name of ["params", "batch", "prepare", "maxRows", "fetchSize", "expect"] as const)
        if (step[name] !== undefined) issue([name], `${name} belongs to query`)
      const { isolation, readOnly } = step.begin ?? {}
      const begin = `begin${isolation === undefined ? "" : ` isolation level ${isolation}`}${readOnly === true ? " read only" : ""}`
      return {
        wire: { action, ...(action === "begin" ? { text: begin } : {}), ...readMs },
        input: {} as Json,
        verb: action.toUpperCase(),
      }
    }
    const query = step.query ?? ""
    if (/\{?\$(?:inputs|steps|fn|user|room|iteration|outputs|workflows|response)\b/u.test(query))
      issue(["query"], "A value does not go into the text of a query: write $1 there and the value in params")
    if (Buffer.byteLength(query) > MAX_QUERY) issue(["query"], "A query has at most 64 KiB")
    if (step.params !== undefined && step.batch !== undefined) issue(["batch"], "Write either params or batch")
    const sets = step.batch ?? [step.params ?? []]
    const [first = []] = sets
    const count = placeholders(query)
    for (const [index, set] of sets.entries()) {
      const at = step.batch === undefined ? ["params"] : ["batch", index]
      if (set.length !== count)
        issue(at, `The query has parameters up to $${count}, and params has ${set.length} values`)
      if (set.some((value, k) => typeOf(value) !== typeOf(first[k] ?? null) && value !== null))
        issue(at, "Every set of a batch has the same types")
    }
    const types = first.map((_, k) => sets.map((set) => typeOf(set[k] ?? null)).find((type) => type !== "") ?? "")
    if (step.batch !== undefined && step.fetchSize !== undefined)
      issue(["fetchSize"], "A batch brings no rows in portions")
    const verb = /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*([A-Za-z]{1,16})/u.exec(query)?.[1]?.toUpperCase() ?? "SQL"
    return {
      wire: {
        action,
        text: query,
        ...(types.some((type) => type !== "") ? { types } : {}),
        ...(step.prepare === "unnamed" ? { named: false } : {}),
        ...(step.batch === undefined ? {} : { batch: true }),
        ...(step.maxRows === undefined ? {} : { maxRows: step.maxRows }),
        ...(step.fetchSize === undefined ? {} : { fetch: step.fetchSize }),
        ...readMs,
      },
      input: {
        params: (step.batch === undefined ? first.map(valueOf) : sets.map((set) => set.map(valueOf))) as Json,
        ...(step.expect === undefined ? {} : { expect: step.expect as unknown as Json }),
      },
      verb,
    }
  },
})
