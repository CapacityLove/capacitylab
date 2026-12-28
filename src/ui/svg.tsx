// Ручной SVG для графиков вне времени (сравнение, граф сценария, нагрузка по плану): линейная шкала, оси.
// Графики по времени — ECharts (chart-option.ts, echart.tsx).
import type { Child } from "hono/jsx"

export type Scale = {
  readonly at: (value: number) => number
  readonly ticks: ReadonlyArray<number>
  readonly label?: (value: number) => string
}

/** Круглые деления, накрывающие [min, max]: шаг 1, 2 или 5 × 10ⁿ, примерно `count` делений. */
export function niceTicks(min: number, max: number, count = 5): number[] {
  if (!(max > min)) return [min]
  const raw = (max - min) / count
  const power = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 5, 10].map((m) => m * power).find((s) => s >= raw) ?? 10 * power
  const ticks: number[] = []
  const last = Math.ceil(max / step - 1e-9) * step
  for (let value = Math.floor(min / step + 1e-9) * step; value <= last + step * 1e-9; value += step)
    ticks.push(Number(value.toFixed(10)))
  return ticks
}

/** Шкала значений [min, max] (max подтягивается к делению) на пиксели [from, to]. */
export function linear(values: ReadonlyArray<number>, from: number, to: number, opts: { zero?: boolean } = {}): Scale {
  const finite = values.filter(Number.isFinite)
  let min = finite.length === 0 ? 0 : Math.min(...finite)
  let max = finite.length === 0 ? 1 : Math.max(...finite)
  if (opts.zero === true) min = Math.min(0, min)
  if (max === min) max = min + 1
  const ticks = niceTicks(min, max)
  min = ticks[0]!
  max = ticks[ticks.length - 1]!
  return { at: (value) => from + ((value - min) / (max - min)) * (to - from), ticks }
}

/** Шкала ступеней: `n` равных полос по ширине графика, `at(i)` — левый край i-й полосы. Без круглых делений: их нет. */
export function bands(n: number, frame: Frame): Scale & { readonly band: number } {
  const band = (frame.width - frame.left - frame.right) / Math.max(1, n)
  return { at: (index) => frame.left + index * band, ticks: [], band }
}

export const path = (points: ReadonlyArray<readonly [number, number]>): string =>
  points.map(([x, y], index) => `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join("")

/** Число на оси коротко: 1200 → 1.2k. */
export const short = (value: number): string =>
  Math.abs(value) >= 1000 ? `${Number((value / 1000).toFixed(1))}k` : `${Number(value.toFixed(2))}`

export type Frame = {
  readonly width: number
  readonly height: number
  readonly left: number
  readonly right: number
  readonly top: number
  readonly bottom: number
}

export const FRAME: Frame = { width: 720, height: 260, left: 44, right: 12, top: 12, bottom: 32 }

/** Рамка с полем справа под подписи на концах линий (`EndLabels`). */
export const LABELED: Frame = { ...FRAME, right: 132 }

/** Больше серий — подписи у концов не разместить: легенда под графиком. */
export const END_LABELS_MAX = 8

/** Раздвигает подписи по вертикали не ближе `gap` друг к другу, сохраняя порядок. */
export function spreadLabels(ys: ReadonlyArray<number>, gap: number, bottom = Infinity): number[] {
  const order = ys.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y)
  const out = new Array<number>(ys.length)
  let last = -Infinity
  for (const { y, i } of order) {
    last = Math.max(y, last + gap)
    out[i] = last
  }
  // Ушли ниже оси — поднимаем снизу вверх, сохраняя зазор.
  let floor = bottom
  for (const { i } of [...order].reverse()) {
    out[i] = Math.min(out[i]!, floor)
    floor = out[i]! - gap
  }
  return out
}

/** Подписи серий справа от поля, у последней точки каждой; близкие раздвинуты, длинные — с многоточием. */
export function EndLabels(props: {
  frame: Frame
  items: ReadonlyArray<{ readonly label: string; readonly color: string; readonly y: number }>
}) {
  const { frame } = props
  const x = frame.width - frame.right + 8
  const ys = spreadLabels(
    props.items.map((item) => item.y),
    13,
    frame.height - frame.bottom,
  )
  return (
    <g font-size="11">
      {props.items.map((item, i) => (
        <text x={x} y={ys[i]} dy="0.32em" fill={item.color}>
          <title>{item.label}</title>
          {fit(item.label, frame.right - 12)}
        </text>
      ))}
    </g>
  )
}

/** Поле графика с осями и подписями; содержимое рисуют дети. */
/** Подпись в `width` единиц шрифта 11: длиннее — с многоточием (полная — в `<title>` у вызывающего). */
export function fit(label: string, width: number): string {
  const chars = Math.max(3, Math.floor(width / 6.5))
  return label.length <= chars ? label : `${label.slice(0, chars - 1)}…`
}

/** Оси графика; `xTicks: false` — без числовых делений X: подписи ставит сам график (ступени). */
export function Axes(props: {
  frame: Frame
  x: Scale
  y: Scale
  xLabel: string
  yLabel: string
  xTicks?: boolean
  children?: Child
}) {
  const { frame, x, y } = props
  const bottom = frame.height - frame.bottom
  return (
    <svg
      viewBox={`0 0 ${frame.width} ${frame.height}`}
      role="img"
      aria-label={`${props.yLabel} / ${props.xLabel}`}
      font-size="11"
      fill="currentColor"
    >
      {y.ticks.map((tick) => (
        <g>
          <line
            x1={frame.left}
            x2={frame.width - frame.right}
            y1={y.at(tick)}
            y2={y.at(tick)}
            stroke="currentColor"
            stroke-opacity="0.1"
          />
          <text x={frame.left - 6} y={y.at(tick)} dy="0.32em" text-anchor="end" fill-opacity="0.7">
            {short(tick)}
          </text>
        </g>
      ))}
      {props.xTicks === false
        ? null
        : x.ticks.map((tick) => (
            <text x={x.at(tick)} y={bottom + 14} text-anchor="middle" fill-opacity="0.7">
              {x.label === undefined ? short(tick) : x.label(tick)}
            </text>
          ))}
      <line
        x1={frame.left}
        x2={frame.width - frame.right}
        y1={bottom}
        y2={bottom}
        stroke="currentColor"
        stroke-opacity="0.3"
      />
      <text x={frame.width - frame.right} y={frame.height - 2} text-anchor="end" fill-opacity="0.7">
        {props.xLabel}
      </text>
      <text x={frame.left} y={frame.top - 2} fill-opacity="0.7">
        {props.yLabel}
      </text>
      {props.children}
    </svg>
  )
}
