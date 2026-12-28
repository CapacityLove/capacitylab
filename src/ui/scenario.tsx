// Граф сценария и нагрузка по плану (scenario-funnel, задача 2): ручной SVG над моделью `scenarioGraphOf`.
import { colorOf, OPERATION_PALETTE } from "../../shared/views/units"
import type { PlanLoadStage, Rate, Scenario } from "../../shared/views/scenario"
import { t, type Lang } from "./i18n"
import { Axes, bands, END_LABELS_MAX, EndLabels, fit, FRAME, LABELED, linear, short } from "./svg"

/** Цвет транзакции (workflow): палитра с конца, чтобы не совпадать с первыми операциями. */
export const workflowColor = (index: number): string =>
  OPERATION_PALETTE[OPERATION_PALETTE.length - 1 - (index % OPERATION_PALETTE.length)]!

const rateText = (rate: Rate): string =>
  rate.min === rate.max ? short(rate.min) : `${short(rate.min)}…${short(rate.max)}`
const pct = (share: number): string => `${Math.round(share * 100)}%`

const COLUMN = 200
const ROW = 64
const TOP = 56
/** Больше колонок не помещается в ширину страницы: тогда граф идёт слева направо, workflow — строками. */
const WIDE_AFTER = 4
const STEP = 170
const LINE = 72
const LEFT = 56

/**
 * Слева направо: вход слева с суммарными TPS → по строке на workflow (подпись над строкой) → шаги точками
 * вправо, название и RPS под точкой. Остальное — как у графа сверху вниз.
 */
function ScenarioRows(props: { lang: Lang; scenario: Scenario; nameOf: (operation: string) => string }) {
  const { scenario } = props
  const order = scenario.operations.map((op) => op.operation)
  const rows = scenario.workflows
  const width = LEFT + Math.max(1, ...rows.map((w) => w.steps.length)) * STEP + 24
  const height = 8 + rows.length * LINE
  const maxRate = Math.max(1e-9, ...rows.flatMap((w) => w.steps.map((s) => s.rate.max)))
  const stroke = (rate: Rate) => 1.5 + (5 * (rate.min + rate.max)) / 2 / maxRate
  const rowY = (wi: number) => 30 + wi * LINE
  const load = rows.filter((w) => !w.background).length
  const entryY = load === 0 ? rowY(0) : (rowY(0) + rowY(load - 1)) / 2
  return (
    <figure class="chart scenario rows">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width={width}
        height={height}
        role="img"
        aria-label={t(props.lang, "scenarioGraph")}
        font-size="11"
        fill="currentColor"
      >
        <circle cx={10} cy={entryY} r="6" fill="currentColor">
          <title>{`${short(scenario.rate)} TPS`}</title>
        </circle>
        {rows.map((w, wi) => {
          const cy = rowY(wi)
          const color = workflowColor(wi)
          const first = w.steps[0]
          const label = `${w.name} · ${w.background ? t(props.lang, "background") : pct(w.share)} · ${short(w.rate)} TPS`
          return (
            <g>
              {w.background || first === undefined ? null : (
                <path
                  d={`M16,${entryY} C${LEFT - 16},${entryY} ${LEFT - 36},${cy} ${LEFT - 8},${cy}`}
                  fill="none"
                  stroke={color}
                  stroke-width={stroke(first.rate)}
                  stroke-opacity="0.8"
                />
              )}
              <text x={LEFT - 6} y={cy - 16} fill={color} font-weight="600">
                <title>{label}</title>
                {fit(label, width - LEFT)}
              </text>
              {w.steps.map((step, si) => {
                const cx = LEFT + si * STEP
                const fill = colorOf(step.operation, order)
                const next = w.steps[si + 1]
                const unknown = step.rate.unknown === true
                const name = props.nameOf(step.operation)
                return (
                  <g>
                    {next === undefined ? null : (
                      <line
                        x1={cx + 6}
                        x2={cx + STEP - 6}
                        y1={cy}
                        y2={cy}
                        stroke={fill}
                        stroke-width={stroke(next.rate)}
                        stroke-dasharray={next.rate.unknown || next.rate.min !== next.rate.max ? "4 3" : undefined}
                      />
                    )}
                    <circle cx={cx} cy={cy} r="6" fill={unknown ? "none" : fill} stroke={fill} stroke-width="2">
                      <title>{`${name}: ${rateText(step.rate)} RPS`}</title>
                    </circle>
                    <text x={cx - 6} y={cy + 16} dy="0.32em">
                      <title>{name}</title>
                      {fit(name, STEP - 12)}
                    </text>
                    <text x={cx - 6} y={cy + 29} dy="0.32em" fill-opacity="0.7">
                      {fit(
                        `${rateText(step.rate)} RPS${step.via === undefined ? "" : ` · ${step.via}`}${unknown ? ` · ${t(props.lang, "shareAfterSmoke")}` : ""}`,
                        STEP - 12,
                      )}
                    </text>
                  </g>
                )
              })}
            </g>
          )
        })}
      </svg>
      {scenario.setup === undefined && scenario.teardown === undefined ? null : (
        <figcaption class="muted">
          {[scenario.setup && `setup: ${scenario.setup}`, scenario.teardown && `teardown: ${scenario.teardown}`]
            .filter(Boolean)
            .join(" · ")}
        </figcaption>
      )}
    </figure>
  )
}

