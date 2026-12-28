// Показатели серверов в отчёте (metrics.server-side): медианы по ступеням, ход вместе с p95 и графики. Чистый текст и
// SVG, общие для кабинета, файла `--report` и CLI.
import { SERVER_METRICS_REASONS, type ServerMetrics, type ServerSeries } from "../server-metrics.js"
import { histogramQuantile } from "../histogram.js"
import { escapeHtml } from "../note.js"
import { stageElapsed } from "../stages.js"
import type { SharedSummary } from "../verdict.js"

type Load = Pick<SharedSummary, "stages" | "duration_s"> & Partial<Pick<SharedSummary, "timeline">>
/** Начало нагрузки по часам сервиса, мс. */
export type LoadAxis = { readonly startedMs: number; readonly load: Load }

/** Меньше точек — связь случайна. */
const PAIRS_MIN = 30
const RHO_SHOWN = 0.7
const STAGES_SHOWN = 12

const median = (values: readonly number[]): number | undefined => {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const half = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2
}

/** Точки ряда в секундах от начала нагрузки. */
const pointsOf = (metrics: ServerMetrics, series: ServerSeries, startedMs: number) => {
  const from = (Date.parse(metrics.from) - startedMs) / 1000
  return series.points.flatMap((value, index) => (value === null ? [] : [{ t: from + index * metrics.step_s, value }]))
}

export const seriesLabel = ({ name, labels }: Pick<ServerSeries, "name" | "labels">): string => {
  const own = Object.entries(labels).filter(([key]) => key !== "__name__")
  return own.length === 0 ? name : `${name}{${own.map(([key, value]) => `${key}="${value}"`).join(", ")}}`
}

export function unitText(value: number, unit: ServerSeries["unit"]): string {
  if (unit === "bytes") {
    const power = value === 0 ? 0 : Math.min(4, Math.max(0, Math.floor(Math.log2(Math.abs(value)) / 10)))
    return `${Number((value / 1024 ** power).toPrecision(3))} ${["B", "KiB", "MiB", "GiB", "TiB"][power]}`
  }
  const digits = Math.abs(value) >= 1000 ? Math.round(value) : Number(value.toPrecision(3))
  return unit === "percent" ? `${digits}%` : unit === "seconds" ? `${digits} s` : String(digits)
}

const stagesOf = ({ stages = [], duration_s }: Load) => {
  const elapsed = stageElapsed(stages, duration_s)
  let from = 0
  return stages.flatMap((stage, index) => {
    const start = from
    from += stage.duration_s
    return elapsed[index]! > 0 ? [{ stage, start, end: start + elapsed[index]! }] : []
  })
}

/** Медиана ряда на каждой пройденной ступени; ступеней нет — на всём прогоне. */
export function stageMedians(metrics: ServerMetrics, series: ServerSeries, { startedMs, load }: LoadAxis) {
  const points = pointsOf(metrics, series, startedMs)
  const spans = stagesOf(load)
  const whole = [
    { stage: { id: "run", target_rps: undefined }, start: 0, end: load.duration_s ?? Number.POSITIVE_INFINITY },
  ]
  return (spans.length === 0 ? whole : spans).flatMap(({ stage, start, end }) => {
    const value = median(points.filter(({ t }) => t >= start && t < end).map((point) => point.value))
    return value === undefined ? [] : [{ id: stage.id, rps: stage.target_rps, value }]
  })
}

/** Ранги с поровну поделёнными местами. */
function ranksOf(values: readonly number[]): number[] {
  const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value)
  const ranks = Array.from<number>({ length: values.length })
  for (let from = 0; from < order.length; ) {
    let to = from
    while (to < order.length && order[to]!.value === order[from]!.value) to++
    for (let k = from; k < to; k++) ranks[order[k]!.index] = (from + to - 1) / 2
    from = to
  }
  return ranks
}

/** Ранговая корреляция Спирмена; один из рядов стоит на месте — связи нет. */
export function rankCorrelation(a: readonly number[], b: readonly number[]): number | undefined {
  const [x, y] = [ranksOf(a), ranksOf(b)]
  const middle = (a.length - 1) / 2
  let [xy, xx, yy] = [0, 0, 0]
  for (const [index, rank] of x.entries()) {
    xy += (rank - middle) * (y[index]! - middle)
    xx += (rank - middle) ** 2
    yy += (y[index]! - middle) ** 2
  }
  return xx === 0 || yy === 0 ? undefined : xy / Math.sqrt(xx * yy)
}

