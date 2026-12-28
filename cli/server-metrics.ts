/**
 * `x-capacitylab-load.serverMetrics`: queries to the client's Prometheus over the time of the run. The service asks
 * after a cloud run; a local run and `check --server-metrics` ask from this machine.
 */
import { Effect, Result, Schema } from "effect"
import { formatDomainValidationIssues } from "../shared/program/immutable-schema.js"
import {
  betterServerMetrics,
  fetchServerMetrics,
  reachesEnd,
  SERVER_METRICS_RETRY_MS,
  SERVER_QUERIES_MAX,
  serverMetricUnitSchema,
  serverMetricsUrlIssue,
  SERVER_QUERY_NAME_RULE,
  serverQueryName,
  type ServerMetrics,
  type ServerMetricsSource,
} from "../shared/analysis/server-metrics.js"
import type { SecretsError } from "./errors.js"
import type { SecretSource } from "./secret-sources.js"
import { resolveSecretsEffect } from "./secrets.js"

const secret = Schema.Struct({ secret: Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u)) })
const query = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))
const ServerMetricsBlock = Schema.Struct({
  url: Schema.String,
  token: Schema.optionalKey(secret),
  basic: Schema.optionalKey(Schema.Struct({ user: Schema.Union([Schema.String, secret]), password: secret })),
  headers: Schema.optionalKey(Schema.Record(Schema.String, secret).check(Schema.isMaxProperties(7))),
  queries: Schema.Record(
    Schema.String,
    Schema.Union([query, Schema.Struct({ query, unit: Schema.optionalKey(serverMetricUnitSchema) })]),
  ).check(Schema.isMinProperties(1), Schema.isMaxProperties(SERVER_QUERIES_MAX)),
})
export type ServerMetricsSpec = typeof ServerMetricsBlock.Type

const isQueryName = Schema.is(serverQueryName)
const decodeBlock = Schema.decodeUnknownResult(ServerMetricsBlock, { onExcessProperty: "error" })
const HELP =
  "serverMetrics is {url: https://prometheus.example.com, token: {secret: PROM_TOKEN}, queries: {cpu: {query: '…', unit: percent}}}"

export function parseServerMetrics(raw: unknown): Result.Result<ServerMetricsSpec, string> {
  const decoded = decodeBlock(raw)
  if (Result.isFailure(decoded)) {
    const issue = formatDomainValidationIssues(decoded.failure.issue)[0]
    const path = ["serverMetrics", ...(issue?.path ?? [])].map(String).join(".")
    return Result.fail(`${issue === undefined ? "" : `${path}: ${issue.message}; `}${HELP}`)
  }
  const { url, token, basic, headers, queries } = decoded.success
  // Ключ не по образцу Record назвал бы лишним полем.
  const name = Object.keys(queries).find((key) => !isQueryName(key))
  if (name !== undefined) return Result.fail(`serverMetrics.queries.${name}: ${SERVER_QUERY_NAME_RULE}`)
  const refused = serverMetricsUrlIssue(url, { anywhere: true, isPrivate: () => false })
  if (refused !== undefined) return Result.fail(refused)
  const own = Object.keys(headers ?? {}).some((name) => name.toLowerCase() === "authorization")
  if ([token, basic, own ? headers : undefined].filter((way) => way !== undefined).length > 1)
    return Result.fail("serverMetrics: token, basic and an Authorization header are one and the same: keep one")
  return Result.succeed(decoded.success)
}

const userSecret = (basic: ServerMetricsSpec["basic"]) => (typeof basic?.user === "object" ? [basic.user.secret] : [])

/** Имена секретов источника: в план и в список секретов сценария они не входят. */
export const serverMetricsSecretsOf = ({ token, basic, headers }: ServerMetricsSpec): string[] => [
  ...(token === undefined ? [] : [token.secret]),
  ...userSecret(basic),
  ...(basic === undefined ? [] : [basic.password.secret]),
  ...Object.values(headers ?? {}).map((value) => value.secret),
]

