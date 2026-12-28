// Живые графики кабинета (собирается в public/charts.js: `bun run charts:build`). Данные всех вариантов вида —
// в `<script id="charts-data">`; график рисуется ECharts поверх серверного SVG, вид из адреса меняется без
// запроса (событие `cabinet:view` из cabinet.js), новый JSON от потока хода обновляет ряды на месте.
import * as echarts from "echarts/core"
import { BarChart, LineChart } from "echarts/charts"
import {
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkAreaComponent,
  MarkLineComponent,
  TooltipComponent,
} from "echarts/components"
import { SVGRenderer } from "echarts/renderers"
import { axisPoints, readSegmentView, type SegmentView, snap, writeSegmentView } from "../../shared/analysis/segment"
import {
  optionOf,
  pickVariant,
  round3,
  variantKey,
  viewOf,
  wheelZoom,
  type ChartSpec,
  type ChartsData,
} from "../ui/chart-option"
import { axisWord, renderSegment } from "./segment"

echarts.use([
  LineChart,
  BarChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  MarkLineComponent,
  MarkAreaComponent,
  SVGRenderer,
])

let lastJson = ""
let data: ChartsData | undefined
const resize = new ResizeObserver((entries) => {
  for (const entry of entries) echarts.getInstanceByDom(entry.target as HTMLElement)?.resize()
})

const tracked = new Set<HTMLElement>()

/** Общая группа графиков времени: указатель и масштаб у них одни. */
const TIME_GROUP = "run-time"
echarts.connect(TIME_GROUP)

const segmentView = (): SegmentView | undefined =>
  data?.segment === undefined ? undefined : readSegmentView(location.hash, data.segment)

/** Новый вид — в адрес, без записи в истории; `t`, `steps` и остальное читает `render`. */
function show(view: SegmentView): void {
  history.replaceState(history.state, "", location.pathname + location.search + writeSegmentView(view))
  render()
}

const secondsOf = (value: number) => (data?.clock === undefined ? value : (value - data.clock.start) / 1000)
const axisOf = (t: number) => (data?.clock === undefined ? t : data.clock.start + t * 1000)

/** Полоса выделения поверх графика: место считает сам график, поэтому она верна и после масштаба. */
function paint(el: HTMLElement, t: readonly [number, number] | undefined): void {
  let mark = el.querySelector<HTMLElement>(":scope > .segment-mark")
  const chart = echarts.getInstanceByDom(el)
  if (t === undefined || chart === undefined || el.dataset.time === undefined) return mark?.remove()
  const edge = (value: number) => {
    const at = chart.convertToPixel({ xAxisIndex: 0 }, axisOf(value)) as number
    return Math.min(el.clientWidth, Math.max(0, at))
  }
  const [left, right] = [edge(t[0]), edge(t[1])]
  if (mark === null) {
    mark = document.createElement("div")
    mark.className = "segment-mark"
    el.append(mark)
  }
  mark.style.left = `${left}px`
  mark.style.width = `${Math.max(1, right - left)}px`
}

/** Мышь по полю графика времени выделяет отрезок; короткое движение — просто щелчок. */
function onPointerDown(event: PointerEvent): void {
  const el = event.currentTarget as HTMLElement
  const chart = echarts.getInstanceByDom(el)
  const segment = data?.segment
  if (event.button !== 0 || chart === undefined || segment === undefined || el.dataset.time === undefined) return
  const box = el.getBoundingClientRect()
  const start = event.clientX - box.left
  if (!chart.containPixel({ gridIndex: 0 }, [start, event.clientY - box.top])) return
  const second = (x: number) =>
    Math.max(0, secondsOf(chart.convertFromPixel({ xAxisIndex: 0 }, Math.min(box.width, Math.max(0, x))) as number))
  const spanTo = (e: PointerEvent) => {
    const end = e.clientX - box.left
    return Math.abs(end - start) < 5 ? undefined : snap(segment, second(start), second(end))
  }
  const move = (e: PointerEvent) => paint(el, spanTo(e) ?? segmentView()?.t)
  const stop = new AbortController()
  addEventListener("pointermove", move, { signal: stop.signal })
  addEventListener("pointercancel", () => stop.abort(), { signal: stop.signal })
  addEventListener(
    "pointerup",
    (e) => {
      stop.abort()
      const t = spanTo(e)
      const view = segmentView()
      if (t !== undefined && view !== undefined) show({ ...view, t })
    },
    { signal: stop.signal },
  )
}

/** Вторая ось — у графиков времени с одной. */
function withAxis(spec: ChartSpec, axis: string | undefined): ChartSpec {
  if (axis === undefined || data?.segment === undefined || spec.type !== "time" || spec.y.length > 1) return spec
  const name = axisWord(data.lang, axis)
  const points = axisPoints(data.segment, axis).map(([t, v]) => [t, v === null ? null : round3(v)] as const)
  return {
    ...spec,
    y: [spec.y[0], name],
    series: [...spec.series, { name: `${name} →`, axis: 1, color: "#8a8f98", data: points }],
  }
}

