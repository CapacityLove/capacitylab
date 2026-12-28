// 7.17 metrics.server-side: разбор блока, забор у поддельного Prometheus, медианы, ход вместе с p95.
import { expect, test } from "bun:test"
import { Result } from "effect"
import {
  rankCorrelation,
  renderServerMetrics,
  serverMetricChanges,
  serverMetricsLines,
  stageMedians,
  withLatency,
} from "../../shared/analysis/views/server-metrics.js"
import { fetchServerMetrics, serverMetricsUrlIssue } from "../../shared/analysis/server-metrics.js"
import { isPrivateHost } from "../live-check.js"
import { collectAfterLocalRun, parseServerMetrics, serverMetricsSourceOf } from "../server-metrics.js"

const START = Date.parse("2026-12-26T10:00:00Z")
const load = { startedMs: START, endedMs: START + 300_000 }

/** Источник: `rows` рядов, значение — номер секунды по часам источника; часы ушли на `ahead` мс. */
const source = (rows: number, { ahead = 0, value = (at: number, row: number) => at + row, status = 200 } = {}) => {
  const asked: URLSearchParams[] = []
  const headers: Headers[] = []
  const fetcher = (async (_url: string, init: RequestInit) => {
    const query = new URLSearchParams(String(init.body))
    asked.push(query)
    headers.push(new Headers(init.headers))
    const [from, to, step] = ["start", "end", "step"].map((name) => Number(query.get(name))) as [number, number, number]
    const times = Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, k) => from + k * step)
    return Response.json(
      {
        status: "success",
        data: {
          resultType: "matrix",
          result: Array.from({ length: rows }, (_, row) => ({
            metric: { __name__: "cpu", instance: `n${row}` },
            values: times.map((at) => [at, String(value(at - ahead / 1000 - START / 1000, row))]),
          })),
        },
      },
      { status, headers: { date: new Date(START + ahead).toUTCString() } },
    )
  }) as unknown as typeof fetch
  return { asked, headers, fetcher }
}
const one = (query = "cpu") => ({ url: "https://prom.example.com", queries: { cpu: { query } } })
const now = () => START

test("блок: секреты по именам, один вход, понятный отказ", () => {
  const spec = Result.getOrThrow(
    parseServerMetrics({
      url: "https://prom.example.com/base/",
      basic: { user: "me", password: { secret: "PASS" } },
      queries: { cpu: { query: "avg(x)", unit: "percent" }, conns: "sum(y)" },
    }),
  )
  expect(serverMetricsSourceOf(spec, { PASS: "word" })).toEqual({
    url: "https://prom.example.com/base/",
    headers: { authorization: `Basic ${btoa("me:word")}` },
    queries: { cpu: { query: "avg(x)", unit: "percent" }, conns: { query: "sum(y)" } },
  })
  const refused = (raw: object) =>
    Result.match(parseServerMetrics({ url: "https://p.example.com", queries: { a: "x" }, ...raw }), {
      onFailure: (text) => text,
      onSuccess: () => "",
    })
  expect(refused({ queries: {} })).toContain("queries")
  expect(refused({ queries: { "Big Name": "x" } })).toContain("lower-case")
  expect(refused({ token: "plain" })).toContain("token")
  expect(refused({ token: { secret: "A" }, headers: { Authorization: { secret: "B" } } })).toContain("keep one")
  expect(refused({ url: "https://u:p@p.example.com" })).toContain("no user")
})

test("адрес: для облака — только публичный https", () => {
  const issue = (url: string, anywhere = false) => serverMetricsUrlIssue(url, { anywhere, isPrivate: isPrivateHost })
  expect(issue("https://prom.example.com")).toBeUndefined()
  for (const url of ["http://prom.example.com", "https://10.0.0.5", "https://prom.internal", "ftp://x"])
    expect(issue(url), url).toBeString()
  expect(issue("http://10.0.0.5:9090", true)).toBeUndefined()
})

test("сетка: запас минута, шаг не меньше 5 с, 300 шагов на прогон", async () => {
  const { asked, fetcher } = source(1)
  const metrics = await fetchServerMetrics(one(), load, fetcher, now)
  expect(Object.fromEntries(asked[0]!)).toEqual({
    query: "cpu",
    start: String(START / 1000 - 60),
    end: String(START / 1000 + 360),
    step: "5",
  })
  expect([metrics.step_s, metrics.series[0]!.points.length, metrics.series[0]!.points[12]]).toEqual([5, 85, 0])
  const long = await fetchServerMetrics(one(), { ...load, endedMs: START + 7_200_000 }, fetcher, now)
  expect(long.step_s).toBe(24)
})

test("1000 рядов: пять самых больших и «ещё 995»", async () => {
  const metrics = await fetchServerMetrics(one(), load, source(1000).fetcher, now)
  expect(metrics.series.map(({ labels }) => labels["instance"])).toEqual(["n999", "n998", "n997", "n996", "n995"])
  expect(metrics.more).toEqual({ cpu: 995 })
  expect(serverMetricsLines(metrics, { startedMs: START, load: { duration_s: 300 } }).join("\n")).toContain(
    "and 995 more series",
  )
})

test("часы источника впереди на 5 с: окно и ряд сдвинуты, сдвиг показан", async () => {
  const { asked, fetcher } = source(1, { ahead: 5000 })
  const metrics = await fetchServerMetrics(one(), load, fetcher, now)
  expect(asked.map((query) => Number(query.get("start")) - START / 1000)).toEqual([-60, -54.5])
  // `Date` без долей секунды: сдвиг известен до полусекунды. В начале нагрузки — её начало, а не пятая секунда.
  expect(metrics.series[0]!.points[12]).toBe(0.5)
  expect(metrics.clock_skew_ms).toBeWithin(4000, 6001)
  expect((await fetchServerMetrics(one(), load, source(1, { ahead: 1000 }).fetcher, now)).clock_skew_ms).toBeUndefined()
})

