// Графики отчёта: задержка против нагрузки, процентили по ступеням, распределение и кривая процентилей шага
// (report.distribution-charts, report.latency-vs-load). Чистый SVG, общий для кабинета и файла `--report`; колено и
// предел — из analyzeStaircase и lastHeldStage, своих выводов здесь нет.
import { boundOf, percentileName, type StopCondition } from "../../load-plan.js"
import { downscale, type Histogram, histogramQuantile, histogramTotal, subtractHistograms } from "../histogram.js"
import { escapeHtml } from "../note.js"
import { analyzeStaircase, lastHeldStage } from "../staircase.js"
import { stageDeliveredRate, stageElapsed, stageRan } from "../stages.js"
import { stageVerdicts, type SharedStageSummary, type SharedSummary } from "../verdict.js"

type Conditions = ReadonlyArray<StopCondition> | undefined
type Summary = Pick<SharedSummary, "stages" | "duration_s" | "operations" | "timeline"> & Partial<SharedSummary>

/** Меньше — кривой «задержка — нагрузка» нет. */
const MIN_STAGES = 3
/** Графики рисуются у стольких шагов, частые первыми: на 200 шагов страница иначе не открывается. */
export const STEP_CHARTS_MAX = 50
/** Конец оси процентилей. */
const TOP_QUANTILE = 0.9999
const QUANTILE_TICKS = [0, 0.5, 0.9, 0.99, 0.999, TOP_QUANTILE] as const
const BARS_MAX = 48
/** Точнее — ширину корзины не подписываем: она меньше 2 %. */
const FINE_SCALE = 6

const WIDTH = 640
const HEIGHT = 220
const LEFT = 68
const RIGHT = 24
const TOP = 18
const BOTTOM = 32
const FLOOR = HEIGHT - BOTTOM

type Scale = (value: number) => number
type Tick = Readonly<{ at: number; text: string; seconds?: number }>

const px = (value: number) => Number(value.toFixed(1))
const time = (ms: number) =>
  ms >= 1000 ? `${Number((ms / 1000).toFixed(2))} s` : `${Number(ms.toFixed(ms < 10 ? 1 : 0))} ms`
const number = (value: number) => String(value >= 10 ? Math.round(value) : Number(value.toFixed(2)))
const linear =
  (min: number, max: number, from: number, to: number): Scale =>
  (value) =>
    from + ((value - min) / (max - min || 1)) * (to - from)

/** 1, 2, 5 × 10ⁿ внутри [min, max]. */
function logTicks(min: number, max: number): number[] {
  const ticks: number[] = []
  for (let power = Math.floor(Math.log10(min)); 10 ** power <= max; power++)
    for (const base of [1, 2, 5])
      if (base * 10 ** power >= min && base * 10 ** power <= max) ticks.push(base * 10 ** power)
  const step = Math.ceil(ticks.length / 6)
  return ticks.filter((_, index) => index % step === 0)
}
/** Круглые деления от нуля, около пяти. */
function ticksTo(max: number): number[] {
  const raw = max / 5
  const power = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 5, 10].map((base) => base * power).find((candidate) => candidate >= raw)!
  return Array.from({ length: Math.ceil(max / step - 1e-9) + 1 }, (_, index) => Number((index * step).toPrecision(6)))
}

const text = (x: number, y: number, value: string, anchor: "start" | "middle" | "end", extra = "") =>
  `<text x="${px(x)}" y="${px(y)}" text-anchor="${anchor}"${extra}>${escapeHtml(value)}</text>`
const line = (x1: number, y1: number, x2: number, y2: number, name: string) =>
  `<line class="${name}" x1="${px(x1)}" y1="${px(y1)}" x2="${px(x2)}" y2="${px(y2)}"/>`
const path = (points: ReadonlyArray<readonly [number, number]>, name: string) =>
  points.length < 2
    ? ""
    : `<path class="${name}" d="${points.map(([x, y], index) => `${index === 0 ? "M" : "L"}${px(x)},${px(y)}`).join("")}"/>`

