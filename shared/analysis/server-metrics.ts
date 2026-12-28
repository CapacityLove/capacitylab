// Показатели серверов рядом с нагрузкой (metrics.server-side): запросы к Prometheus за время прогона. Один забор на
// облако (src/server-metrics.ts) и на локальный запуск (cli/server-metrics.ts); движок о них не знает.
import { Option, Schema } from "effect"

export const SERVER_QUERIES_MAX = 16
/** Рядов на запрос; остальные — числом в `more`. */
const SERIES_MAX = 5
const LABELS_MAX = 8
const LABEL_CHARS = 128
/** Запас по краям прогона, мс. */
export const SERVER_METRICS_MARGIN_MS = 60_000
const STEP_MIN_S = 5
const STEPS = 300
const ANSWER_MAX_BYTES = 5 * 1024 * 1024
const RESULT_MAX_BYTES = 256 * 1024
const TIMEOUT_MS = 10_000
/** Больше — часы источника чужие, и ряд сдвигают. `Date` точен до секунды. */
const SKEW_SHOWN_MS = 2_000
/** Повторы после первого забора: последние точки приходят поздно. */
export const SERVER_METRICS_RETRY_MS = [30_000, 90_000] as const

const text = (max: number) => Schema.String.check(Schema.isMaxLength(max))
export const serverMetricUnitSchema = Schema.Literals(["percent", "bytes", "seconds", "count"])
export const SERVER_QUERY_NAME_RULE =
  "The name of a query is lower-case letters, digits and _, up to 32, and starts with a letter"
export const serverQueryName = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_]{0,31}$/u, { message: SERVER_QUERY_NAME_RULE }),
)
const promql = text(4096).check(Schema.isMinLength(1))

/** Почему этот адрес источника не годится; `anywhere` — локальный запуск, ему можно http и частные имена. */
export function serverMetricsUrlIssue(
  raw: string,
  { anywhere, isPrivate }: { readonly anywhere: boolean; readonly isPrivate: (hostname: string) => boolean },
): string | undefined {
  const url = URL.canParse(raw) ? new URL(raw) : undefined
  if (url === undefined || !/^https?:$/u.test(url.protocol)) return "serverMetrics.url is an https:// address"
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
    return "serverMetrics.url has no user, password, query or fragment: name the secrets in token, basic or headers"
  if (anywhere) return undefined
  if (url.protocol !== "https:") return "serverMetrics.url must be https:// for a cloud run"
  return isPrivate(url.hostname)
    ? "serverMetrics.url must be a public name: the service does not reach private addresses. A local run (`run --local`) does"
    : undefined
}

/** Источник в запросе на прогон: значения заголовков уже подставлены, после последнего забора их стирают. */
export const ServerMetricsSource = Schema.Struct({
  url: text(2048),
  headers: Schema.optionalKey(
    Schema.Record(text(128).check(Schema.isPattern(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u)), text(8192)).check(
      Schema.isMaxProperties(8),
    ),
  ),
  queries: Schema.Record(
    serverQueryName,
    Schema.Struct({ query: promql, unit: Schema.optionalKey(serverMetricUnitSchema) }),
  ).check(Schema.isMinProperties(1), Schema.isMaxProperties(SERVER_QUERIES_MAX)),
})
export type ServerMetricsSource = typeof ServerMetricsSource.Type

export const serverMetricsReasonSchema = Schema.Literals([
  "unreachable",
  "unauthorized",
  "bad_query",
  "empty",
  "too_many_series",
])
type Reason = typeof serverMetricsReasonSchema.Type

export const ServerSeries = Schema.Struct({
  name: Schema.String,
  labels: Schema.Record(Schema.String, Schema.String),
  unit: Schema.optionalKey(serverMetricUnitSchema),
  /** Значения через `step_s`, первое — в `from`; null — точки нет. */
  points: Schema.Array(Schema.NullOr(Schema.Finite)),
})
export type ServerSeries = typeof ServerSeries.Type

export const ServerMetrics = Schema.Struct({
  /** Часы сервиса, ISO 8601: ряды источника с чужими часами уже сдвинуты. */
  from: Schema.String,
  to: Schema.String,
  step_s: Schema.Finite,
  series: Schema.Array(ServerSeries),
  /** Рядов запроса сверх показанных. */
  more: Schema.optionalKey(Schema.Record(Schema.String, Schema.Int)),
  missing: Schema.Array(Schema.Struct({ name: Schema.String, reason: serverMetricsReasonSchema })),
  /** Насколько часы источника впереди; поля нет — не больше 2 с. */
  clock_skew_ms: Schema.optionalKey(Schema.Int),
})
export type ServerMetrics = typeof ServerMetrics.Type