test("причины: чего нет и почему; токен в ответ не попадает", async () => {
  const why = async (fetcher: unknown) =>
    (
      await fetchServerMetrics(
        { ...one(), headers: { authorization: "Bearer s3cr3t" } },
        load,
        fetcher as typeof fetch,
        now,
      )
    ).missing[0]?.reason
  const status = (code: number) => () => Promise.resolve(new Response("s3cr3t", { status: code }))
  expect(await why(status(401))).toBe("unauthorized")
  expect(await why(status(400))).toBe("bad_query")
  expect(await why(status(302))).toBe("unreachable")
  expect(await why(status(503))).toBe("unreachable")
  expect(await why(() => Promise.reject(new TypeError("s3cr3t")))).toBe("unreachable")
  expect(await why(source(0).fetcher)).toBe("empty")
  expect(await why(() => Promise.resolve(new Response("x".repeat(6 * 1024 * 1024))))).toBe("too_many_series")
  const metrics = await fetchServerMetrics(
    { ...one(), headers: { authorization: "Bearer s3cr3t" } },
    load,
    status(401) as unknown as typeof fetch,
    now,
  )
  expect(JSON.stringify(metrics)).not.toContain("s3cr3t")
})

test("256 КиБ: у широких запросов уходят последние ряды", async () => {
  const queries = Object.fromEntries(Array.from({ length: 16 }, (_, k) => [`q${k}`, { query: "x" }]))
  const wide = source(5, { value: (at, row) => (at + row) * 1.23456e-7 })
  const metrics = await fetchServerMetrics(
    { url: "https://p.example.com", queries },
    { ...load, endedMs: START + 1_500_000 },
    wide.fetcher,
    now,
  )
  expect(Buffer.byteLength(JSON.stringify(metrics))).toBeLessThanOrEqual(256 * 1024)
  expect(metrics.series.length + Object.values(metrics.more ?? {}).reduce((sum, count) => sum + count, 0)).toBe(80)
})

/** Две ступени по 150 с; p95 точки — как у нагрузки. */
const stages = [10, 20].map((rps) => ({
  id: `s${rps}`,
  target_rps: rps,
  start_rps: rps,
  duration_s: 150,
  planned: 10,
  requests: 10,
}))
const loadOf = (p95: (t: number) => number) =>
  ({
    duration_s: 300,
    stages,
    timeline: Array.from({ length: 60 }, (_, k) => ({ t_s: k * 5, seconds: 5, sent: 5, p99_ms: p95(k * 5) })),
  }) as unknown as Parameters<typeof stageMedians>[2]["load"]

test("медианы по ступеням и ход вместе с p95", async () => {
  const cpu = (at: number) => (at < 150 ? 40 : 80) + (at % 7) / 10
  const metrics = await fetchServerMetrics(one(), load, source(1, { value: cpu }).fetcher, now)
  const axis = { startedMs: START, load: loadOf((t) => cpu(t) * 3) }
  expect(stageMedians(metrics, metrics.series[0]!, axis).map(({ id, value }) => [id, Math.floor(value)])).toEqual([
    ["s10", 40],
    ["s20", 80],
  ])
  expect(withLatency(metrics, metrics.series[0]!, axis)).toEqual({ rho: 1, points: 60 })
  expect(serverMetricsLines(metrics, axis)[1]).toContain("rose as p95 rose (rank correlation 1 over 60 points")
  const short = { startedMs: START, load: { ...axis.load, timeline: axis.load.timeline!.slice(0, 29) } }
  expect(withLatency(metrics, metrics.series[0]!, short)).toBeUndefined()
  const after = await fetchServerMetrics(one(), load, source(1, { value: (at) => cpu(at) + 10 }).fetcher, now)
  const changes = serverMetricChanges({ metrics, ...axis }, { metrics: after, ...axis })
  expect(changes.map(({ series, rps, base, run }) => [series, rps, Math.round(run - base)])).toEqual([
    ['cpu{instance="n0"}', 10, 10],
    ['cpu{instance="n0"}', 20, 10],
  ])
  const html = renderServerMetrics(metrics, axis)
  expect(html).toContain("<svg")
  expect(html).toContain("instance=&#34;n0&#34;")
  expect(renderServerMetrics(metrics, axis, { shared: true })).not.toContain("n0")
})

test("ранговая корреляция: равные места и неподвижный ряд", () => {
  expect(rankCorrelation([1, 2, 3], [3, 2, 1])).toBe(-1)
  expect(rankCorrelation([1, 1, 1], [3, 2, 1])).toBeUndefined()
  expect(rankCorrelation([1, 2, 2, 3], [1, 2, 2, 3])).toBe(1)
})

test("локально: ждут, пока ряд не дойдёт до конца прогона", async () => {
  const waits: number[] = []
  let calls = 0
  const full = source(1).fetcher
  const late = (async (url: string, init: RequestInit) => {
    calls++
    const query = new URLSearchParams(String(init.body))
    if (calls === 1) query.set("end", String(START / 1000 + 240))
    // Без `Date`: часы теста не настоящие.
    return new Response((await full(url, { ...init, body: query.toString() })).body)
  }) as unknown as typeof fetch
  const metrics = await collectAfterLocalRun(one(), load, { fetcher: late, wait: async (ms) => waits.push(ms) })
  expect([waits, calls > 1, metrics.series.length]).toEqual([[30_000], true, 1])
})
