// Ряды прогона для чужой панели (`GET /v1/metrics`, `output.metrics-api`): число за весь прогон и точки по времени —
// только из сводки. Перцентиль шага времени берётся из суммы гистограмм; чего в сводке нет, то названо, а не ноль.
import { addHistograms, type Histogram, histogramQuantile, histogramTotal } from "./histogram"
import { LIMIT_TIMES, limitUnit, percentileShare } from "./limits"
import { measuredView } from "./measured"
import type { MetricCell, Summary, TimelinePoint } from "./summary"

export const METRICS_SCHEMA = "capacitylab.metrics/1"
export const METRIC_RUNS_MAX = 20
export const METRIC_POINTS_MAX = 5000

/** `reduced` — ужато при отправке; `not_stored` — сводка этого не хранит; `not_in_run` — такого имени в прогоне нет. */
export const UNAVAILABLE = ["reduced", "not_stored", "not_in_run"] as const
export type Unavailable = (typeof UNAVAILABLE)[number]

export type MetricQuery = Readonly<{
  metric: string
  stat: string
  step?: string
  workflow?: string
  stage?: string
  label?: Readonly<{ name: string; value: string }>
  from?: number
  to?: number
  /** Секунд в точке; 0 — только итог. */
  every: number
}>
/** Секунда от начала нагрузки, значение (`null` — ответов не было) и число ответов под ним. */
export type MetricPoint = readonly [at: number, value: number | null, n: number]
export type MetricSeries = Readonly<{
  points: ReadonlyArray<MetricPoint>
  total: number | null
  n: number
  /** Нет итога. */
  unavailable?: Unavailable
  /** Итог есть, а точек нет. */
  points_unavailable?: Unavailable
}>

const COUNTS: Readonly<Record<string, ReadonlyArray<string>>> = {
  requests: ["count", "rate"],
  iterations: ["count", "rate"],
  errors: ["count", "rate", "share"],
  unsent_slot: ["count", "rate", "share"],
  body_in: ["avg", "max", "sum", "rate"],
  body_out: ["avg", "max", "sum", "rate"],
}

/** Чем плоха пара метрики и статистики; те же имена, что у порога (3.18). */
export function metricRefusal({ metric, stat }: Pick<MetricQuery, "metric" | "stat">): string | undefined {
  if (metric.startsWith("custom:")) {
    if (percentileShare(stat) !== undefined || ["avg", "max", "min", "sum", "count", "rate", "share"].includes(stat))
      return undefined
    return "stat of a custom metric is p50, avg, min, max, sum, count, rate or share"
  }
  if (LIMIT_TIMES.has(metric))
    return percentileShare(stat) !== undefined || stat === "avg" || stat === "max"
      ? undefined
      : `stat of ${metric} is a percentile (p50, p99.9), avg or max`
  const stats = metric.startsWith("tally:") ? ["count", "rate"] : COUNTS[metric]
  if (stats === undefined)
    return `there is no metric "${metric}": ${[...Object.keys(COUNTS), ...LIMIT_TIMES].join(", ")}, tally:<name> or custom:<name>`
  return stats.includes(stat) ? undefined : `stat of ${metric} is ${stats.join(", ")}`
}

export const metricUnit = (query: Pick<MetricQuery, "metric" | "stat">, runs: ReadonlyArray<Summary | null>) =>
  limitUnit(query) ??
  runs.flatMap((run) => run?.custom ?? []).find(({ name }) => `custom:${name}` === query.metric)?.unit ??
  null

type Measure = Readonly<{ value: number | null; n: number }> | Unavailable
const r3 = (value: number) => Math.round(value * 1000) / 1000
const ratio = (part: number, whole: number) => (whole === 0 ? null : Math.round((part / whole) * 1e6) / 1e6)

/** Ужато — если движок сам сказал об этом; иначе сводка такого не хранит. */
const missing = (summary: Summary, ...what: ReadonlyArray<string>): Unavailable =>
  (summary.reduced ?? []).some((row) => what.includes(row.what)) ? "reduced" : "not_stored"

function counted(stat: string, count: number, whole: number, seconds: number): Measure {
  if (stat === "rate") return seconds > 0 ? { value: r3(count / seconds), n: count } : "not_stored"
  return { value: stat === "share" ? ratio(count, whole) : count, n: stat === "share" ? whole : count }
}