/**
 * Сверху вниз от одного входа: вход с суммарными TPS → по колонке на workflow (подпись «имя · доля · TPS»
 * цветом транзакции) → шаги точками с названием и RPS. Толщина входящей линии — частота шага;
 * неизвестная доля — пунктир и пустая точка. Фоновые workflow — справа, без линии от входа.
 */
export function ScenarioGraph(props: { lang: Lang; scenario: Scenario; nameOf: (operation: string) => string }) {
  if (props.scenario.workflows.length > WIDE_AFTER) return <ScenarioRows {...props} />
  const { scenario } = props
  const order = scenario.operations.map((op) => op.operation)
  const columns = scenario.workflows
  const width = Math.max(COLUMN, columns.length * COLUMN)
  const height = TOP + 40 + Math.max(1, ...columns.map((w) => w.steps.length)) * ROW
  const maxRate = Math.max(1e-9, ...columns.flatMap((w) => w.steps.map((s) => s.rate.max)))
  const stroke = (rate: Rate) => 1.5 + (5 * (rate.min + rate.max)) / 2 / maxRate
  const entryX = (columns.filter((w) => !w.background).length * COLUMN) / 2 || COLUMN / 2
  return (
    <figure class="chart scenario">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width={width}
        height={height}
        role="img"
        aria-label={t(props.lang, "scenarioGraph")}
        font-size="11"
        fill="currentColor"
      >
        <circle cx={entryX} cy={16} r="6" fill="currentColor" />
        <text x={entryX + 12} y={16} dy="0.32em" font-weight="600">{`${short(scenario.rate)} TPS`}</text>
        {columns.map((w, wi) => {
          const cx = wi * COLUMN + COLUMN / 2
          const color = workflowColor(wi)
          const first = w.steps[0]
          return (
            <g>
              {w.background || first === undefined ? null : (
                <path
                  d={`M${entryX},22 C${entryX},${TOP - 10} ${cx},${TOP - 30} ${cx},${TOP + 34}`}
                  fill="none"
                  stroke={color}
                  stroke-width={stroke(first.rate)}
                  stroke-opacity="0.8"
                />
              )}
              <text
                x={cx}
                y={TOP}
                text-anchor="middle"
                fill={color}
                font-weight="600"
                paint-order="stroke"
                stroke="var(--background)"
                stroke-width="4"
                stroke-linejoin="round"
              >
                {`${w.name} · ${w.background ? t(props.lang, "background") : pct(w.share)} · ${short(w.rate)} TPS`}
              </text>
              {w.steps.map((step, si) => {
                const cy = TOP + 40 + si * ROW
                const fill = colorOf(step.operation, order)
                const next = w.steps[si + 1]
                const unknown = step.rate.unknown === true
                return (
                  <g>
                    {next === undefined ? null : (
                      <line
                        x1={cx}
                        x2={cx}
                        y1={cy + 6}
                        y2={cy + ROW - 6}
                        stroke={fill}
                        stroke-width={stroke(next.rate)}
                        stroke-dasharray={next.rate.unknown || next.rate.min !== next.rate.max ? "4 3" : undefined}
                      />
                    )}
                    <circle cx={cx} cy={cy} r="6" fill={unknown ? "none" : fill} stroke={fill} stroke-width="2">
                      <title>{`${props.nameOf(step.operation)}: ${rateText(step.rate)} RPS`}</title>
                    </circle>
                    <text x={cx + 12} y={cy} dy="0.32em">
                      {props.nameOf(step.operation)}
                    </text>
                    <text x={cx + 12} y={cy + 14} dy="0.32em" fill-opacity="0.7">
                      {`${rateText(step.rate)} RPS${step.via === undefined ? "" : ` · ${step.via}`}${unknown ? ` · ${t(props.lang, "shareAfterSmoke")}` : ""}`}
                    </text>
                  </g>
                )
              })}
            </g>
          )
        })}
      </svg>
      {scenario.setup === undefined && scenario.teardown === undefined ? null : (
        <figcaption class="muted">
          {[scenario.setup && `setup: ${scenario.setup}`, scenario.teardown && `teardown: ${scenario.teardown}`]
            .filter(Boolean)
            .join(" · ")}
        </figcaption>
      )}
    </figure>
  )
}