function chart(input: {
  readonly label: string
  readonly x: ReadonlyArray<Tick>
  readonly y: ReadonlyArray<Tick>
  readonly xName: string
  readonly yName: string
  readonly body: string
  readonly note?: string
}): string {
  const grid = input.y
    .map(({ at, text: value }) => line(LEFT, at, WIDTH - RIGHT, at, "grid") + text(LEFT - 6, at + 4, value, "end"))
    .join("")
  const below = input.x
    .map(({ at, text: value, seconds }) =>
      text(at, FLOOR + 14, value, "middle", seconds === undefined ? "" : ` data-at="${px(seconds)}"`),
    )
    .join("")
  return `<figure class="load-chart"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" aria-label="${escapeHtml(input.label)}">${grid}${line(LEFT, FLOOR, WIDTH - RIGHT, FLOOR, "axis")}${below}${text(WIDTH - RIGHT, HEIGHT - 4, input.xName, "end")}${text(LEFT, TOP - 7, input.yName, "start")}${input.body}</svg>${input.note === undefined ? "" : `<figcaption class="muted">${escapeHtml(input.note)}</figcaption>`}</figure>`
}

type Point = Readonly<{
  stage: SharedStageSummary
  rate: number
  value: number
  inFlight: number | undefined
  /** Разогрев или ступень, где план не довёз генератор: в кривую не входит. */
  aside: boolean
  outcome: string
}>

/** Порог времени ответа, по которому судят прогон; нет — p95 без линии. */
function latencyLimit(conditions: Conditions) {
  for (const condition of conditions ?? []) {
    const bound = boundOf(condition, "latency")
    if (
      bound !== undefined &&
      condition.workflows === undefined &&
      condition.operations === undefined &&
      condition.severity !== "warn"
    )
      return bound
  }
  return undefined
}

function loadPoints(summary: Summary, conditions: Conditions): Point[] {
  const stages = summary.stages ?? []
  const elapsed = stageElapsed(stages, summary.duration_s)
  const outcomes = new Map(stageVerdicts(summary, conditions).rows.map((row) => [row.stage, row.outcome]))
  const percentile = latencyLimit(conditions)?.percentile ?? 95
  let from = 0
  return stages.flatMap((stage, index) => {
    const seconds = elapsed[index]!
    const start = from
    from += stage.duration_s
    if (!stageRan(seconds) || stage.requests === 0) return []
    const during = (summary.timeline ?? []).filter(({ t_s }) => t_s >= start && t_s < start + seconds)
    const value =
      (stage.latency_hist === undefined ? undefined : histogramQuantile(stage.latency_hist, percentile / 100)) ??
      stage.latency_ms.p95
    const outcome = outcomes.get(stage) ?? "unmeasured"
    return [
      {
        stage,
        rate: stageDeliveredRate(stage, seconds),
        value,
        inFlight:
          during.length === 0
            ? undefined
            : during.reduce((sum, point) => sum + (point.in_flight_avg ?? point.in_flight), 0) / during.length,
        aside: stage.measure === false || outcome === "not_delivered",
        outcome,
      },
    ]
  })
}

