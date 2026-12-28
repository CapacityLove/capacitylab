// Серверный SVG графиков через ECharts SSR: страница без JS, печать, отчёт и публичная ссылка. Со скриптом
// public/charts.js заменяет его живым графиком по тем же данным (`#charts-data`).
import * as echarts from "echarts/core"
import { BarChart, LineChart } from "echarts/charts"
import { GridComponent, LegendComponent, MarkAreaComponent, MarkLineComponent } from "echarts/components"
import { SVGRenderer } from "echarts/renderers"
import { raw } from "hono/html"
import { optionOf, pickVariant, type ChartsData, type OptionContext, type Variant } from "./chart-option"

echarts.use([LineChart, BarChart, GridComponent, LegendComponent, MarkLineComponent, MarkAreaComponent, SVGRenderer])

export const CHART_WIDTH = 720
export const CHART_HEIGHT = 280
export const CHARTS_JS = "/charts.js"

/** SVG графика строкой (ECharts SSR даёт viewBox без размеров: ширину задаёт CSS). */
export function chartSvg(option: ReturnType<typeof optionOf>, width = CHART_WIDTH, height = CHART_HEIGHT): string {
  const chart = echarts.init(null, null, { renderer: "svg", ssr: true, width, height })
  try {
    chart.setOption(option)
    return chart.renderToSVGString()
  } finally {
    chart.dispose()
  }
}

/** Данные графиков страницы: один JSON на страницу, `<` экранирован; без скриптов (`live: false`) — ни данных, ни модуля: там только SVG. */
export function ChartsData(props: { data: ChartsData; live?: boolean }) {
  return (
    <>
      {props.live === false ? null : (
        <script type="application/json" id="charts-data">
          {raw(JSON.stringify(props.data).replace(/</g, "\\u003c"))}
        </script>
      )}
      {props.live === false ? null : <script type="module" src={CHARTS_JS} />}
    </>
  )
}

/**
 * Место графика: SVG выбранного вида с сервера; поток хода его не трогает (`data-ignore-morph`) — живой график
 * обновляет public/charts.js по новому JSON (`ssr: false` — фрагмент потока, SVG не считаем). Нет варианта — место скрыто.
 */
export function EChart(props: {
  id: string
  data: ChartsData
  variants: ReadonlyArray<Variant> | undefined
  stacked?: boolean
  ssr?: boolean
}) {
  const variant = pickVariant(props.variants, props.data.view ?? {})
  const ctx: OptionContext = {
    lang: props.data.lang,
    ...(props.data.clock === undefined ? {} : { clock: props.data.clock }),
    stacked: props.stacked ?? props.data.view?.loadView !== "lines",
    ssr: true,
  }
  return (
    <figure
      class="chart echart"
      id={`chart-${props.id}`}
      data-echart={props.id}
      data-ignore-morph
      hidden={variant === undefined}
    >
      {variant === undefined || props.ssr === false ? null : raw(chartSvg(optionOf(variant.spec, ctx)))}
    </figure>
  )
}
