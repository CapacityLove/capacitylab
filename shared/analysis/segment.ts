// Отрезок прогона (`report.interactive`): вид хранится в адресе после `#`, числа — из точек сводки, которые он задел.
// Перцентиль — только из суммы гистограмм точек. Модуль общий у сервера и public/charts.js: без схем и Effect.
import { addHistograms, type Histogram, histogramQuantile } from "./histogram"

type Point = Readonly<{
  t_s: number
  seconds: number
  sent: number
  failed: number
  in_flight: number
  latency_hist?: Histogram
  op_sent?: ReadonlyArray<number>
  op_failed?: ReadonlyArray<number>
  op_p95_ms?: ReadonlyArray<number>
  metric_n?: ReadonlyArray<number>
  metric_sum?: ReadonlyArray<number>
}>
type Source = Readonly<{
  requests: number
  failed_rate: number
  latency_ms: Readonly<{ med: number; p90: number; p95: number; p99: number }>
  timeline?: ReadonlyArray<Point>
  timeline_series?: Readonly<{ operations: ReadonlyArray<string>; metrics?: ReadonlyArray<string> }>
}>

/** Точки сводки для страницы; имена короткие: их до 300. */
export type SegmentData = Readonly<{
  points: ReadonlyArray<
    Readonly<{
      t: number
      s: number
      n: number
      f: number
      q: number
      h?: Histogram
      /** Запросы, провалы и p95 по шагам. */
      o?: Readonly<{ n: ReadonlyArray<number>; f: ReadonlyArray<number>; p: ReadonlyArray<number> }>
      /** Средние своих метрик. */
      m?: ReadonlyArray<number | null>
    }>
  >
  steps: ReadonlyArray<string>
  metrics: ReadonlyArray<string>
  /** Весь прогон — числа сводки, а не их пересчёт. */
  whole: Readonly<{ requests: number; failed: number; latency: Readonly<Record<string, number>> }>
}>

export function segmentDataOf(
  summary: Source | null | undefined,
  nameOf: (operation: string) => string = (operation) => operation,
): SegmentData | undefined {
  const { timeline = [], timeline_series: series } = summary ?? {}
  if (summary == null || timeline.length < 2) return undefined
  const { med, p90, p95, p99 } = summary.latency_ms
  return {
    steps: (series?.operations ?? []).map(nameOf),
    metrics: series?.metrics ?? [],
    whole: {
      requests: summary.requests,
      failed: Math.round(summary.requests * summary.failed_rate),
      latency: { 50: med, 90: p90, 95: p95, 99: p99 },
    },
    points: timeline.map((point) => ({
      t: point.t_s,
      s: point.seconds,
      n: point.sent,
      f: point.failed,
      q: point.in_flight,
      ...(point.latency_hist === undefined ? {} : { h: point.latency_hist }),
      ...(point.op_sent === undefined
        ? {}
        : { o: { n: point.op_sent, f: point.op_failed ?? [], p: point.op_p95_ms ?? [] } }),
      ...(point.metric_n === undefined
        ? {}
        : {
            m: point.metric_n.map((n, i) =>
              n === 0 ? null : Math.round(((point.metric_sum?.[i] ?? 0) / n) * 1000) / 1000,
            ),
          }),
    })),
  }
}

export const SEGMENT_AXES = ["rps", "errors", "p50", "p95", "p99", "in_flight"] as const
export type SegmentView = Readonly<{
  t?: readonly [from: number, to: number]
  steps: ReadonlyArray<string>
  p: ReadonlyArray<number>
  /** Скрытые ряды графиков. */
  hide: ReadonlyArray<string>
  axis2?: string
}>
export const DEFAULT_PERCENTILES = [50, 95, 99]

export const segmentAxes = (data: SegmentData): string[] => [
  ...SEGMENT_AXES,
  ...data.metrics.map((name) => `custom:${name}`),
]

/** Список перцентилей из текста; негодные отброшены. */
export const percentilesOf = (text: string): number[] =>
  [...new Set(text.split(",").map((part) => (/^\s*\d{1,2}(\.\d{1,2})?\s*$/u.test(part) ? Number(part) : 0)))]
    .filter((p) => p >= 1)
    .slice(0, 8)