/** «Задержка и нагрузка»: точка на ступень по росту темпа и итерации в полёте под ней. */
export function renderLatencyVsLoad(summary: Summary, conditions: Conditions): string {
  const stages = summary.stages ?? []
  if (stages.length < 2 || summary.search?.unit === "rooms") return ""
  // Поиск идёт не по возрастанию: порядок — по темпу.
  const points = loadPoints(summary, conditions).toSorted((a, b) => a.rate - b.rate)
  const title = "<h2>Response time and load</h2>\n"
  if (points.filter(({ aside }) => !aside).length < MIN_STAGES)
    return `${title}<p class="muted">No curve: it takes at least ${MIN_STAGES} stages that ran with the planned load, and this run has ${points.filter(({ aside }) => !aside).length}.</p>`
  const limit = latencyLimit(conditions)
  const metric = limit === undefined ? "p95" : percentileName(limit)
  const held = lastHeldStage(summary, conditions)
  const knee = summary.search === undefined ? analyzeStaircase(summary, conditions).knee?.at : undefined
  const rates = ticksTo(Math.max(...points.map(({ rate }) => rate), 1e-3))
  const x = linear(0, rates.at(-1)!, LEFT, WIDTH - RIGHT)
  const xTicks = rates.map((rate) => ({ at: x(rate), text: number(rate) }))
  const draw = (
    name: string,
    valueOf: (point: Point) => number | undefined,
    show: (value: number) => string,
    ceiling: number,
    extra: (y: Scale) => string,
    note?: string,
  ) => {
    const ticks = ticksTo(Math.max(ceiling, ...points.map((point) => valueOf(point) ?? 0), 1e-3))
    const y = linear(0, ticks.at(-1)!, FLOOR, TOP)
    const placed = points.flatMap((point) => {
      const value = valueOf(point)
      return value === undefined ? [] : [{ point, value, at: [x(point.rate), y(value)] as const }]
    })
    const dots = placed
      .map(
        ({ point, value, at }) =>
          `<circle class="${point.aside ? "aside" : point.outcome === "fail" ? "dot broke" : "dot"}" cx="${px(at[0])}" cy="${px(at[1])}" r="4"><title>${escapeHtml(`${point.stage.id}: ${number(point.rate)} it/s, ${show(value)}${point.stage.measure === false ? ", warm-up" : point.aside ? ", the generator did not deliver the load" : ""}`)}</title></circle>`,
      )
      .join("")
    const named = placed
      .flatMap(({ point, at }) => {
        const labels = [
          ...(point.stage === held ? [`held ${number(point.rate)}/s`] : []),
          ...(point.stage === knee ? ["knee"] : []),
        ]
        return labels.length === 0 ? [] : [text(at[0] - 7, at[1] - 7, labels.join(", "), "end", ' class="named"')]
      })
      .join("")
    return chart({
      label: `${name} by started iterations per second`,
      x: xTicks,
      y: ticks.map((value) => ({ at: y(value), text: show(value) })),
      xName: "started, it/s",
      yName: name,
      body:
        extra(y) +
        path(
          placed.filter(({ point }) => !point.aside).map(({ at }) => at),
          "curve",
        ) +
        dots +
        named,
      ...(note === undefined ? {} : { note }),
    })
  }
  const asides = points.some(({ aside }) => aside)
    ? "Hollow points are a warm-up or a stage the generator did not deliver; the line passes them by."
    : undefined
  return `${title}${draw(
    metric,
    ({ value }) => value,
    time,
    limit?.maxMs ?? 0,
    (y) =>
      limit === undefined
        ? ""
        : line(LEFT, y(limit.maxMs), WIDTH - RIGHT, y(limit.maxMs), "limit") +
          text(LEFT + 4, y(limit.maxMs) - 4, `limit ${time(limit.maxMs)}`, "start"),
    asides,
  )}${
    points.every(({ inFlight }) => inFlight === undefined)
      ? ""
      : draw(
          "iterations in flight",
          ({ inFlight }) => inFlight,
          number,
          0,
          () => "",
        )
  }`
}

/** Успехи и ошибки отдельно: у шагов и ступеней гистограмма ошибок есть, только если они были. */
const split = (row: { latency_hist?: Histogram | undefined; err_latency_hist?: Histogram | undefined }) => {
  const { latency_hist: all, err_latency_hist: errors } = row
  if (all === undefined || histogramTotal(all) === 0) return undefined
  return errors === undefined || histogramTotal(errors) === 0
    ? { ok: all, errors: undefined }
    : { ok: subtractHistograms(all, errors), errors }
}
type Split = NonNullable<ReturnType<typeof split>>
const rowsOf = ({ ok, errors }: Split) =>
  [
    { name: "successful", hist: ok, kind: "ok" },
    ...(errors === undefined ? [] : [{ name: "failed", hist: errors, kind: "failed" }]),
  ].filter(({ hist }) => histogramTotal(hist) > 0)

/** Границы времени, мс, с запасом до целых корзин. */
const rangeOf = (hists: ReadonlyArray<Histogram>): readonly [number, number] => {
  const edges = hists
    .filter(({ counts }) => counts.length > 0)
    .flatMap(({ scale, offset, counts }) => [
      2 ** (offset / 2 ** scale) / 1000,
      2 ** ((offset + counts.length) / 2 ** scale) / 1000,
    ])
  const min = Math.max(0.001, Math.min(...edges))
  const max = Math.max(...edges)
  // Уже трёхкратного — раздвигаем: на оси должно остаться хотя бы одно круглое деление.
  if (max / min >= 3) return [min, max]
  const middle = Math.sqrt(min * max)
  return [middle / 1.8, middle * 1.8]
}
const logScale = ([min, max]: readonly [number, number], from: number, to: number): Scale => {
  const at = linear(Math.log(min), Math.log(max), from, to)
  return (value) => at(Math.log(Math.min(max, Math.max(min, value))))
}
const widthNote = (hists: ReadonlyArray<Histogram>): string | undefined => {
  const scale = Math.min(...hists.map((hist) => hist.scale))
  return scale >= FINE_SCALE ? undefined : `Times are known to within ${((2 ** (2 ** -scale) - 1) * 100).toFixed(0)}%.`
}