type Times = Readonly<Partial<Record<"avg" | "med" | "p90" | "p95" | "p99" | "max", number>>>
const READY: Readonly<Record<string, keyof Times>> = {
  avg: "avg",
  max: "max",
  p50: "med",
  p90: "p90",
  p95: "p95",
  p99: "p99",
}
/** Готовое число сводки, если оно есть: у панели и отчёта оно одно. Остальные перцентили — из гистограммы. */
function timed(stat: string, ready: Times | undefined, hist: Histogram | undefined, n: number, none: Unavailable) {
  if (n === 0) return { value: null, n }
  const name = READY[stat]
  const value = name === undefined ? undefined : ready?.[name]
  if (value !== undefined) return { value: r3(value), n }
  const share = percentileShare(stat)
  const found = hist === undefined || share === undefined ? undefined : histogramQuantile(hist, share)
  return found === undefined ? none : { value: r3(found), n }
}

/** Одна строка сводки, где лежат числа запросов: прогон, ступень, шаг или шаг в ступени. */
type Row = Readonly<{
  requests: number
  failed: number | undefined
  iterations?: number
  unsentSlot?: number
  planned?: number
  latency: Times | undefined
  hist: Histogram | undefined
  timing: Summary["timing_ms"]
  timingHist: Summary["timing_hist"]
  traffic: Readonly<{ body_in: number; body_out: number }> | undefined
  seconds: number
}>

const failedOf = (rate: number, requests: number) => Math.round(rate * requests)

function rowOf(summary: Summary, query: MetricQuery): Row | Unavailable {
  const view = measuredView(summary)
  const seconds = summary.measured?.seconds ?? view.requests / (view.rps_actual || Infinity)
  const stage = query.stage === undefined ? undefined : summary.stages?.find(({ id }) => id === query.stage)
  if (query.stage !== undefined && stage === undefined) return "not_in_run"
  if (query.step !== undefined && stage !== undefined) {
    const step = stage.steps?.find(({ operation }) => operation === query.step)
    if (step === undefined)
      return summary.operations?.some(({ operation }) => operation === query.step) === true
        ? missing(summary, "stage_rows", "minimal")
        : "not_in_run"
    return {
      requests: step.requests,
      failed: step.failed,
      latency: step.latency_ms,
      hist: step.latency_hist,
      timing: undefined,
      timingHist: undefined,
      traffic: step.traffic,
      seconds: stage.duration_s,
    }
  }
  if (query.step !== undefined) {
    const step = view.operations?.find(({ operation }) => operation === query.step)
    if (step === undefined) return "not_in_run"
    const failures = summary.failures?.find(({ operation }) => operation === query.step)
    return {
      requests: step.requests,
      // Строки провалов — за весь прогон: с исключёнными ступенями они о другом числе запросов.
      failed: summary.measured === undefined ? (failures?.failed ?? 0) : undefined,
      latency: step.latency_ms,
      hist: step.latency_hist,
      timing: step.timing_ms,
      timingHist: step.timing_hist,
      traffic: step.traffic,
      seconds,
    }
  }
  if (stage !== undefined)
    return {
      requests: stage.requests,
      failed: failedOf(stage.failed_rate, stage.requests),
      iterations: stage.business_operations,
      ...(stage.unsent_slot === undefined ? {} : { unsentSlot: stage.unsent_slot }),
      ...(stage.planned === undefined ? {} : { planned: stage.planned }),
      latency: stage.latency_ms,
      hist: stage.latency_hist,
      timing: stage.timing_ms,
      timingHist: stage.timing_hist,
      traffic: stage.traffic,
      seconds: stage.duration_s,
    }
  return {
    requests: view.requests,
    failed: failedOf(view.failed_rate, view.requests),
    ...(summary.measured === undefined && summary.business_operations !== undefined
      ? { iterations: summary.business_operations }
      : {}),
    unsentSlot: summary.unsent_slot,
    ...(summary.planned === undefined ? {} : { planned: summary.planned }),
    latency: view.latency_ms,
    hist: view.latency_hist,
    timing: summary.measured === undefined ? summary.timing_ms : undefined,
    timingHist: summary.measured === undefined ? summary.timing_hist : undefined,
    traffic: summary.measured === undefined ? summary.traffic : undefined,
    seconds,
  }
}

