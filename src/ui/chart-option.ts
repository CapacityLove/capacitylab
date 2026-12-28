// Графики на Apache ECharts: данные графика (`ChartSpec`) и построение option. Один модуль на сервере (SSR SVG,
// src/ui/echart.tsx) и в браузере (public/charts.js из src/client/charts.ts): сервер отдаёт данные всех
// вариантов вида один раз, клиент выбирает вариант по виду из адреса и рисует его через setOption.
import type { EChartsCoreOption } from "echarts/core"
import type { SegmentData } from "../../shared/analysis/segment"

/** Точка графика по времени: секунда от начала нагрузки и значение; null — разрыв линии. */
export type XY = readonly [number, number | null]

export type TimeSeries = {
  readonly name: string
  readonly color?: string
  readonly data: ReadonlyArray<XY>
  /** plan — пунктир, total — жирная линия цвета текста, layer — слой стопки «Нагрузки», muted — бледнее. */
  readonly role?: "plan" | "total" | "layer" | "muted"
  readonly step?: boolean
  readonly area?: boolean
  /** Вторая ось Y. */
  readonly axis?: 1
}

export type TimeSpec = {
  readonly type: "time"
  /** Подписи осей Y: одна или две. */
  readonly y: readonly [string] | readonly [string, string]
  readonly series: ReadonlyArray<TimeSeries>
  /** Конец оси времени (секунда), общий у графиков страницы. */
  readonly until?: number
  /** Границы ступеней: вертикаль с подписью. */
  readonly marks?: ReadonlyArray<{ readonly t: number; readonly label: string }>
  /** Заливка отрезков (недобор ступени). */
  readonly shade?: ReadonlyArray<{ readonly from: number; readonly to: number; readonly label: string }>
}

/** По ступеням: столбцы (`bars`) или линии; одна ступень с линиями — горизонтальные полосы. */
export type StageSpec = {
  readonly type: "stages"
  readonly categories: ReadonlyArray<string>
  readonly y: string
  readonly bars?: ReadonlyArray<number>
  readonly series?: ReadonlyArray<{
    readonly name: string
    readonly color?: string
    readonly muted?: boolean
    readonly values: ReadonlyArray<number | null>
  }>
}

export type ChartSpec = TimeSpec | StageSpec

/** Вариант графика и параметры вида, при которых он виден; первый совпавший побеждает. */
export type Variant = { readonly when: Readonly<Record<string, string>>; readonly spec: ChartSpec }

/** Данные графиков страницы (JSON в `<script id="charts-data">`). */
export type ChartsData = {
  readonly lang: "ru" | "en"
  /** Начало нагрузки (мс) и пояс страницы: ось X — время суток; без него — секунды. */
  readonly clock?: { readonly start: number; readonly tz: string }
  /** Вид из адреса (поле → значение) и значения по умолчанию (тогда параметра в адресе нет). */
  readonly view?: Readonly<Record<string, string>>
  readonly defaults?: Readonly<Record<string, string>>
  /** Параметр адреса поля вида. */
  readonly params?: Readonly<Record<string, string>>
  /** Точки закончившегося прогона: выделение отрезка и вторая ось. */
  readonly segment?: SegmentData
  readonly charts: Readonly<Record<string, ReadonlyArray<Variant>>>
}

// Серии дизайн-системы CapacityLab: средние тона, ≥3:1 и на тёмной (#111418), и на белой панели.
export const PALETTE = ["#5e9e00", "#0f9ab8", "#c48600", "#d0477e", "#7d63e6", "#2f9e7a", "#4a7fe0", "#a0712d"]

/** Первый вариант, чьи условия совпали с видом. */
export const pickVariant = (
  variants: ReadonlyArray<Variant> | undefined,
  view: Readonly<Record<string, string>>,
): Variant | undefined => variants?.find((v) => Object.entries(v.when).every(([k, value]) => view[k] === value))

/** Вид страницы: из адреса, без параметра — значение по умолчанию. */
export function viewOf(data: ChartsData, search: string): Record<string, string> {
  const params = new URLSearchParams(search)
  const view: Record<string, string> = { ...data.view }
  for (const [field, param] of Object.entries(data.params ?? {})) {
    const value = params.get(param) ?? data.defaults?.[field]
    if (value !== undefined) view[field] = value
  }
  return view
}

/** Ключ варианта: смена ключа — график строится заново, иначе ряды обновляются на месте. */
export const variantKey = (variant: Variant): string => JSON.stringify(variant.when)

/** Округление для JSON: три значащих после запятой. */
export const round3 = (v: number): number => Math.round(v * 1000) / 1000

/** Предел точек ряда в JSON и SSR: длинный прогон прореживается, чтобы HTML и CPU не росли. */
export const MAX_POINTS = 1500