/** Источник со значениями секретов: он уходит в запросе на прогон или сразу в запросы. */
export function serverMetricsSourceOf(
  spec: ServerMetricsSpec,
  values: Readonly<Record<string, string>>,
): ServerMetricsSource {
  const { url, token, basic } = spec
  const user = typeof basic?.user === "object" ? values[basic.user.secret]! : basic?.user
  return {
    url,
    headers: {
      ...Object.fromEntries(Object.entries(spec.headers ?? {}).map(([name, value]) => [name, values[value.secret]!])),
      ...(token === undefined ? {} : { authorization: `Bearer ${values[token.secret]!}` }),
      ...(basic === undefined
        ? {}
        : {
            authorization: `Basic ${Buffer.from(`${user}:${values[basic.password.secret]!}`).toString("base64")}`,
          }),
    },
    queries: Object.fromEntries(
      Object.entries(spec.queries).map(([name, value]) => [name, typeof value === "string" ? { query: value } : value]),
    ),
  }
}

/** Источник с секретами оттуда же, откуда их берёт прогон. */
export const resolveServerMetrics = Effect.fnUntraced(function* (
  spec: ServerMetricsSpec,
  secretsFile: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  sources?: readonly SecretSource[],
): Effect.fn.Return<ServerMetricsSource, SecretsError> {
  const names = Object.fromEntries(serverMetricsSecretsOf(spec).map((name) => [name, name]))
  return serverMetricsSourceOf(spec, yield* resolveSecretsEffect({ secretSlots: names }, secretsFile, env, sources))
})

/** После локального прогона: последние точки приходят поздно, поэтому неполный ответ переспрашивают через 30 и 90 с. */
export async function collectAfterLocalRun(
  source: ServerMetricsSource,
  load: { readonly startedMs: number; readonly endedMs: number },
  {
    fetcher = fetch,
    wait = (ms: number) => Bun.sleep(ms),
    onWait,
  }: {
    readonly fetcher?: typeof fetch
    readonly wait?: (ms: number) => Promise<unknown>
    readonly onWait?: (ms: number) => void
  } = {},
): Promise<ServerMetrics> {
  let metrics = await fetchServerMetrics(source, load, fetcher)
  let waited = 0
  for (const at of SERVER_METRICS_RETRY_MS) {
    if (reachesEnd(metrics, load.endedMs)) break
    onWait?.(at - waited)
    await wait(at - waited)
    waited = at
    metrics = betterServerMetrics(metrics, await fetchServerMetrics(source, load, fetcher))
  }
  return metrics
}

/** Показатели закончившегося локального прогона; после Ctrl+C поздних точек не ждут. */
export const metricsOfRun = (
  source: ServerMetricsSource,
  summary: { readonly started_at?: string | undefined; readonly duration_s?: number | undefined },
  stopped: boolean,
) => {
  const startedMs = Date.parse(summary.started_at ?? "")
  if (Number.isNaN(startedMs) || summary.duration_s === undefined) return Effect.succeed(undefined)
  const load = { startedMs, endedMs: startedMs + summary.duration_s * 1000 }
  return Effect.promise(() =>
    stopped
      ? fetchServerMetrics(source, load, fetch)
      : collectAfterLocalRun(source, load, {
          onWait: (ms) => console.error(`Server metrics: waiting ${ms / 1000} s for the last points of the run`),
        }),
  )
}

/** `check --server-metrics`: те же запросы за последние пять минут. */
export const recentServerMetrics = (source: ServerMetricsSource, now = Date.now()) => {
  const load = { startedMs: now - 5 * 60_000, endedMs: now }
  return Effect.promise(() => fetchServerMetrics(source, load, fetch)).pipe(
    Effect.map((metrics) => ({ metrics, axis: { startedMs: load.startedMs, load: { duration_s: 300 } } })),
  )
}
