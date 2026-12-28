// `output.metrics-api`: ряды прогонов через API — на настоящих D1 и R2; число прогона то же, что в отчёте.
import { env } from "cloudflare:workers"
import { expect, it } from "vitest"
import { histogramOf, histogramQuantile } from "../shared/analysis/histogram"
import { metricSeries } from "../shared/analysis/metrics"
import { call, fakeLauncher, issueKey, spec, startRun, summary } from "./helpers"
import type { Summary } from "../shared/analysis/summary"

const ms = (values: ReadonlyArray<readonly [number, number]>) =>
  histogramOf(
    values.map(([value, n]) => [value * 1000, n] as const),
    7,
  )
// Первая секунда быстрая и людная, вторая медленная и редкая: среднее двух p95 далеко от p95 вместе.
const first = [[10, 900]] as const
const second = [
  [100, 50],
  [1000, 50],
] as const
const point = (t_s: number, values: ReadonlyArray<readonly [number, number]>, op_sent: number[]) => ({
  t_s,
  seconds: 1,
  sent: values.reduce((sum, [, n]) => sum + n, 0),
  failed: 10,
  rps: 0,
  med_ms: 0,
  p99_ms: 0,
  in_flight: 1,
  latency_hist: ms(values),
  op_sent,
  op_failed: [5, 5],
  op_p95_ms: [0, 0],
  tx: [7],
  tx_total: 7,
})
const whole = {
  ...summary,
  requests: 1000,
  failed_rate: 0.02,
  latency_hist: ms([...first, ...second]),
  operations: [
    {
      operation: "checkout",
      method: "GET",
      path: "/checkout",
      requests: 600,
      latency_ms: { med: 20, p95: 90, p99: 140 },
      latency_hist: ms(first),
    },
  ],
  timeline_series: { workflows: ["buy"], operations: ["checkout", "home"] },
  timeline: [point(0, first, [500, 400]), point(1, second, [60, 40])],
}

type Fake = ReturnType<typeof fakeLauncher>
const finish = async (fake: Fake, key: string, name: string, body: unknown) => {
  const started = await startRun(fake, key, name, spec())
  const { runToken } = fake.state.started.at(-1)!
  const id: string = started.body.id
  await call(fake, "GET", `/runs/${id}/job`, { token: runToken })
  const put = await call(fake, "PUT", `/runs/${id}/result`, { token: runToken, body })
  expect(put.status).toBe(200)
  return id
}

it("числа прогонов: итог из отчёта, перцентиль точек из суммы гистограмм, отказы", async () => {
  const fake = fakeLauncher()
  const { key } = await issueKey(fake)
  const a = await finish(fake, key, "metrics-a", whole)
  const b = await finish(fake, key, "metrics-b", { ...summary, latency_ms: { ...summary.latency_ms, p95: 91 } })
  const ask = (query: string, token = key, more: object = {}) =>
    call(fake, "GET", `/v1/metrics?${query}`, { token, ...more })

  const total = await ask(`runs=${a},${b}`)
  expect(total.status).toBe(200)
  expect(total.body).toMatchObject({ schema: "capacitylab.metrics/1", unit: "ms", next: null })
  expect(total.body.series.map((row: { total: number }) => row.total)).toEqual([summary.latency_ms.p95, 91])

  const both = (await ask(`runs=${a}&every=2s`)).body.series[0].points
  const merged = histogramQuantile(ms([...first, ...second]), 0.95)!
  expect(both).toEqual([[0, expect.closeTo(merged, 2), 1000]])
  const apart = (await ask(`runs=${a}&every=1`)).body.series[0].points as [number, number, number][]
  expect(apart.map(([at, , n]) => [at, n])).toEqual([
    [0, 900],
    [1, 100],
  ])
  expect(Math.abs((apart[0]![1] + apart[1]![1]) / 2 - merged)).toBeGreaterThan(merged / 2)

  // Шаг: счёт по секундам есть, время по секундам — только в файле подробностей.
  const step = await ask(`runs=${a}&step=checkout&metric=requests&stat=count&every=1`)
  expect(step.body.series[0]).toMatchObject({
    step: "checkout",
    total: 600,
    points: [
      [0, 500, 500],
      [1, 60, 60],
    ],
  })
  const slow = await ask(`runs=${a}&step=checkout&every=1`)
  expect(slow.body.series[0]).toMatchObject({ total: 90, points: [], points_unavailable: "not_stored" })
  expect((await ask(`runs=${a}&step=zzz`)).body.series[0]).toMatchObject({ total: null, unavailable: "not_in_run" })

  const small = await ask(`runs=${a}&every=0.5`)
  expect([small.status, small.body.error]).toMatchObject([400, { code: "every_too_small", min_every_s: 1 }])
  for (const query of [
    `runs=${Array.from({ length: 21 }, (_, i) => `run_${i}`).join(",")}`,
    "",
    `runs=${a}&metric=lag`,
    `runs=${a}&metric=requests&stat=p95`,
    `runs=${a}&every=soon`,
  ])
    expect((await ask(query)).status, query).toBe(400)

  const other = await issueKey(fake)
  const foreign = await ask(`runs=${a}`, other.key)
  const unknown = await ask(`runs=${a},run_unknown`)
  expect([foreign.status, foreign.body.error.code]).toEqual([404, "run_not_found"])
  expect([unknown.status, unknown.body.error]).toEqual([404, foreign.body.error])

  const METRICS_LIMIT = { limit: async () => ({ success: false }) }
  const limited = await ask(`runs=${a}`, key, { env: { ...env, METRICS_LIMIT } })
  expect([limited.status, limited.body.error.code]).toEqual([429, "rate_limited"])
})

it("ужатое названо, а не ноль; условная часть времени считается по точкам", () => {
  const { latency_hist: _hist, ...bare } = whole.timeline[0]!
  const cut = { ...whole, timeline: [bare], reduced: [{ what: "timeline_hist", level: -1 }] } as unknown as Summary
  const query = { metric: "latency", stat: "p95", every: 1 }
  expect(metricSeries(cut, query)).toMatchObject({ total: 88, points: [], points_unavailable: "reduced" })
  const full = whole as unknown as Summary
  expect(metricSeries(full, { metric: "errors", stat: "share", every: 0, from: 1 }).total).toBe(0.1)
  expect(metricSeries(full, { metric: "iterations", stat: "rate", every: 2 }).points).toEqual([[0, 7, 14]])
  expect(metricSeries(full, { ...query, stat: "p99.9", every: 0 }).total).toBeCloseTo(1000, -1)
})