/** Каждая k-я точка (разрывы null и последняя точка сохраняются), если точек больше `max`. */
export function thin<T extends readonly [number, number | null]>(points: ReadonlyArray<T>, max = MAX_POINTS): Array<T> {
  if (points.length <= max) return [...points]
  const k = Math.ceil(points.length / max)
  return points.filter((p, i) => i % k === 0 || p[1] === null || i === points.length - 1)
}

/** Линия из точек: null — разрыв. */
export const xyOf = (points: ReadonlyArray<{ readonly t: number; readonly v: number | null }>): Array<XY> =>
  thin(points.map((p) => [p.t, p.v === null ? null : round3(p.v)] as const))

export type OptionContext = {
  readonly lang: "ru" | "en"
  readonly clock?: ChartsData["clock"]
  /** «Нагрузка» стопкой (иначе линиями). */
  readonly stacked?: boolean
  /** Серверный SVG: без анимации, подсказок и ползунка. */
  readonly ssr?: boolean
}

const TEXT = "currentColor"
const GRID_LINE = { lineStyle: { color: TEXT, opacity: 0.12 } }
const AXIS_LINE = { lineStyle: { color: TEXT, opacity: 0.35 } }
const AXIS_LABEL = { color: TEXT, opacity: 0.75 }
const TOOLTIP_CSS =
  "background:var(--popover);color:var(--popover-foreground);border:1px solid var(--border);box-shadow:none;border-radius:var(--radius)"

const formatValue = (v: unknown): string =>
  typeof v !== "number" ? "—" : Math.abs(v) >= 100 ? String(Math.round(v)) : String(Number(v.toFixed(2)))

function clockFormat(clock: NonNullable<ChartsData["clock"]>, seconds: boolean): (v: number) => string {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: clock.tz,
    hour: "2-digit",
    minute: "2-digit",
    ...(seconds ? { second: "2-digit" } : {}),
  })
  return (v) => fmt.format(v)
}

/** Ступенька: на один момент — одна точка (последняя); step:"end" держит значение до следующей. */
export const stepPoints = (data: ReadonlyArray<XY>): Array<XY> => data.filter((p, i) => data[i + 1]?.[0] !== p[0])

type TipParam = {
  readonly seriesIndex: number
  readonly seriesName: string
  readonly marker: string
  readonly value: unknown
  readonly axisValue: unknown
  readonly axisValueLabel: string
}

/** Подсказка по оси: у ряда с двумя точками в один момент (вертикаль плана) — одна строка, последняя. */
export const axisTip =
  (header?: (v: number) => string) =>
  (params: ReadonlyArray<TipParam>): string => {
    const last = new Map<number, TipParam>()
    for (const p of params) last.set(p.seriesIndex, p)
    const esc = (v: string) => v.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
    const rows = [...last.values()].map(
      (p) =>
        `${p.marker}${esc(p.seriesName)} <b style="float:right;margin-left:16px">${formatValue(Array.isArray(p.value) ? p.value[1] : p.value)}</b>`,
    )
    const first = params[0]
    return [
      esc(
        first === undefined
          ? ""
          : header !== undefined && typeof first.axisValue === "number"
            ? header(first.axisValue)
            : first.axisValueLabel,
      ),
      ...rows,
    ].join("<br/>")
  }

function common(ctx: OptionContext, legend: boolean, header?: (v: number) => string): EChartsCoreOption {
  return {
    animation: ctx.ssr !== true,
    textStyle: { color: TEXT, fontFamily: "inherit", fontSize: 11 },
    ...(legend
      ? {
          legend: {
            top: 0,
            left: 0,
            icon: "roundRect",
            itemWidth: 14,
            itemHeight: 8,
            textStyle: { color: TEXT },
            inactiveColor: "#8888",
          },
        }
      : {}),
    ...(ctx.ssr === true
      ? {}
      : {
          tooltip: {
            trigger: "axis",
            formatter: axisTip(header),
            extraCssText: TOOLTIP_CSS,
            textStyle: { color: "inherit" },
          },
        }),
  }
}