/** Вид из `#…`: незнакомое и неверное отброшено. */
export function readSegmentView(hash: string, data: SegmentData): SegmentView {
  const fields = new Map(
    hash
      .replace(/^#/u, "")
      .split("&")
      .map((pair) => [pair.split("=")[0]!, pair.slice(pair.indexOf("=") + 1)] as const),
  )
  const list = (name: string) =>
    (fields.get(name) ?? "").split(",").flatMap((part) => {
      try {
        return part === "" ? [] : [decodeURIComponent(part)]
      } catch {
        return []
      }
    })
  const span = /^(\d{1,7}(?:\.\d{1,3})?)-(\d{1,7}(?:\.\d{1,3})?)$/u.exec(fields.get("t") ?? "")
  const t = span === null ? undefined : snap(data, Number(span[1]), Number(span[2]))
  const p = percentilesOf(fields.get("p") ?? "")
  const axis2 = list("axis2")[0]
  return {
    ...(t === undefined ? {} : { t }),
    steps: list("steps").filter((name) => data.steps.includes(name)),
    p: p.length === 0 ? DEFAULT_PERCENTILES : p,
    hide: list("hide").slice(0, 200),
    ...(axis2 !== undefined && segmentAxes(data).includes(axis2) ? { axis2 } : {}),
  }
}

/** Вид в `#…`; вид по умолчанию — пустая строка. */
export function writeSegmentView(view: SegmentView): string {
  const list = (values: ReadonlyArray<string>) => values.map(encodeURIComponent).join(",")
  const pairs = [
    view.t === undefined ? "" : `t=${view.t[0]}-${view.t[1]}`,
    view.steps.length === 0 ? "" : `steps=${list(view.steps)}`,
    view.p.join() === DEFAULT_PERCENTILES.join() ? "" : `p=${view.p.join(",")}`,
    view.hide.length === 0 ? "" : `hide=${list(view.hide)}`,
    view.axis2 === undefined ? "" : `axis2=${encodeURIComponent(view.axis2)}`,
  ].filter((pair) => pair !== "")
  return pairs.length === 0 ? "" : `#${pairs.join("&")}`
}

/** Отрезок по границам точек, которых он коснулся; мимо прогона — `undefined`. */
export function snap(data: SegmentData, a: number, b: number): readonly [number, number] | undefined {
  const [from, to] = a <= b ? [a, b] : [b, a]
  const inside = data.points.filter(({ t, s }) => t < to && t + s > from)
  if (from === to || inside.length === 0) return undefined
  return [inside[0]!.t, inside.at(-1)!.t + inside.at(-1)!.s]
}

export type Segment = Readonly<{
  from: number
  to: number
  /** Самая широкая точка отрезка, секунд. */
  step: number
  whole: boolean
  requests: number
  failed: number
  rate: number
  /** `null` — ответов не было или гистограммы точек ужаты. */
  latency: ReadonlyArray<Readonly<{ p: number; ms: number | null }>>
  /** `worst` — наибольший p95 точки: перцентилей шага за отрезок сводка не хранит. */
  steps: ReadonlyArray<Readonly<{ name: string; requests: number; failed: number; worst: number | null }>>
}>

export function segmentOf(data: SegmentData, view: SegmentView): Segment | undefined {
  if (view.t === undefined) return undefined
  const [from, to] = view.t
  const points = data.points.filter(({ t }) => t >= from && t < to)
  if (points.length === 0) return undefined
  const whole = points.length === data.points.length
  const sum = (read: (point: SegmentData["points"][number]) => number | undefined) =>
    points.reduce((all, point) => all + (read(point) ?? 0), 0)
  const requests = whole ? data.whole.requests : sum(({ n }) => n)
  const busy = points.filter(({ n }) => n > 0)
  const hists = busy.flatMap(({ h }) => (h === undefined ? [] : [h]))
  const hist = hists.length === busy.length ? addHistograms(hists) : undefined
  return {
    from,
    to,
    step: Math.max(...points.map(({ s }) => s)),
    whole,
    requests,
    failed: whole ? data.whole.failed : sum(({ f }) => f),
    rate: requests / (to - from),
    latency: view.p.map((p) => ({
      p,
      ms:
        (whole ? data.whole.latency[String(p)] : undefined) ??
        (hist === undefined ? null : (histogramQuantile(hist, p / 100) ?? null)),
    })),
    steps: data.steps.flatMap((name, i) => {
      if (view.steps.length > 0 && !view.steps.includes(name)) return []
      const sent = sum(({ o }) => o?.n[i])
      return [
        {
          name,
          requests: sent,
          failed: sum(({ o }) => o?.f[i]),
          worst: sent === 0 ? null : Math.max(...points.map(({ o }) => ((o?.n[i] ?? 0) > 0 ? (o?.p[i] ?? 0) : 0))),
        },
      ]
    }),
  }
}

/** Ряд второй оси. */
export function axisPoints(data: SegmentData, axis: string): Array<readonly [number, number | null]> {
  const own = axis.startsWith("custom:") ? data.metrics.indexOf(axis.slice("custom:".length)) : -1
  return data.points.map((point) => {
    const { t, s, n, f, q, h, m } = point
    if (own >= 0) return [t, m?.[own] ?? null]
    if (axis === "rps") return [t, s > 0 ? n / s : null]
    if (axis === "errors") return [t, n > 0 ? (f / n) * 100 : null]
    if (axis === "in_flight") return [t, q]
    return [t, h === undefined ? null : (histogramQuantile(h, Number(axis.slice(1)) / 100) ?? null)]
  })
}