/**
 * Ступени плана столбцами: стопка операций в RPS с итогом над столбцом или транзакций в TPS.
 * Операции с неизвестной долей — бледнее.
 */
export function PlanLoad(props: {
  lang: Lang
  stages: ReadonlyArray<PlanLoadStage>
  scenario: Scenario
  mode: "operations" | "transactions"
  nameOf: (operation: string) => string
  fact?: Readonly<Record<string, number>>
}) {
  const order = props.scenario.operations.map((op) => op.operation)
  const layers = (stage: PlanLoadStage) =>
    props.mode === "operations"
      ? stage.operations.map((op) => ({
          key: op.operation,
          label: props.nameOf(op.operation),
          rate: op.rate,
          color: colorOf(op.operation, order),
          faint: op.unknown,
        }))
      : stage.workflows.map((w, i) => ({
          key: w.id,
          label: props.scenario.workflows[i]?.name ?? w.id,
          rate: w.rate,
          color: workflowColor(i),
          faint: false,
        }))
  const totals = props.stages.map((stage) => layers(stage).reduce((sum, l) => sum + l.rate, 0))
  const n = props.stages.length
  // Факт (итераций/с ступени) — только у транзакций: план бледно, факт жирной чертой.
  const fact = props.mode === "transactions" ? props.fact : undefined
  const legend = props.stages[0] === undefined ? [] : layers(props.stages[0])
  // Слоёв немного — подписи у последнего столбца справа, как в макете; иначе легенда под графиком.
  const frame = legend.length <= END_LABELS_MAX ? LABELED : FRAME
  const y = linear([...totals, ...Object.values(fact ?? {}), 0], frame.height - frame.bottom, frame.top + 12, {
    zero: true,
  })
  const x = bands(n, frame)
  const band = x.band
  const lastStage = props.stages.at(-1)
  const ends = (() => {
    if (lastStage === undefined) return []
    let base = 0
    return layers(lastStage).flatMap((layer) => {
      const mid = base + layer.rate / 2
      base += layer.rate
      return layer.rate > 0 ? [{ label: layer.label, color: layer.color, y: y.at(mid) }] : []
    })
  })()
  return (
    <figure class="chart">
      <Axes
        frame={frame}
        x={x}
        y={y}
        xLabel={t(props.lang, "stage")}
        yLabel={props.mode === "operations" ? "RPS" : "TPS"}
        xTicks={false}
      >
        {props.stages.map((stage, i) => {
          let base = 0
          return (
            <g>
              {layers(stage).map((layer) => {
                const from = base
                base += layer.rate
                return (
                  <rect
                    x={x.at(i) + band * 0.2}
                    width={band * 0.6}
                    y={y.at(base)}
                    height={Math.max(0, y.at(from) - y.at(base))}
                    fill={layer.color}
                    fill-opacity={fact !== undefined ? 0.35 : layer.faint ? 0.45 : 1}
                  >
                    <title>{`${layer.label}: ${short(layer.rate)}`}</title>
                  </rect>
                )
              })}
              {fact?.[stage.id] === undefined ? null : (
                <line
                  class="fact"
                  x1={x.at(i) + band * 0.12}
                  x2={x.at(i) + band * 0.88}
                  y1={y.at(fact[stage.id]!)}
                  y2={y.at(fact[stage.id]!)}
                  stroke="currentColor"
                  stroke-width="3"
                >
                  <title>{`${stage.id}: ${short(fact[stage.id]!)}`}</title>
                </line>
              )}
              <text
                x={x.at(i) + band / 2}
                y={y.at(Math.max(totals[i]!, fact?.[stage.id] ?? 0)) - 6}
                text-anchor="middle"
                font-weight="600"
              >
                {short(fact?.[stage.id] ?? totals[i]!)}
              </text>
              <text x={x.at(i) + band / 2} y={frame.height - frame.bottom + 14} text-anchor="middle">
                <title>{stage.id}</title>
                {fit(stage.id, band - 4)}
              </text>
            </g>
          )
        })}
        {frame === LABELED ? <EndLabels frame={frame} items={ends} /> : null}
      </Axes>
      {frame === LABELED ? null : (
        <figcaption>
          {legend.map((layer) => (
            <span class="legend">
              <i style={`background:${layer.color}`} />
              {layer.label}
            </span>
          ))}
        </figcaption>
      )}
    </figure>
  )
}