/** Ход ряда против p95 прогона за те же секунды; мало точек — undefined. */
export function withLatency(metrics: ServerMetrics, series: ServerSeries, { startedMs, load }: LoadAxis) {
  const timeline = (load.timeline ?? []).flatMap(({ t_s, seconds, latency_hist, p99_ms, sent }) =>
    sent === 0
      ? []
      : [
          {
            from: t_s,
            to: t_s + seconds,
            p95: (latency_hist === undefined ? undefined : histogramQuantile(latency_hist, 0.95)) ?? p99_ms,
          },
        ],
  )
  const pairs = pointsOf(metrics, series, startedMs).flatMap(({ t, value }) => {
    const at = timeline.find(({ from, to }) => t >= from && t < to)
    return at === undefined ? [] : [[value, at.p95] as const]
  })
  if (pairs.length < PAIRS_MIN) return undefined
  const rho = rankCorrelation(
    pairs.map(([value]) => value),
    pairs.map(([, p95]) => p95),
  )
  return rho === undefined ? undefined : { rho: Number(rho.toFixed(2)), points: pairs.length }
}

/** «Росла вместе с p95» — не «причина». */
const togetherText = (seen: { readonly rho: number; readonly points: number } | undefined): string | undefined =>
  seen === undefined || Math.abs(seen.rho) < RHO_SHOWN
    ? undefined
    : `${seen.rho > 0 ? "rose" : "fell"} as p95 rose (rank correlation ${seen.rho} over ${seen.points} points; not a proof of the cause)`

/** Чего нет и почему, лишние ряды и чужие часы. */
export const serverMetricsNotes = (metrics: ServerMetrics): string[] => [
  ...metrics.missing.map(({ name, reason }) => `${name}: no data, ${SERVER_METRICS_REASONS[reason]} (${reason})`),
  ...Object.entries(metrics.more ?? {}).map(([name, count]) => `${name}: and ${count} more series`),
  ...(metrics.clock_skew_ms === undefined
    ? []
    : [
        `the clock of the metrics server is ${Math.abs(metrics.clock_skew_ms / 1000).toFixed(1)} s ${metrics.clock_skew_ms > 0 ? "ahead" : "behind"}: its series are shifted by that`,
      ]),
]

/** Строки вывода CLI. */
export function serverMetricsLines(metrics: ServerMetrics, axis: LoadAxis): string[] {
  const rows = metrics.series.map((series) => {
    const medians = stageMedians(metrics, series, axis)
    const shown = medians.slice(-STAGES_SHOWN).map(({ value }) => unitText(value, series.unit))
    const together = togetherText(withLatency(metrics, series, axis))
    return `  ${seriesLabel(series)}: ${shown.length === 0 ? "no points during the load" : `median ${shown.join(" → ")}`}${together === undefined ? "" : `; ${together}`}`
  })
  return ["Server metrics:", ...rows, ...serverMetricsNotes(metrics).map((note) => `  ${note}`)]
}

type ServerMetricChange = {
  readonly series: string
  readonly rps?: number | undefined
  readonly unit?: ServerSeries["unit"] | undefined
  readonly base: number
  readonly run: number
}

/** Медианы двух прогонов на ступенях с одной частотой. */
export function serverMetricChanges(
  base: { readonly metrics: ServerMetrics } & LoadAxis,
  run: { readonly metrics: ServerMetrics } & LoadAxis,
) {
  return run.metrics.series.flatMap((series) => {
    const label = seriesLabel(series)
    const old = base.metrics.series.find((one) => seriesLabel(one) === label)
    if (old === undefined) return []
    const before = stageMedians(base.metrics, old, base)
    return stageMedians(run.metrics, series, run).flatMap(({ rps, value }, index) => {
      const same = before[index]?.rps === rps ? before[index] : before.find((one) => one.rps === rps)
      return same === undefined
        ? []
        : [
            {
              series: label,
              ...(rps === undefined ? {} : { rps }),
              ...(series.unit === undefined ? {} : { unit: series.unit }),
              base: same.value,
              run: value,
            },
          ]
    })
  })
}