const PHASES = ["blocked", "dns", "connect", "tls", "send", "wait", "receive"] as const
type Phase = (typeof PHASES)[number]
const isPhase = (metric: string): metric is Phase => PHASES.some((phase) => phase === metric)

function measureRow(summary: Summary, { metric, stat }: MetricQuery, row: Row): Measure {
  switch (metric) {
    case "requests":
      return counted(stat, row.requests, row.requests, row.seconds)
    case "errors":
      return row.failed === undefined ? "not_stored" : counted(stat, row.failed, row.requests, row.seconds)
    case "iterations":
      return row.iterations === undefined ? "not_stored" : counted(stat, row.iterations, row.iterations, row.seconds)
    case "unsent_slot":
      if (row.unsentSlot === undefined || (stat === "share" && row.planned === undefined)) return "not_stored"
      return counted(stat, row.unsentSlot, row.planned ?? 0, row.seconds)
    case "body_in":
    case "body_out": {
      const bytes = row.traffic?.[metric]
      if (bytes === undefined || stat === "max") return "not_stored"
      if (stat === "avg") return { value: row.requests === 0 ? null : r3(bytes / row.requests), n: row.requests }
      return { value: stat === "sum" ? bytes : r3(bytes / row.seconds), n: row.requests }
    }
    case "latency":
      return timed(
        stat,
        row.latency,
        row.hist,
        row.requests,
        missing(summary, "run_hist", "stage_hist", "stage_step_hist", "stage_rows", "minimal"),
      )
    default: {
      if (!isPhase(metric)) return "not_stored"
      const phase = row.timing?.[metric]
      if (phase === undefined) return row.timing === undefined ? "not_stored" : { value: null, n: 0 }
      const hist = metric === "dns" || metric === "connect" || metric === "tls" ? undefined : row.timingHist?.[metric]
      const n = hist === undefined ? row.requests : histogramTotal(hist)
      return timed(stat, phase, hist, n, missing(summary, "timing_hist", "minimal"))
    }
  }
}

function measureCell(cell: MetricCell, stat: string, seconds: number, none: Unavailable): Measure {
  const n = cell.count
  if (stat === "count") return { value: n, n }
  if (stat === "rate") return seconds > 0 ? { value: r3(n / seconds), n } : "not_stored"
  if (n === 0) return { value: null, n }
  if (stat === "share") return cell.true === undefined ? "not_stored" : { value: ratio(cell.true, n), n }
  if (stat === "sum" || stat === "avg")
    return cell.sum === undefined ? "not_stored" : { value: r3(stat === "sum" ? cell.sum : cell.sum / n), n }
  if (stat === "min" || stat === "max") return cell[stat] === undefined ? "not_stored" : { value: cell[stat], n }
  const ready = stat === "p50" || stat === "p95" || stat === "p99" ? cell[stat] : undefined
  if (ready !== undefined) return { value: ready, n }
  // Гистограмма держит тысячные доли значения, `histogramQuantile` делит их на 1000.
  const found = cell.hist === undefined ? undefined : histogramQuantile(cell.hist, percentileShare(stat) ?? 0)
  return found === undefined ? none : { value: r3(found), n }
}