function timeOption(spec: TimeSpec, ctx: OptionContext): EChartsCoreOption {
  const clock = ctx.clock
  const x = (t: number) => (clock === undefined ? t : clock.start + t * 1000)
  const ts = spec.series.flatMap((s) => s.data.map((p) => p[0]))
  const max = Math.max(spec.until ?? 0, ...ts, 1)
  const legend = spec.series.length > 1
  const ssr = ctx.ssr === true
  const label = clock === undefined ? (v: number) => `${Math.round(v)}` : clockFormat(clock, false)
  const exact = clock === undefined ? (v: number) => `${Math.round(v)} s` : clockFormat(clock, true)
  const series: Array<Record<string, unknown>> = spec.series.map((s, i) => {
    const color = s.role === "plan" || s.role === "total" ? TEXT : (s.color ?? PALETTE[i % PALETTE.length]!)
    const layer = s.role === "layer"
    const stacked = layer && ctx.stacked === true
    return {
      id: `${s.role ?? "s"}:${i}`,
      name: s.name,
      type: "line",
      showSymbol: false,
      connectNulls: false,
      ...(s.step === true ? {} : { sampling: "lttb" }),
      ...(s.step === true ? { step: "end" } : {}),
      ...(s.axis === 1 ? { yAxisIndex: 1 } : {}),
      ...(stacked ? { stack: "load" } : {}),
      itemStyle: { color },
      lineStyle: {
        color,
        width: s.role === "total" ? 2.5 : s.role === "plan" ? 1.5 : stacked ? 1 : 1.5,
        ...(s.role === "plan" ? { type: [6, 4], opacity: 0.6 } : {}),
        ...(s.role === "muted" ? { opacity: 0.35 } : {}),
      },
      ...(stacked ? { areaStyle: { opacity: 0.7 } } : s.area === true ? { areaStyle: { opacity: 0.12 } } : {}),
      z: s.role === "total" || s.role === "plan" ? 3 : 2,
      data: (s.step === true ? stepPoints(s.data) : s.data).map((p) => [x(p[0]), p[1]]),
    }
  })
  const marks = (spec.marks ?? []).filter((m) => m.t > 0)
  if (marks.length > 0 || (spec.shade ?? []).length > 0) {
    series.push({
      id: "marks",
      type: "line",
      data: [],
      silent: true,
      markLine: {
        symbol: "none",
        silent: true,
        lineStyle: { color: TEXT, opacity: 0.25, type: [3, 3] },
        label: { color: TEXT, opacity: 0.6, position: "insideEndTop", formatter: "{b}" },
        data: marks.map((m) => ({ name: m.label, xAxis: x(m.t) })),
      },
      markArea: {
        silent: true,
        itemStyle: { color: TEXT, opacity: 0.08 },
        data: (spec.shade ?? []).map((s) => [{ name: s.label, xAxis: x(s.from) }, { xAxis: x(s.to) }]),
      },
    })
  }
  const yAxis = spec.y.map((name, i) => ({
    type: "value",
    name,
    nameTextStyle: { color: TEXT, opacity: 0.75, align: i === 0 ? "left" : "right" },
    axisLabel: AXIS_LABEL,
    splitLine: i === 0 ? GRID_LINE : { show: false },
    axisLine: { show: false },
  }))
  return {
    ...common(ctx, legend, exact),
    grid: { left: 8, right: spec.y.length > 1 ? 8 : 16, top: legend ? 48 : 32, bottom: ssr ? 8 : 44 },
    xAxis: {
      type: clock === undefined ? "value" : "time",
      min: x(0),
      max: x(max),
      ...(clock === undefined ? { name: ctx.lang === "ru" ? "с" : "s" } : {}),
      axisLabel: { ...AXIS_LABEL, formatter: label, hideOverlap: true },
      axisLine: AXIS_LINE,
      splitLine: { show: false },
      axisPointer: { label: { formatter: (p: { value: number }) => exact(p.value) } },
    },
    yAxis,
    ...(ssr
      ? {}
      : {
          dataZoom: [
            {
              type: "slider",
              height: 18,
              bottom: 8,
              labelFormatter: label,
              borderColor: "transparent",
              textStyle: { color: TEXT },
            },
          ],
        }),
    series,
  }
}

