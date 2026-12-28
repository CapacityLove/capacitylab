// Данные графиков страницы прогона: все варианты вида «Нагрузки» и «Времени ответа» одним JSON (ECharts).
import type { ChartView } from "../../shared/analysis/views/run-detail"
import type { ViewPoint } from "../../shared/analysis/views/run"
import { inUnit } from "../../shared/views/units"
import { latencyLine, PALETTE, round3, thin, xyOf, type ChartsData, type TimeSpec, type Variant } from "./chart-option"
import { t, type Lang } from "./i18n"
import type { RunView } from "./run"

/** Параметр адреса поля вида (`viewHref`). */
export const VIEW_PARAM: Record<keyof ChartView, string> = {
  load: "load",
  latency: "latency",
  cut: "cut",
  loadCut: "load_cut",
  loadView: "view",
}

/** Вид по умолчанию (`chartViewOf` без параметров): тогда параметра в адресе нет. */
export const defaultView = (hasStageSteps: boolean): ChartView => ({
  load: "time",
  latency: hasStageSteps ? "stages" : "time",
  cut: "operations",
  loadCut: "transactions",
  loadView: "stack",
})

type Series = NonNullable<RunView["series"]>

const untilOf = (view: RunView): number => Math.max(0, ...view.plan.map((p) => p.t), ...view.fact.map((p) => p.t))

function seriesLoad(lang: Lang, view: RunView, series: Series, cut: ChartView["loadCut"]): TimeSpec {
  const tx = cut === "transactions"
  const scale = (points: ReadonlyArray<ViewPoint>) =>
    thin(points.map((p) => [p.t, round3(tx ? inUnit(p.v, view.units) : p.v)] as const))
  return {
    type: "time",
    y: [tx ? view.units.toUpperCase() : "RPS"],
    until: untilOf(view),
    series: [
      ...series.layers.map((l) => ({
        name: l.name === "__other" ? t(lang, "otherLayer") : l.name,
        color: l.color,
        role: "layer" as const,
        data: scale(l.values),
      })),
      ...(series.plan.length > 0
        ? [{ name: t(lang, "planLower"), role: "plan" as const, data: scale(series.plan) }]
        : []),
      { name: t(lang, "factTotal"), role: "total" as const, data: scale(series.total) },
    ],
  }
}

/** Варианты графиков прогона по месту (`load`, `load-rate`, `latency`). */
export function runChartsData(lang: Lang, view: RunView): ChartsData {
  const until = untilOf(view)
  const load: Variant[] = []
  const loadRate: Variant[] = []
  const latency: Variant[] = []
  if (view.stageLoad.length > 0)
    load.push({
      when: { load: "stages" },
      spec: {
        type: "stages",
        categories: view.stageLoad.map((s) => s.id),
        y: t(lang, "achievedRate"),
        bars: view.stageLoad.map((s) => s.rate),
      },
    })
  if (view.game !== undefined) {
    const game = view.game
    const unit = game.unit ?? t(lang, "roomsInPlay")
    const gameUntil = Math.max(0, ...view.plan.map((p) => p.t), ...game.rooms.map((p) => p.t))
    load.push({
      when: {},
      spec: {
        type: "time",
        y: [unit],
        until: gameUntil,
        marks: marksOf(view),
        series: [{ name: unit, color: PALETTE[0]!, step: true, area: true, data: xyOf(game.rooms) }],
      },
    })
    loadRate.push({
      when: view.stageLoad.length > 0 ? { load: "time" } : {},
      spec: {
        type: "time",
        y: [t(lang, "perSecond")],
        until: gameUntil,
        series: [
          { name: t(lang, "movesPerS"), color: PALETTE[1]!, data: xyOf(game.moves) },
          { name: t(lang, "messagesPerS"), color: PALETTE[2]!, data: xyOf(game.messages) },
        ],
      },
    })
  } else if (view.series !== undefined) {
    const series = view.series
    const cuts: ReadonlyArray<ChartView["loadCut"]> = [
      "transactions",
      "operations",
      ...(series.handles ? (["handles"] as const) : []),
    ]
    for (const cut of cuts)
      load.push({ when: { loadCut: cut }, spec: seriesLoad(lang, view, view.seriesCuts?.[cut] ?? series, cut) })
    // Без ручек разрез «ручки» — как у рядов: по операциям.
    load.push({ when: {}, spec: seriesLoad(lang, view, view.seriesCuts?.operations ?? series, "operations") })
  } else {
    load.push({
      when: {},
      spec: {
        type: "time",
        y: [t(lang, "rps")],
        shade: view.stages
          .filter((s) => s.shortfall === true)
          .map((s) => ({ from: s.from, to: s.to, label: t(lang, "shortfall") })),
        series: [
          { name: t(lang, "plan"), role: "plan", data: xyOf(view.plan) },
          ...(view.state === "plan" ? [] : [{ name: t(lang, "fact"), color: PALETTE[0]!, data: xyOf(view.fact) }]),
        ],
      },
    })
  }
  if (view.hasStageSteps) {
    for (const cut of ["operations", "handles"] as const)
      latency.push({
        when: { latency: "stages", cut },
        spec: {
          type: "stages",
          categories: view.stageLatency.stages,
          y: t(lang, "p95"),
          series: view.stageLatency.series.map((s) => ({
            name: cut === "handles" ? s.handle : s.name,
            values: s.values.map((v) => (v === null ? null : round3(v))),
            ...(s.color === undefined ? {} : { color: s.color }),
            ...(s.muted === true ? { muted: true } : {}),
          })),
        },
      })
  }
  if (view.series !== undefined) {
    latency.push({
      when: {},
      spec: {
        type: "time",
        y: [t(lang, "p95")],
        until,
        marks: marksOf(view),
        series: view.series.latency.map((l) => ({
          name: l.name,
          color: l.color,
          ...(l.muted === true ? { role: "muted" as const } : {}),
          data: latencyLine(l.values),
        })),
      },
    })
  } else if (view.latency !== undefined && view.latency.p99.length > 0) {
    latency.push({
      when: {},
      spec: {
        type: "time",
        y: [t(lang, "latencyMs")],
        until,
        series: [
          ...(view.latency.med.length > 0 ? [{ name: "p50", color: PALETTE[0]!, data: xyOf(view.latency.med) }] : []),
          { name: "p99", color: PALETTE[1]!, data: xyOf(view.latency.p99) },
        ],
      },
    })
  }
  return {
    lang,
    ...(view.startedAt === undefined ? {} : { clock: { start: view.startedAt, tz: view.tz } }),
    view: { ...view.view },
    defaults: { ...defaultView(view.hasStageSteps) },
    params: VIEW_PARAM,
    ...(view.segment === undefined ? {} : { segment: view.segment }),
    charts: { load, "load-rate": loadRate, latency },
  }
}

/** Начала ступеней и отметки владельца на оси времени графика. */
const marksOf = (view: RunView) => [
  ...(view.series?.marks ?? []),
  ...(view.marks ?? []).map((mark) => ({ t: mark.at_ms / 1000, label: mark.text })),
]
