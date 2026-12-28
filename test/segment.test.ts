import { expect, it } from "vitest"
import { histogramOf } from "../shared/analysis/histogram"
import {
  axisPoints,
  readSegmentView,
  segmentDataOf,
  segmentOf,
  snap,
  writeSegmentView,
} from "../shared/analysis/segment"

const hist = (ms: number, n: number) => histogramOf([[ms * 1000, n]], 7)
const point = (i: number, ms: number, n: number) => ({
  t_s: i * 2,
  seconds: 2,
  sent: n,
  failed: i,
  in_flight: i,
  latency_hist: hist(ms, n),
  op_sent: [n - 10, 10],
  op_failed: [i, 0],
  op_p95_ms: [ms, ms * 2],
  metric_n: [i],
  metric_sum: [i * 3],
})
const summary = {
  requests: 1200,
  failed_rate: 0.005,
  latency_ms: { med: 11, p90: 12, p95: 13, p99: 14 },
  timeline: [point(0, 10, 900), point(1, 100, 100), point(2, 1000, 200)],
  timeline_series: { operations: ["home", "pay, now"], metrics: ["cart"] },
}
const data = segmentDataOf(summary)!
const all = { steps: [], p: [95], hide: [] }

it("отрезок во всю длину — числа сводки; часть — из суммы гистограмм точек", () => {
  const whole = segmentOf(data, { ...all, t: snap(data, 0, 99)! })!
  expect(whole).toMatchObject({ from: 0, to: 6, whole: true, requests: 1200, failed: 6, latency: [{ p: 95, ms: 13 }] })
  const part = segmentOf(data, { ...all, t: snap(data, 1, 3)! })!
  // 900 ответов по 10 мс и 100 по 100 мс: p85 вместе — 10, а среднее двух — 55.
  expect(part).toMatchObject({ from: 0, to: 4, step: 2, whole: false, requests: 1000, failed: 1, rate: 250 })
  expect(segmentOf(data, { ...all, p: [85], t: [0, 4] })!.latency[0]!.ms).toBeCloseTo(10, 0)
  expect(part.latency[0]!.ms).toBeCloseTo(100, -1)
  expect(part.steps).toEqual([
    { name: "home", requests: 980, failed: 1, worst: 100 },
    { name: "pay, now", requests: 20, failed: 0, worst: 200 },
  ])
  expect(segmentOf(data, { ...all, t: [0, 4], steps: ["pay, now"] })!.steps).toHaveLength(1)
})

it("ужатые гистограммы — нет времени, а не ноль", () => {
  const cut = segmentDataOf({ ...summary, timeline: summary.timeline.map(({ latency_hist: _hist, ...rest }) => rest) })!
  expect(segmentOf(cut, { ...all, t: [2, 4] })!.latency).toEqual([{ p: 95, ms: null }])
  expect(segmentDataOf({ ...summary, timeline: [] })).toBeUndefined()
})

it("вид в адресе читается обратно, а негодное отброшено", () => {
  const view = { t: [2, 6] as const, steps: ["pay, now"], p: [95, 99.9], hide: ["План, RPS"], axis2: "custom:cart" }
  const hash = writeSegmentView(view)
  expect(hash).toMatch(/^#t=2-6&steps=pay%2C%20now&p=95,99.9&hide=/u)
  expect(readSegmentView(hash, data)).toEqual(view)
  const odd = "#t=9-1x&steps=zzz,%E0%A4%A&p=0,abc&axis2=<b>&more=1&t"
  expect(readSegmentView(odd, data)).toEqual({ steps: [], p: [50, 95, 99], hide: [] })
  expect(readSegmentView("#t=700-900", data).t).toBeUndefined()
  expect(writeSegmentView(readSegmentView("", data))).toBe("")
})

it("вторая ось: любой ряд сводки", () => {
  expect(axisPoints(data, "custom:cart")).toEqual([
    [0, null],
    [2, 3],
    [4, 3],
  ])
  expect(axisPoints(data, "rps")[0]).toEqual([0, 450])
  expect(axisPoints(data, "p95")[1]![1]).toBeCloseTo(100, 0)
})