/** Место процентиля: хвост — по логарифму доли ответов, что дольше. */
const tail = (q: number) => -Math.log10(1 - q)

/** Кривая процентилей. Кончается там, где выше неё не остаётся и двух ответов. */
function percentileCurve(name: string, parts: Split): string {
  const rows = rowsOf(parts)
  const y = logScale(rangeOf(rows.map(({ hist }) => hist)), FLOOR, TOP)
  const x = linear(0, tail(TOP_QUANTILE), LEFT, WIDTH - RIGHT)
  const curves = rows.map(({ hist, kind }) => {
    const total = histogramTotal(hist)
    const last = Math.min(TOP_QUANTILE, 1 - 1 / total)
    const quantiles = [
      ...Array.from({ length: 61 }, (_, index) => 1 - 10 ** -((index / 60) * tail(TOP_QUANTILE))),
      ...QUANTILE_TICKS,
    ].filter((q) => q < last || (q === last && total > 1 / (1 - TOP_QUANTILE)))
    return path(
      [...new Set(quantiles)]
        .toSorted((a, b) => a - b)
        .flatMap((q) => {
          const value = histogramQuantile(hist, q)
          return value === undefined ? [] : [[x(tail(q)), y(value)] as const]
        }),
      `curve ${kind}`,
    )
  })
  const [min, max] = rangeOf(rows.map(({ hist }) => hist))
  return chart({
    label: `Percentiles of ${name}`,
    x: QUANTILE_TICKS.map((q) => ({ at: x(tail(q)), text: q === 0 ? "0" : `p${Number((q * 100).toFixed(2))}` })),
    y: logTicks(min, max).map((value) => ({ at: y(value), text: time(value) })),
    xName: "",
    yName: "response time",
    body: curves.join(""),
  })
}

/** Распределение времени ответа: у успехов и ошибок своя высота, иначе редких ошибок не видно. */
function distribution(name: string, parts: Split): string {
  const rows = rowsOf(parts)
  const range = rangeOf(rows.map(({ hist }) => hist))
  const x = logScale(range, LEFT, WIDTH - RIGHT)
  const height = (FLOOR - TOP) / rows.length
  const body = rows
    .map(({ name: series, hist, kind }, index) => {
      let coarse = hist
      while (coarse.counts.length > BARS_MAX) coarse = downscale(coarse, coarse.scale - 1)
      const most = Math.max(1, ...coarse.counts)
      const floor = TOP + height * (index + 1)
      const width = 2 ** coarse.scale
      const bars = coarse.counts
        .map((count, at) => {
          if (count === 0) return ""
          const from = 2 ** ((coarse.offset + at) / width) / 1000
          const to = 2 ** ((coarse.offset + at + 1) / width) / 1000
          const tall = Math.max(1, (count / most) * (height - 16))
          return `<rect class="${kind}" x="${px(x(from))}" y="${px(floor - tall)}" width="${px(Math.max(1, x(to) - x(from) - 0.5))}" height="${px(tall)}"><title>${escapeHtml(`${time(from)}–${time(to)}: ${count}`)}</title></rect>`
        })
        .join("")
      return `${line(LEFT, floor, WIDTH - RIGHT, floor, "axis")}${bars}${text(LEFT - 6, floor - height / 2, series, "end")}${text(WIDTH - RIGHT, floor - height + 10, `${histogramTotal(hist)} answers`, "end")}`
    })
    .join("")
  return chart({
    label: `Distribution of ${name}`,
    x: logTicks(...range).map((value) => ({ at: x(value), text: time(value) })),
    y: [],
    xName: "",
    yName: "",
    body,
    ...(widthNote(rows.map(({ hist }) => hist)) === undefined
      ? {}
      : { note: widthNote(rows.map(({ hist }) => hist))! }),
  })
}

