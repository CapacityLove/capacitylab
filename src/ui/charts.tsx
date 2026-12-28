import { OPERATION_PALETTE } from "../../shared/views/units"
// Ручной SVG вне страницы прогона: кривая ёмкости сравнения, полосы, спарклайн. Графики по времени — ECharts (echart.tsx).
import { Axes, END_LABELS_MAX, EndLabels, FRAME, LABELED, linear, path } from "./svg"
import { t, type Lang } from "./i18n"

/** Палитра серий графиков, пока нет `colorOf` (cabinet-layout, задача 3). */
const SERIES = OPERATION_PALETTE

export type CapacitySeries = {
  readonly name: string
  readonly points: ReadonlyArray<{ readonly rate: number; readonly value: number }>
}

/** Кривая ёмкости: выдержанная частота ступени → p95 (или `yLabel`), по линии на прогон, легенда под графиком. */
export function CapacityChart(props: {
  lang: Lang
  series: ReadonlyArray<CapacitySeries>
  yLabel?: string
  slo?: { value: number; label: string } | undefined
}) {
  const points = props.series.flatMap((series) => series.points)
  const frame = props.series.length <= END_LABELS_MAX ? LABELED : FRAME
  const x = linear(
    points.map((p) => p.rate),
    frame.left,
    frame.width - frame.right,
    { zero: true },
  )
  const y = linear(
    [...points.map((p) => p.value), ...(props.slo === undefined ? [] : [props.slo.value])],
    frame.height - frame.bottom,
    frame.top,
    { zero: true },
  )
  const ends = props.series.flatMap((series, index) =>
    series.points.length === 0
      ? []
      : [{ label: series.name, color: SERIES[index % SERIES.length]!, y: y.at(series.points.at(-1)!.value) }],
  )
  return (
    <figure class="chart">
      <Axes
        frame={frame}
        x={x}
        y={y}
        xLabel={t(props.lang, "achievedRate")}
        yLabel={props.yLabel ?? t(props.lang, "p95")}
      >
        {props.series.map((series, index) => {
          const color = SERIES[index % SERIES.length]
          const xy = series.points.map((p) => [x.at(p.rate), y.at(p.value)] as const)
          return (
            <g stroke={color} fill={color}>
              <path d={path(xy)} fill="none" stroke-width="2" />
              {xy.map(([cx, cy]) => (
                <circle cx={cx} cy={cy} r="3" />
              ))}
            </g>
          )
        })}
        {props.slo === undefined ? null : (
          <g class="slo">
            <line
              x1={frame.left}
              x2={frame.width - frame.right}
              y1={y.at(props.slo.value)}
              y2={y.at(props.slo.value)}
              stroke="currentColor"
              stroke-opacity="0.6"
              stroke-dasharray="6 4"
            />
            <text x={frame.left + 4} y={y.at(props.slo.value) - 4} fill-opacity="0.7">
              {props.slo.label}
            </text>
          </g>
        )}
        {frame === LABELED ? <EndLabels frame={frame} items={ends} /> : null}
      </Axes>
      {frame === LABELED ? null : (
        <figcaption>
          {props.series.map((series, index) => (
            <span class="legend">
              <i style={`background:${SERIES[index % SERIES.length]}`} />
              {series.name}
            </span>
          ))}
        </figcaption>
      )}
    </figure>
  )
}

/** Доли полосой: сценарии плана, шаги — блоки с шириной. */
export function Bars(props: {
  items: ReadonlyArray<{ readonly label: string; readonly share: number; readonly color: string }>
}) {
  const total = props.items.reduce((sum, item) => sum + item.share, 0) || 1
  return (
    <div
      class="bars"
      role="img"
      aria-label={props.items.map((item) => `${item.label} ${Math.round((item.share / total) * 100)}%`).join(", ")}
    >
      {props.items.map((item) => (
        <span
          title={item.label}
          style={`width:${((item.share / total) * 100).toFixed(2)}%;background:${safeColor(item.color)}`}
        />
      ))}
    </div>
  )
}

/** Цвет только из нашей палитры: hex или CSS-переменная, иначе серый. */
const safeColor = (color: string): string =>
  /^#[0-9a-f]{3,8}$/i.test(color) || /^var\(--[a-z0-9-]+\)$/.test(color) ? color : "#888"

/** Спарклайн: ручной SVG, без осей. */
export function Spark(props: { values: ReadonlyArray<number>; width?: number; height?: number }) {
  const width = props.width ?? 96
  const height = props.height ?? 24
  if (props.values.length < 2) return <svg width={width} height={height} />
  const min = Math.min(...props.values)
  const max = Math.max(...props.values)
  const span = max - min || 1
  const points = props.values
    .map(
      (value, index) =>
        `${((index / (props.values.length - 1)) * (width - 2) + 1).toFixed(1)},${(height - 1 - ((value - min) / span) * (height - 2)).toFixed(1)}`,
    )
    .join(" ")
  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={props.values.join(" → ")}
    >
      <polyline points={points} fill="none" stroke="currentColor" stroke-width="1.5" />
    </svg>
  )
}

/** Изменение к базе в процентах: рост задержки — плохо. Без цветных цифр сверх значка. */
export function DeltaChip(props: { pct: number | null }) {
  if (props.pct === null || !Number.isFinite(props.pct)) return <span>—</span>
  const rounded = Math.round(props.pct)
  const sign = rounded > 0 ? "+" : ""
  return <span class={rounded > 0 ? "delta-up" : rounded < 0 ? "delta-down" : undefined}>{`${sign}${rounded}%`}</span>
}

/** Имя операции с точкой её цвета (палитра сценария); без цвета — только имя. */
export function OpName(props: { name: string; color?: string | undefined }) {
  return props.color === undefined ? (
    <span title={props.name}>{props.name}</span>
  ) : (
    <span class="legend" title={props.name}>
      <i style={`background:${props.color}`} />
      {props.name}
    </span>
  )
}