export const SERVER_METRICS_REASONS: Readonly<Record<Reason, string>> = {
  unreachable: "the metrics server did not answer in 10 s, redirected or failed",
  unauthorized: "the metrics server refused the credentials",
  bad_query: "the metrics server did not accept the query",
  empty: "the query found no series for the time of the run",
  too_many_series: "the answer is over 5 MiB: narrow the query or sum its series",
}

const decodeAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.Literal("success"),
      data: Schema.Struct({
        resultType: Schema.Literal("matrix"),
        result: Schema.Array(
          Schema.Struct({
            metric: Schema.Record(Schema.String, Schema.String),
            values: Schema.Array(Schema.Tuple([Schema.Finite, Schema.String])),
          }),
        ),
      }),
    }),
  ),
)

type Answer =
  | { readonly reason: Reason; readonly dateMs?: number | undefined }
  | {
      readonly rows: ReadonlyArray<{
        readonly metric: Readonly<Record<string, string>>
        readonly values: ReadonlyArray<readonly [number, string]>
      }>
      readonly dateMs?: number | undefined
    }

/** Тело не длиннее предела; длиннее — undefined, и остаток не читают. */
async function bodyWithin(response: Response): Promise<string | undefined> {
  const reader = response.body?.getReader()
  if (reader === undefined) return ""
  const decoder = new TextDecoder()
  let body = ""
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > ANSWER_MAX_BYTES) {
      await reader.cancel()
      return undefined
    }
    body += decoder.decode(value, { stream: true })
  }
  return body + decoder.decode()
}

type Window = { readonly fromMs: number; readonly toMs: number; readonly stepS: number }