function stageOption(spec: StageSpec, ctx: OptionContext): EChartsCoreOption {
  const ms = ctx.lang === "ru" ? "мс" : "ms"
  const lines = spec.series ?? []
  if (spec.bars === undefined && spec.categories.length === 1) {
    // Одна ступень: p95 операций полосами, дольше — выше.
    const rows = lines
      .map((s, i) => ({
        name: s.name,
        muted: s.muted === true,
        color: s.color ?? PALETTE[i % PALETTE.length]!,
        v: s.values[0] ?? null,
      }))
      .filter((r): r is typeof r & { v: number } => r.v !== null)
      .sort((a, b) => a.v - b.v)
    return {
      ...common(ctx, false),
      ...(ctx.ssr === true
        ? {}
        : {
            tooltip: {
              trigger: "axis",
              axisPointer: { type: "shadow" },
              valueFormatter: (v: unknown) => `${formatValue(v)} ${ms}`,
              extraCssText: TOOLTIP_CSS,
              textStyle: { color: "inherit" },
            },
          }),
      grid: { left: 8, right: 64, top: 8, bottom: 8 },
      xAxis: { type: "value", show: false },
      yAxis: {
        type: "category",
        data: rows.map((r) => r.name),
        axisLabel: { ...AXIS_LABEL, width: 220, overflow: "truncate" },
        axisLine: { show: false },
        axisTick: { show: false },
      },
      series: [
        {
          id: "p95",
          name: spec.y,
          type: "bar",
          barMaxWidth: 14,
          label: {
            show: true,
            position: "right",
            color: TEXT,
            formatter: (p: { value: number }) => `${Math.round(p.value)} ${ms}`,
          },
          data: rows.map((r) => ({
            value: r.v,
            itemStyle: { color: r.color, opacity: r.muted ? 0.35 : 1, borderRadius: 3 },
          })),
        },
      ],
    }
  }
  const legend = lines.length > 1
  return {
    ...common(ctx, legend),
    grid: { left: 8, right: 16, top: legend ? 48 : 32, bottom: 8 },
    xAxis: {
      type: "category",
      data: [...spec.categories],
      axisLabel: { ...AXIS_LABEL, interval: 0, hideOverlap: true },
      axisLine: AXIS_LINE,
      axisTick: { show: false },
    },
    yAxis: {
      type: "value",
      name: spec.y,
      nameTextStyle: { color: TEXT, opacity: 0.75, align: "left" },
      axisLabel: AXIS_LABEL,
      splitLine: GRID_LINE,
    },
    series:
      spec.bars !== undefined
        ? [
            {
              id: "bars",
              name: spec.y,
              type: "bar",
              barMaxWidth: 48,
              itemStyle: { color: PALETTE[0], borderRadius: [3, 3, 0, 0] },
              data: spec.bars.map(round3),
            },
          ]
        : lines.map((s, i) => ({
            id: `s:${i}`,
            name: s.name,
            type: "line",
            symbolSize: 6,
            connectNulls: false,
            itemStyle: { color: s.color ?? PALETTE[i % PALETTE.length], opacity: s.muted === true ? 0.35 : 1 },
            lineStyle: { width: 2, opacity: s.muted === true ? 0.35 : 1 },
            data: [...s.values],
          })),
  }
}

/**
 * Окно масштаба после Ctrl/⌘+колеса: курсор на доле `at` (0…1) окна [start, end] в процентах остаётся на месте,
 * колесо вниз (deltaY > 0) — шире, вверх — уже; окно не меньше 1 % и в пределах 0…100.
 */
export function wheelZoom(start: number, end: number, at: number, deltaY: number): { start: number; end: number } {
  const span = end - start
  const next = Math.min(100, Math.max(1, span * Math.exp(deltaY * 0.002)))
  const center = start + span * Math.min(1, Math.max(0, at))
  let s = center - next * Math.min(1, Math.max(0, at))
  s = Math.min(100 - next, Math.max(0, s))
  return { start: s, end: s + next }
}

/** Option ECharts по данным графика. */
export const optionOf = (spec: ChartSpec, ctx: OptionContext): EChartsCoreOption =>
  spec.type === "time" ? timeOption(spec, ctx) : stageOption(spec, ctx)

/** Разрыв линии времени ответа — только паузой длиннее этого: редкие пачки запросов (комнаты) — одна линия. */
export const LATENCY_GAP_S = 30

/**
 * Отрезки линии: точки без значения пропускаются, соседние значения соединяются, новый отрезок — после паузы
 * больше `LATENCY_GAP_S` между значениями или явного разрыва ступени (null в тот же момент, что и значение до него).
 */
export function latencySegments(
  values: ReadonlyArray<{ readonly t: number; readonly v: number | null; readonly s?: number }>,
): Array<Array<{ t: number; v: number }>> {
  const runs: Array<Array<{ t: number; v: number }>> = []
  let cut = true
  let lastT = Number.NEGATIVE_INFINITY
  for (const p of values) {
    if (p.v === null) {
      if (p.t === lastT) cut = true
      continue
    }
    if (cut || p.t - (p.s ?? 0) - lastT > LATENCY_GAP_S) runs.push([])
    runs.at(-1)!.push({ t: p.t, v: p.v })
    cut = false
    lastT = p.t
  }
  return runs
}

/** Линия времени ответа для ECharts: отрезки `latencySegments`, между ними — точка null (разрыв). */
export const latencyLine = (
  values: ReadonlyArray<{ readonly t: number; readonly v: number | null; readonly s?: number }>,
): Array<XY> =>
  thin(
    latencySegments(values).flatMap((run, i) => [
      ...(i === 0 ? [] : [[run[0]!.t, null] as const]),
      ...run.map((p) => [p.t, round3(p.v)] as const),
    ]),
  )