/** Колесо прокручивает страницу; Ctrl/⌘+колесо — масштаб по времени вокруг курсора (у графиков со слайдером). */
function onWheel(event: WheelEvent): void {
  if (!(event.ctrlKey || event.metaKey)) return
  const el = event.currentTarget as HTMLElement
  const chart = echarts.getInstanceByDom(el)
  const zoom = (chart?.getOption() as { dataZoom?: Array<{ start?: number; end?: number }> } | undefined)?.dataZoom?.[0]
  if (chart === undefined || zoom === undefined) return
  event.preventDefault()
  const box = el.getBoundingClientRect()
  const pixel = [event.clientX - box.left, event.clientY - box.top]
  // Доля окна под курсором: значение оси в точке курсора относительно видимого окна [start, end] % оси [min, max].
  const axis = (chart.getOption() as { xAxis?: Array<{ min?: number; max?: number }> }).xAxis?.[0]
  const value = (chart.convertFromPixel({ xAxisIndex: 0 }, pixel[0]!) as number | undefined) ?? Number.NaN
  const min = axis?.min ?? 0
  const max = axis?.max ?? 1
  const start = zoom.start ?? 0
  const end = zoom.end ?? 100
  const at = Number.isFinite(value) && max > min ? (((value - min) / (max - min)) * 100 - start) / (end - start) : 0.5
  const next = wheelZoom(start, end, at, event.deltaY)
  chart.dispatchAction({ type: "dataZoom", start: next.start, end: next.end })
}

function render(): void {
  // Места графиков, убранные из документа (смена тела потоком): освобождаем экземпляр и наблюдение.
  for (const el of tracked) {
    if (el.isConnected) continue
    echarts.getInstanceByDom(el)?.dispose()
    el.removeEventListener("wheel", onWheel)
    el.removeEventListener("pointerdown", onPointerDown)
    resize.unobserve(el)
    tracked.delete(el)
  }
  if (data === undefined) return
  const view = viewOf(data, location.search)
  const own = segmentView()
  for (const el of document.querySelectorAll<HTMLElement>("[data-echart]")) {
    const variant = pickVariant(data.charts[el.dataset.echart!], view)
    el.hidden = variant === undefined
    if (variant === undefined) {
      el.dataset.key = "-"
      continue
    }
    let chart = echarts.getInstanceByDom(el)
    if (chart === undefined) {
      el.replaceChildren()
      chart = echarts.init(el, null, { renderer: "svg" })
      resize.observe(el)
      tracked.add(el)
      el.addEventListener("wheel", onWheel, { passive: false })
      el.addEventListener("pointerdown", onPointerDown)
      chart.on("finished", () => paint(el, segmentView()?.t))
      chart.on("legendselectchanged", (event) => {
        const now = segmentView()
        const { selected } = event as { selected: Record<string, boolean> }
        if (now === undefined) return
        const off = Object.keys(selected).filter((name) => selected[name] === false)
        const hide = [...new Set([...now.hide, ...off])].filter((name) => selected[name] !== true)
        if (hide.join() !== now.hide.join()) show({ ...now, hide })
      })
    }
    const time = variant.spec.type === "time"
    chart.group = time ? TIME_GROUP : ""
    if (time) el.dataset.time = ""
    else delete el.dataset.time
    const key = variantKey(variant) + (own?.axis2 ?? "")
    const option = optionOf(withAxis(variant.spec, own?.axis2), {
      lang: data.lang,
      ...(data.clock === undefined ? {} : { clock: data.clock }),
      stacked: view.loadView !== "lines",
    })
    if (own !== undefined && "legend" in option)
      option.legend = {
        ...(option.legend as object),
        selected: Object.fromEntries(own.hide.map((name) => [name, false])),
      }
    // Тот же вариант (новые точки хода) — ряды на месте, масштаб и скрытые серии остаются; другой — заново.
    if (el.dataset.key === key) chart.setOption(option, { replaceMerge: ["series"], lazyUpdate: true })
    else chart.setOption(option, { notMerge: true })
    el.dataset.key = key
    paint(el, own?.t)
  }
  const panel = document.getElementById("segment")
  if (panel !== null && own !== undefined) renderSegment(panel, data.segment!, own, data.lang, show)
}

function load(): void {
  const json = document.getElementById("charts-data")?.textContent ?? ""
  // Те же данные: дорисовать только новые места графиков (фрагмент потока приходит без SVG).
  if (json === lastJson) {
    if (document.querySelector("[data-echart]:not([data-key])") || [...tracked].some((el) => !el.isConnected)) render()
    return
  }
  lastJson = json
  data = json === "" ? undefined : (JSON.parse(json) as ChartsData)
  render()
}

load()
document.addEventListener("cabinet:view", render)
addEventListener("hashchange", render)
document.addEventListener("keydown", (event) => {
  const view = segmentView()
  if (event.key !== "Escape" || view?.t === undefined || document.querySelector("dialog[open]") !== null) return
  const { t: _t, ...rest } = view
  show(rest)
})
let frame = 0
new MutationObserver(() => {
  if (frame) return
  frame = requestAnimationFrame(() => {
    frame = 0
    load()
  })
}).observe(document.body, { childList: true, subtree: true, characterData: true })