async function ask(source: ServerMetricsSource, query: string, window: Window, fetcher: typeof fetch): Promise<Answer> {
  try {
    const response = await fetcher(`${source.url.replace(/\/+$/u, "")}/api/v1/query_range`, {
      method: "POST",
      headers: { ...source.headers, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        query,
        start: String(window.fromMs / 1000),
        end: String(window.toMs / 1000),
        step: String(window.stepS),
      }).toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const date = Date.parse(response.headers.get("date") ?? "")
    const dateMs = Number.isNaN(date) ? undefined : date
    if (response.status !== 200) {
      await response.body?.cancel()
      if (response.status === 401 || response.status === 403) return { reason: "unauthorized", dateMs }
      return { reason: response.status === 400 || response.status === 422 ? "bad_query" : "unreachable", dateMs }
    }
    const body = await bodyWithin(response)
    if (body === undefined) return { reason: "too_many_series", dateMs }
    const answer = decodeAnswer(body)
    if (Option.isNone(answer)) return { reason: "unreachable", dateMs }
    return answer.value.data.result.length === 0
      ? { reason: "empty", dateMs }
      : { rows: answer.value.data.result, dateMs }
  } catch {
    // Адрес, обрыв и срок: подробности бывают с адресом внутри сети, поэтому наружу — только причина.
    return { reason: "unreachable" }
  }
}

const short = (value: string) => (value.length > LABEL_CHARS ? `${value.slice(0, LABEL_CHARS - 1)}…` : value)

/** Пять рядов с наибольшим средним: их и ищут глазами. */
function seriesOf(
  name: string,
  unit: ServerSeries["unit"],
  rows: Extract<Answer, { rows: unknown }>["rows"],
  window: Window,
  skewMs: number,
): { readonly series: ServerSeries[]; readonly more: number } {
  const slots = Math.floor((window.toMs - window.fromMs) / 1000 / window.stepS) + 1
  const read = rows.map(({ metric, values }) => {
    const points = Array.from<number | null>({ length: slots }).fill(null)
    let sum = 0
    let count = 0
    for (const [at, raw] of values) {
      const value = Number(raw)
      const slot = Math.round((at * 1000 - skewMs - window.fromMs) / 1000 / window.stepS)
      if (!Number.isFinite(value) || slot < 0 || slot >= slots) continue
      points[slot] = Number(value.toPrecision(5))
      sum += value
      count++
    }
    return { metric, points, mean: count === 0 ? Number.NEGATIVE_INFINITY : sum / count, count }
  })
  const filled = read.filter(({ count }) => count > 0).sort((a, b) => b.mean - a.mean)
  return {
    series: filled.slice(0, SERIES_MAX).map(({ metric, points }) => ({
      name,
      labels: Object.fromEntries(
        Object.entries(metric)
          .slice(0, LABELS_MAX)
          .map(([key, value]) => [short(key), short(value)]),
      ),
      ...(unit === undefined ? {} : { unit }),
      points,
    })),
    more: Math.max(0, filled.length - SERIES_MAX),
  }
}

/**
 * Один забор. `startedMs` и `endedMs` — нагрузка по часам сервиса. Не бросает: чего нет и почему — в `missing`.
 */
export async function fetchServerMetrics(
  source: ServerMetricsSource,
  { startedMs, endedMs }: { readonly startedMs: number; readonly endedMs: number },
  fetcher: typeof fetch,
  now: () => number = Date.now,
): Promise<ServerMetrics> {
  const stepS = Math.max(STEP_MIN_S, Math.ceil((endedMs - startedMs) / 1000 / STEPS))
  // Сетка — целые шаги от начала нагрузки.
  const fromMs = startedMs - Math.ceil(SERVER_METRICS_MARGIN_MS / 1000 / stepS) * stepS * 1000
  const window: Window = { fromMs, toMs: Math.max(fromMs, endedMs + SERVER_METRICS_MARGIN_MS), stepS }
  const queries = Object.entries(source.queries)
  const before = now()
  const first = await ask(source, queries[0]![1].query, window, fetcher)
  const seen = first.dateMs === undefined ? 0 : first.dateMs + 500 - (before + now()) / 2
  const skewMs = Math.abs(seen) > SKEW_SHOWN_MS ? Math.round(seen) : 0
  const theirs = { ...window, fromMs: window.fromMs + skewMs, toMs: window.toMs + skewMs }
  const answers = await Promise.all(
    queries.map(([, { query }], index) => (index === 0 && skewMs === 0 ? first : ask(source, query, theirs, fetcher))),
  )
  const series: ServerSeries[] = []
  const more: Record<string, number> = {}
  const missing: Array<{ name: string; reason: Reason }> = []
  for (const [index, [name, { unit }]] of queries.entries()) {
    const answer = answers[index]!
    const own = "reason" in answer ? undefined : seriesOf(name, unit, answer.rows, window, skewMs)
    if (own === undefined || own.series.length === 0) {
      missing.push({ name, reason: "reason" in answer ? answer.reason : "empty" })
      continue
    }
    series.push(...own.series)
    if (own.more > 0) more[name] = own.more
  }
  const whole = (kept: ServerSeries[]): ServerMetrics => ({
    from: new Date(window.fromMs).toISOString(),
    to: new Date(window.toMs).toISOString(),
    step_s: stepS,
    series: kept,
    ...(Object.keys(more).length === 0 ? {} : { more }),
    missing,
    ...(skewMs === 0 ? {} : { clock_skew_ms: skewMs }),
  })
  // Не влезло — уходят последние ряды самых широких запросов.
  while (new TextEncoder().encode(JSON.stringify(whole(series))).byteLength > RESULT_MAX_BYTES) {
    const counts = Map.groupBy(series, ({ name }) => name)
    const [name] = [...counts].reduce((widest, next) => (next[1].length > widest[1].length ? next : widest))
    series.splice(
      series.findLastIndex((one) => one.name === name),
      1,
    )
    more[name] = (more[name] ?? 0) + 1
  }
  return whole(series)
}

/** Новый забор поверх прежнего: сбой повтора не стирает рядов, что уже есть. */
export const betterServerMetrics = (before: ServerMetrics | undefined, after: ServerMetrics): ServerMetrics =>
  before !== undefined && before.series.length > 0 && after.series.length === 0 ? before : after

/** Доходят ли ряды до конца нагрузки. */
export const reachesEnd = (metrics: ServerMetrics, endedMs: number): boolean => {
  const last = Math.floor((endedMs - Date.parse(metrics.from)) / 1000 / metrics.step_s)
  return (
    metrics.missing.every(({ reason }) => reason === "bad_query" || reason === "unauthorized") &&
    metrics.series.every(({ points }) => points.slice(last - 1).some((value) => value !== null))
  )
}