function measureLabel(summary: Summary, query: MetricQuery, label: { name: string; value: string }): Measure {
  if (query.stage !== undefined || query.workflow !== undefined) return "not_stored"
  const own = query.metric.startsWith("custom:")
  const of = own ? query.metric.slice("custom:".length) : query.step
  const sets = (summary.labels ?? []).filter(
    (set) => set.kind === (own ? "metric" : "step") && (of === undefined || set.of === of),
  )
  const rows = sets.flatMap((set) => {
    const at = set.names.indexOf(label.name)
    return at < 0 ? [] : set.rows.filter(({ v }) => v[at] === label.value)
  })
  if (rows.length === 0)
    return sets.some(({ folded }) => folded !== undefined) ? missing(summary, "labels") : "not_in_run"
  const requests = rows.reduce((sum, row) => sum + row.requests, 0)
  const only = rows.length === 1 ? rows[0] : undefined
  if (own) return only?.value === undefined ? "not_stored" : measureCell(only.value, query.stat, 0, "not_stored")
  if (query.metric === "requests" || query.metric === "errors") {
    const failed = rows.reduce((sum, row) => sum + row.failed, 0)
    return counted(query.stat, query.metric === "requests" ? requests : failed, requests, 0)
  }
  if (query.metric !== "latency") return "not_stored"
  const hists = rows.flatMap(({ hist }) => (hist === undefined ? [] : [hist]))
  const ready =
    only === undefined ? undefined : { med: only.p50_ms, p95: only.p95_ms, p99: only.p99_ms, max: only.max_ms }
  const hist = hists.length === rows.length ? addHistograms(hists) : undefined
  return timed(query.stat, ready, hist, requests, missing(summary, "labels_hist", "minimal"))
}

function measureTotal(summary: Summary, query: MetricQuery): Measure {
  if (query.label !== undefined) return measureLabel(summary, query, query.label)
  if (query.metric.startsWith("custom:")) {
    const own = summary.custom?.find(({ name }) => `custom:${name}` === query.metric)
    if (own === undefined) return "not_in_run"
    if (query.step !== undefined || query.workflow !== undefined) return "not_stored"
    const row = rowOf(summary, query)
    if (typeof row === "string") return row
    const cell = query.stage === undefined ? own.value : own.stages?.find(({ stage }) => stage === query.stage)?.value
    if (cell === undefined) return missing(summary, "custom_stages", "minimal")
    return measureCell(cell, query.stat, row.seconds, missing(summary, "custom_hist", "minimal"))
  }
  const workflows = measuredView(summary).workflows
  if (query.workflow !== undefined) {
    const flow = workflows?.find(({ workflow }) => workflow === query.workflow)
    if (flow === undefined) return "not_in_run"
    if (query.stage !== undefined || query.step !== undefined) return "not_stored"
    if (query.metric === "iteration")
      return timed(
        query.stat,
        flow.duration_ms,
        flow.duration_hist,
        flow.iterations,
        missing(summary, "workflow_hist", "minimal"),
      )
    const row = rowOf(summary, query)
    if (query.metric !== "iterations" || typeof row === "string") return "not_stored"
    return counted(query.stat, flow.iterations, flow.iterations, row.seconds)
  }
  if (query.metric === "iteration") {
    if (query.stage !== undefined || query.step !== undefined || workflows === undefined) return "not_stored"
    const only = workflows.length === 1 ? workflows[0] : undefined
    const hists = workflows.flatMap(({ duration_hist: hist }) => (hist === undefined ? [] : [hist]))
    const hist = hists.length === workflows.length ? addHistograms(hists) : undefined
    const n = workflows.reduce((sum, { iterations }) => sum + iterations, 0)
    return timed(query.stat, only?.duration_ms, hist, n, missing(summary, "workflow_hist", "minimal"))
  }
  const row = rowOf(summary, query)
  return typeof row === "string" ? row : measureRow(summary, query, row)
}