/** p50 и p99 успешных и p95 ошибок по ступеням: полка на ступень, ось — время прогона. */
function percentilesOverTime(summary: Summary): string {
  const stages = summary.stages ?? []
  const elapsed = stageElapsed(stages, summary.duration_s)
  let from = 0
  const rows = stages.flatMap((stage, index) => {
    const start = from
    from += stage.duration_s
    const parts = split(stage)
    return parts === undefined || !stageRan(elapsed[index]!) ? [] : [{ start, end: start + elapsed[index]!, parts }]
  })
  if (rows.length < 2) return ""
  const range = rangeOf(rows.flatMap(({ parts }) => rowsOf(parts).map(({ hist }) => hist)))
  const y = logScale(range, FLOOR, TOP)
  const until = rows.at(-1)!.end
  const x = linear(0, until, LEFT, WIDTH - RIGHT)
  const series = (q: number, histOf: (parts: Split) => Histogram | undefined, name: string) =>
    rows
      .map(({ start, end, parts }) => {
        const hist = histOf(parts)
        const value = hist === undefined ? undefined : histogramQuantile(hist, q)
        return value === undefined ? "" : line(x(start), y(value), x(end), y(value), name)
      })
      .join("")
  return `<h3>Percentiles over time</h3>${chart({
    label: "Percentiles by stage over time",
    x: ticksTo(until)
      .filter((seconds) => seconds <= until)
      .map((seconds) => ({ at: x(seconds), text: `${seconds} s`, seconds })),
    y: logTicks(...range).map((value) => ({ at: y(value), text: time(value) })),
    xName: "",
    yName: "response time",
    body:
      series(0.5, ({ ok }) => ok, "shelf ok") +
      series(0.99, ({ ok }) => ok, "shelf ok thin") +
      series(0.95, ({ errors }) => errors, "shelf failed"),
    note: `Successful answers: p50 thick, p99 thin.${rows.some(({ parts }) => parts.errors !== undefined) ? " Failed ones: p95, in red." : ""}`,
  })}`
}

/** Распределение прогона, ход процентилей и кривая каждого шага. */
export function renderDistributions(summary: Summary): string {
  const run = split(summary as { latency_hist?: Histogram; err_latency_hist?: Histogram })
  const steps = (summary.operations ?? [])
    .flatMap((row) => {
      const parts = split(row)
      return parts === undefined ? [] : [{ row, parts }]
    })
    .toSorted((a, b) => b.row.requests - a.row.requests)
  if (run === undefined && steps.length === 0) return ""
  const drawn = steps.slice(0, STEP_CHARTS_MAX)
  return `<section class="distributions"><h2>Distribution of response times</h2>
${run === undefined ? "" : distribution("the run", run) + percentileCurve("the run", run)}${percentilesOverTime(summary)}
${drawn
  .map(
    ({ row, parts }) =>
      `<article data-step="${escapeHtml(row.operation)}"><h3><code>${escapeHtml(row.operation)}</code></h3>${percentileCurve(row.operation, parts)}${distribution(row.operation, parts)}</article>`,
  )
  .join(
    "\n",
  )}${steps.length > drawn.length ? `<p class="muted">Charts are drawn for the ${drawn.length} steps with the most requests of ${steps.length}; the tables hold them all.</p>` : ""}</section>`
}

/** Стили графиков, сортировки и печати: в файл отчёта и на страницу анализа. */
export const LOAD_CHARTS_CSS = `.load-chart{margin:0 0 12px}.load-chart svg{display:block;width:100%;max-width:${WIDTH}px;height:auto;font-size:11px;fill:currentColor}
.load-chart .grid{stroke:currentColor;stroke-opacity:.12}.load-chart .axis{stroke:currentColor;stroke-opacity:.35}.load-chart .limit{stroke:var(--warning);stroke-dasharray:6 4}
.load-chart .curve{fill:none;stroke:var(--chart-2);stroke-width:2}.load-chart .curve.failed{stroke:var(--destructive)}.load-chart .dot{fill:var(--chart-2)}.load-chart .broke{fill:var(--destructive)}.load-chart .aside{fill:none;stroke:currentColor;stroke-opacity:.6}
.load-chart .named{font-weight:600}.load-chart rect.ok{fill:var(--chart-2)}.load-chart rect.failed{fill:var(--destructive)}.load-chart .shelf{stroke-width:3}.load-chart .shelf.ok{stroke:var(--chart-2)}.load-chart .shelf.thin{stroke-width:1.5}.load-chart .shelf.failed{stroke:var(--destructive)}
.report-tools{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;margin:12px 0}th[data-sort]{cursor:pointer}th[data-sort=up]::after{content:" ▲"}th[data-sort=down]::after{content:" ▼"}
@media print{table{font-size:9px;table-layout:auto}th,td{padding:2px 4px;white-space:normal;overflow-wrap:anywhere}thead{display:table-header-group}tr,.load-chart,article{break-inside:avoid}.table-scroll{overflow:visible}.report-tools input,.report-tools select{display:none}}`