/** Строки `compare`: что было и что стало. */
export const serverChangeLines = (changes: readonly ServerMetricChange[]): string[] =>
  changes.length === 0
    ? []
    : [
        "Server metrics, medians at the same load:",
        ...changes.map(
          ({ series, rps, unit, base, run }) =>
            `  ${series}${rps === undefined ? "" : ` at ${rps} rps`}: ${unitText(base, unit)} → ${unitText(run, unit)}`,
        ),
      ]

const WIDTH = 640
const HEIGHT = 150
const LEFT = 68
const RIGHT = 12
const TOP = 10
const FLOOR = HEIGHT - 20
const px = (value: number) => Number(value.toFixed(1))

/** График запроса: до пяти рядов, границы ступеней — бледными чертами. */
function chart(
  metrics: ServerMetrics,
  name: string,
  group: readonly ServerSeries[],
  { startedMs, load }: LoadAxis,
): string {
  const lines = group.map((series) => pointsOf(metrics, series, startedMs))
  const all = lines.flat()
  if (all.length === 0) return ""
  const [x0, x1] = [Math.min(...all.map(({ t }) => t)), Math.max(...all.map(({ t }) => t))]
  const low = Math.min(0, ...all.map(({ value }) => value))
  const high = Math.max(...all.map(({ value }) => value))
  const x = (t: number) => px(LEFT + ((t - x0) / (x1 - x0 || 1)) * (WIDTH - LEFT - RIGHT))
  const y = (value: number) => px(FLOOR - ((value - low) / (high - low || 1)) * (FLOOR - TOP))
  const unit = group[0]!.unit
  const marks = stagesOf(load)
    .filter(({ start }) => start >= x0 && start <= x1)
    .map(({ start }) => `<line class="grid" x1="${x(start)}" y1="${TOP}" x2="${x(start)}" y2="${FLOOR}"/>`)
    .join("")
  const curves = lines
    .map((points, index) => {
      // Дальше двух шагов — разрыв: точек там не было.
      const d = points
        .map(
          ({ t, value }, k) => `${k === 0 || t - points[k - 1]!.t > 2 * metrics.step_s ? "M" : "L"}${x(t)},${y(value)}`,
        )
        .join("")
      return `<path class="curve" style="stroke:var(--chart-${(index % 5) + 1})" d="${d}"/>`
    })
    .join("")
  const label = (at: number, value: number) =>
    `<text x="${LEFT - 6}" y="${at + 4}" text-anchor="end">${escapeHtml(unitText(value, unit))}</text>`
  return `<figure class="load-chart"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" aria-label="${escapeHtml(name)}">${marks}<line class="axis" x1="${LEFT}" y1="${FLOOR}" x2="${WIDTH - RIGHT}" y2="${FLOOR}"/>${label(TOP, high)}${label(FLOOR, low)}<text x="${LEFT}" y="${HEIGHT - 4}" text-anchor="start">${Math.round(x0)} s</text><text x="${WIDTH - RIGHT}" y="${HEIGHT - 4}" text-anchor="end">${Math.round(x1)} s</text>${curves}</svg></figure>`
}

/** Раздел отчёта; по публичной ссылке метки рядов не показываются: в них бывают адреса внутри сети. */
export function renderServerMetrics(
  metrics: ServerMetrics | undefined,
  axis: LoadAxis,
  { shared = false } = {},
): string {
  if (metrics === undefined) return ""
  const groups = [...Map.groupBy(metrics.series, ({ name }) => name)]
  const rows = groups.map(([name, group]) => {
    const table = group
      .map((series, index) => {
        const medians = stageMedians(metrics, series, axis)
        const together = togetherText(withLatency(metrics, series, axis))
        const label = shared ? (group.length === 1 ? name : `${name} ${index + 1}`) : seriesLabel(series)
        return `<tr><td><span style="color:var(--chart-${(index % 5) + 1})">■</span> <code>${escapeHtml(label)}</code></td><td>${medians.map(({ value }) => escapeHtml(unitText(value, series.unit))).join(" → ")}</td><td>${escapeHtml(together ?? "")}</td></tr>`
      })
      .join("")
    return `${chart(metrics, name, group, axis)}<table><tr><th>${escapeHtml(name)}</th><th>Median by stage</th><th>With p95</th></tr>${table}</table>`
  })
  const notes = serverMetricsNotes(metrics)
  return `<h2>Server metrics</h2>${rows.join("")}${notes.length === 0 ? "" : `<ul class="muted">${notes.map((note) => `<li>${escapeHtml(note)}</li>`).join("")}</ul>`}`
}