/** Несколько точек сводки как одна. */
function measurePoints(summary: Summary, query: MetricQuery, points: ReadonlyArray<TimelinePoint>): Measure {
  const { metric, stat } = query
  const series = summary.timeline_series
  const sum = (read: (point: TimelinePoint) => number | undefined) =>
    points.reduce((all, point) => all + (read(point) ?? 0), 0)
  const seconds = sum((point) => point.seconds)
  const noSeries = missing(summary, "series", "minimal")
  if (query.label !== undefined) return "not_stored"
  if (metric.startsWith("custom:")) {
    if (query.step !== undefined || query.workflow !== undefined) return "not_stored"
    const at = (series?.metrics ?? []).indexOf(metric.slice("custom:".length))
    if (at < 0) return missing(summary, "custom_points", "series", "minimal")
    const kind = summary.custom?.find(({ name }) => `custom:${name}` === metric)?.kind
    const n = sum((point) => point.metric_n?.[at])
    const all = sum((point) => point.metric_sum?.[at])
    if (stat === "count" || stat === "rate") return counted(stat, n, n, seconds)
    if (stat === "sum" || stat === "avg") return { value: stat === "sum" ? r3(all) : n === 0 ? null : r3(all / n), n }
    return stat === "share" && kind === "rate" ? { value: ratio(all, n), n } : "not_stored"
  }
  if (query.workflow !== undefined) {
    if (metric !== "iterations" || query.step !== undefined) return "not_stored"
    const at = series?.workflows.indexOf(query.workflow) ?? -1
    if (at < 0) return noSeries
    const n = sum((point) => point.tx?.[at])
    return counted(stat, n, n, seconds)
  }
  if (metric === "iterations") {
    if (query.step !== undefined) return "not_stored"
    if (points.some((point) => point.tx_total === undefined)) return noSeries
    const n = sum((point) => point.tx_total)
    return counted(stat, n, n, seconds)
  }
  if (metric === "requests" || metric === "errors") {
    const at = query.step === undefined ? undefined : (series?.operations.indexOf(query.step) ?? -1)
    if (at !== undefined && at < 0) return noSeries
    const sent = sum((point) => (at === undefined ? point.sent : point.op_sent?.[at]))
    const failed = sum((point) => (at === undefined ? point.failed : point.op_failed?.[at]))
    return counted(stat, metric === "requests" ? sent : failed, sent, seconds)
  }
  // Время по шагу и секунде есть только в файле подробностей, а он остаётся у того, кто запускал.
  if (metric !== "latency" || query.step !== undefined || percentileShare(stat) === undefined) return "not_stored"
  const busy = points.filter(({ sent }) => sent > 0)
  const hists = busy.flatMap(({ latency_hist: hist }) => (hist === undefined ? [] : [hist]))
  if (hists.length < busy.length) return missing(summary, "timeline_hist", "minimal")
  const hist = addHistograms(hists)
  return timed(stat, undefined, hist, hist === undefined ? 0 : histogramTotal(hist), "not_stored")
}

/** Где на оси лежит ступень: со своим расписанием — `start_s`, остальные идут подряд. */
function stageSpan(summary: Summary, id: string): readonly [from: number, to: number] | undefined {
  let at = 0
  for (const stage of summary.stages ?? []) {
    const from = stage.start_s ?? at
    if (stage.id === id) return [from, from + stage.duration_s]
    if (stage.workflow === undefined) at = from + stage.duration_s
  }
  return undefined
}

/** Самый мелкий шаг времени прогона, секунд; без ряда — `undefined`. */
export const storedStep = (summary: Summary): number | undefined =>
  summary.timeline === undefined || summary.timeline.length === 0
    ? undefined
    : Math.max(...summary.timeline.slice(0, -1).map(({ seconds }) => seconds), 1)

export function metricSeries(summary: Summary, query: MetricQuery): MetricSeries {
  const span = query.stage === undefined ? undefined : stageSpan(summary, query.stage)
  const from = Math.max(span?.[0] ?? 0, query.from ?? 0)
  const to = Math.min(span?.[1] ?? Infinity, query.to ?? Infinity)
  const points = (summary.timeline ?? []).filter(({ t_s: at }) => at >= from && at < to)
  const cut = query.from !== undefined || query.to !== undefined
  // Без ряда по времени отрезка не вырезать.
  const total =
    cut && points.length === 0
      ? (summary.timeline ?? []).length === 0
        ? missing(summary, "timeline", "minimal")
        : { value: null, n: 0 }
      : cut
        ? measurePoints(summary, query, points)
        : measureTotal(summary, query)
  const head =
    typeof total === "string" ? { total: null, n: 0, unavailable: total } : { total: total.value, n: total.n }
  if (query.every === 0 || head.unavailable === "not_in_run") return { points: [], ...head }
  if (points.length === 0 && !cut)
    return { points: [], ...head, points_unavailable: missing(summary, "timeline", "minimal") }
  const bins = Map.groupBy(points, ({ t_s: at }) => Math.floor(at / query.every))
  const out: MetricPoint[] = []
  for (const [, inside] of [...bins].sort(([a], [b]) => a - b)) {
    const one = measurePoints(summary, query, inside)
    if (typeof one === "string") return { points: [], ...head, points_unavailable: one }
    out.push([inside[0]!.t_s, one.value, one.n])
  }
  return { points: out, ...head }
}
