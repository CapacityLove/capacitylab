// Сравнение двух прогонов /account/compare: кривая ёмкости, p95 по операциям и таблица изменений.
import {
  COMPARE_METRICS,
  type CompareMetric,
  type CompareWarning,
  type OperationChange,
} from "../../shared/analysis/views/compare"
import { CapacityChart, DeltaChip, OpName, Spark, type CapacitySeries } from "./charts"
import { t, type Lang } from "./i18n"
import { formatNumber, formatShare, formatTps } from "../../shared/views/units"
import { fit, spreadLabels } from "./svg"
import { Icon } from "./icon"
import { type serverMetricChanges, unitText } from "../../shared/analysis/views/server-metrics"
import { raw } from "hono/html"
import { DIFF_BLOCK_CSS, diffBlockHtml } from "../../shared/analysis/views/diff-block"
import type { DiffFinding, RunComparison } from "../../shared/analysis/views/diff"

const DRAWN_ON_COMPARE: ReadonlySet<DiffFinding["rule"]> = new Set(["limit_change", "stage_latency", "latency_change"])
import type { findingChart } from "../../shared/analysis/views/diff-chart"
import { Layout, page } from "./layout"
import type { ShellView } from "./nav"

export type CompareView = {
  readonly base: { readonly id: string; readonly label: string }
  readonly run: { readonly id: string; readonly label: string }
  readonly series: ReadonlyArray<CapacitySeries>
  readonly changes: ReadonlyArray<OperationChange>
  readonly warnings: ReadonlyArray<CompareWarning>
  /** Хост прогона — рядом с заголовком. */
  readonly host: string
  /** Выдержанная частота (у поиска без провала — нижняя граница) и доля ошибок: база, прогон. */
  readonly held: readonly [Held | null, Held | null]
  readonly errors: readonly [number | null, number | null]
  /** p95, p99 или ошибки — для графиков и таблицы. */
  readonly metric: CompareMetric
  /** Порог SLO второго прогона по выбранной метрике (мс или %), горизонтальной линией; нет условия — null. */
  readonly slo?: number | null
  /** Закрытые прогоны того же хоста для списков «База» и «Сравнить с». */
  readonly choices: ReadonlyArray<{ readonly id: string; readonly label: string }>
  /** Медианы показателей серверов на ступенях с одной частотой. */
  readonly serverMetrics?: ReturnType<typeof serverMetricChanges>
  /** Выводы между прогонами и факторы (run-comparison), над кривой ёмкости. */
  readonly diff?: {
    readonly comparison: RunComparison
    readonly summary: Parameters<typeof findingChart>[1]
    readonly names: Readonly<Record<string, string>>
  }
}

export type Held = { readonly tps: number; readonly lowerBound: boolean }

/** Сколько операций на графике p95: самые изменившиеся, остальные — в таблице. */
const SLOPE_OPERATIONS = 8

/** Мс — целые от 100, доли ошибок — с одним знаком. */
const ms = (lang: Lang, v: number | null) => (v === null ? "" : formatNumber(v, lang, v >= 100 ? 0 : 1))

const METRIC_WORD: Record<CompareMetric, { ru: string; en: string }> = {
  p95: { ru: "p95", en: "p95" },
  p99: { ru: "p99", en: "p99" },
  errors: { ru: "Ошибки", en: "Errors" },
}
const metricWord = (lang: Lang, metric: CompareMetric) => METRIC_WORD[metric][lang]
/** Единица столбцов: мс или %. */
const unitOf = (lang: Lang, metric: CompareMetric) => (metric === "errors" ? "%" : lang === "ru" ? "мс" : "ms")

const compareHref = (base: string, run: string, metric: CompareMetric) =>
  `/account/compare?run=${encodeURIComponent(base)}&run=${encodeURIComponent(run)}${metric === "p95" ? "" : `&metric=${metric}`}`

/** «R7 · база» ▾ → «R9» ▾ и p95 / p99 / Ошибки. Список меняет адрес сразу (cabinet.js), без JS — кнопкой. */
function ComparePicker(props: { lang: Lang; view: CompareView }) {
  const { lang, view } = props
  const options = (selected: string, suffix: string) => {
    const list = view.choices.some((c) => c.id === selected)
      ? view.choices
      : [{ id: selected, label: selected === view.base.id ? view.base.label : view.run.label }, ...view.choices]
    return list.map((c) => (
      <option value={c.id} selected={c.id === selected}>
        {c.label}
        {c.id === selected ? suffix : ""}
      </option>
    ))
  }
  return (
    <div class="compare-picker">
      <form method="get" action="/account/compare" data-autosubmit>
        <select name="run" aria-label={t(lang, "baseline")}>
          {options(view.base.id, ` · ${t(lang, "baseline")}`)}
        </select>
        <Icon name="arrow-right" size={16} />
        <select name="run" aria-label={t(lang, "compare")}>
          {options(view.run.id, "")}
        </select>
        {view.metric === "p95" ? null : <input type="hidden" name="metric" value={view.metric} />}
        <noscript>
          <button type="submit" class="outline-button">
            {t(lang, "compare")}
          </button>
        </noscript>
      </form>
      <nav class="segmented-links" aria-label={t(lang, "compare")}>
        {COMPARE_METRICS.map((metric) => (
          <a
            href={compareHref(view.base.id, view.run.id, metric)}
            aria-current={metric === view.metric ? "page" : undefined}
          >
            {metricWord(lang, metric)}
          </a>
        ))}
      </nav>
    </div>
  )
}

const warningText = (lang: Lang, w: CompareWarning): string => {
  const ru = lang === "ru"
  switch (w.kind) {
    case "other_host":
      return ru ? `Разные хосты: ${w.base} и ${w.run}.` : `Different hosts: ${w.base} and ${w.run}.`
    case "smoke":
      return ru
        ? `${w.label} — smoke: о ёмкости сравнение не говорит.`
        : `${w.label} is a smoke run: the comparison says nothing about capacity.`
    case "overlapped":
      return ru
        ? `${w.label} шёл одновременно с другим прогоном на тот же хост.`
        : `${w.label} ran at the same time as another run on the same host.`
    case "other_scenario":
      return ru ? "Разные сценарии LOAD/." : "Different LOAD/ scenarios."
  }
}

/** Метрика по операциям: отрезок от базы к прогону на операцию, шкала — от меньшего значения к большему. */
function Slope(props: {
  lang: Lang
  label: string
  base: string
  run: string
  changes: ReadonlyArray<OperationChange>
}) {
  const pairs = props.changes.filter((c) => c.base !== null && c.run !== null).slice(0, SLOPE_OPERATIONS)
  if (pairs.length === 0) return null
  const width = 420
  const values = pairs.flatMap((c) => [c.base!, c.run!])
  const lo = Math.min(...values)
  const hi = Math.max(...values)
  const pad = Math.max((hi - lo) * 0.1, hi * 0.02, 1)
  const height = 60 + pairs.length * 22
  const top = 14
  const bottom = height - 22
  const y = (v: number) => bottom - ((v - (lo - pad)) / (hi - lo + 2 * pad)) * (bottom - top)
  const left = spreadLabels(
    pairs.map((c) => y(c.base!)),
    13,
    bottom,
  )
  const right = spreadLabels(
    pairs.map((c) => y(c.run!)),
    13,
    bottom,
  )
  return (
    <figure class="chart">
      <svg
        viewBox={`0 0 ${width} ${Math.max(height, ...right, ...left) + 4}`}
        role="img"
        aria-label={props.label}
        font-size="11"
        fill="currentColor"
        style="max-width:420px"
      >
        <text x="110" y={height - 4} text-anchor="middle" fill-opacity="0.7">
          {props.base}
        </text>
        <text x={width - 130} y={height - 4} text-anchor="middle" fill-opacity="0.7">
          {props.run}
        </text>
        {pairs.map((c, i) => (
          <g>
            <line
              x1="110"
              x2={width - 130}
              y1={y(c.base!)}
              y2={y(c.run!)}
              stroke={c.color ?? "currentColor"}
              stroke-opacity="0.8"
            />
            <circle cx="110" cy={y(c.base!)} r="3" />
            <circle cx={width - 130} cy={y(c.run!)} r="3" />
            <text x="102" y={left[i]} dy="0.32em" text-anchor="end" fill-opacity="0.7">
              {ms(props.lang, c.base)}
            </text>
            <text x={width - 122} y={right[i]} dy="0.32em">
              <title>{c.operation}</title>
              {`${fit(c.operation, 80)} ${ms(props.lang, c.run)}`}
            </text>
          </g>
        ))}
      </svg>
    </figure>
  )
}

/** Порог SLO пунктиром поперёк графика с подписью «SLO 800 мс». */
function sloOf(lang: Lang, view: CompareView): { value: number; label: string } | undefined {
  if (view.slo == null) return undefined
  const value = view.slo
  return {
    value,
    label: `SLO ${view.metric === "errors" ? formatShare(value / 100, lang) : `${formatNumber(value, lang)} ${unitOf(lang, view.metric)}`}`,
  }
}

/** «a → b»; нет одной из сторон — «—». */
const pair = (a: number | null, b: number | null, text: (v: number) => string) =>
  a === null || b === null ? "—" : `${text(a)} → ${text(b)}`

export function comparePage(lang: Lang, view: CompareView, shell?: ShellView): string {
  const title = t(lang, "compareTitle")
  const [heldA, heldB] = view.held
  // Нижнюю границу поиска в процентах не сравнивают (`heldIsLowerBound`).
  const change =
    heldA === null || heldB === null || heldA.tps === 0 || heldA.lowerBound || heldB.lowerBound
      ? "—"
      : heldA.tps === heldB.tps
        ? lang === "ru"
          ? "0\u00a0%"
          : "0%"
        : `${heldB.tps > heldA.tps ? "+" : "−"}${formatShare(Math.abs(heldB.tps - heldA.tps) / heldA.tps, lang)}`
  const names = view.diff?.names ?? {}
  const diffHtml =
    view.diff === undefined
      ? ""
      : diffBlockHtml(view.diff.comparison, view.diff.summary, lang, {
          all: true,
          // Кривая ёмкости и «было → стало» по операциям ниже уже рисуют предел, удержания и p95 операций.
          drawnElsewhere: DRAWN_ON_COMPARE,
          // Адрес, smoke, пересечение и другой LOAD/ страница называет в предупреждениях выше.
          omitFactor: (f) =>
            f.kind === "other_scenario" ||
            (f.kind === "not_comparable" && ["other_origin", "smoke", "overlapped"].includes(f.reason)),
          rate: (perSecond) => `${formatTps(perSecond, lang)} TPS`,
          name: (id) => names[id] ?? id,
        })
  const heldText = (h: Held) => `${h.lowerBound ? "≥\u00a0" : ""}${formatTps(h.tps, lang)}`
  return page(
    <Layout lang={lang} title={`${view.run.label} / ${view.base.label}`} shell={shell}>
      <header class="run-head">
        <h1>
          {title} <span class="muted">{view.host}</span>
        </h1>
      </header>
      <ComparePicker lang={lang} view={view} />
      {view.warnings.length === 0 ? null : (
        <ul>
          {view.warnings.map((w) => (
            <li class="warn">{warningText(lang, w)}</li>
          ))}
        </ul>
      )}
      <dl class="figures">
        <div>
          <dt>{t(lang, "held")}</dt>
          <dd>{heldA === null || heldB === null ? "—" : `${heldText(heldA)} → ${heldText(heldB)} TPS`}</dd>
        </div>
        <div>
          <dt>{t(lang, "change")}</dt>
          <dd>{change}</dd>
        </div>
        <div>
          <dt>{t(lang, "errors")}</dt>
          <dd>{pair(view.errors[0], view.errors[1], (v) => formatShare(v, lang))}</dd>
        </div>
      </dl>
      {diffHtml === "" ? null : (
        <section class="diff">
          <style>{raw(DIFF_BLOCK_CSS)}</style>
          <h2>{t(lang, "whatChanged")}</h2>
          {raw(diffHtml)}
        </section>
      )}
      {view.serverMetrics === undefined ? null : (
        <section>
          <h2>{lang === "ru" ? "Показатели серверов" : "Server metrics"}</h2>
          <table>
            <tr>
              <th>{lang === "ru" ? "Ряд" : "Series"}</th>
              <th>TPS</th>
              <th>{view.base.label}</th>
              <th>{view.run.label}</th>
            </tr>
            {view.serverMetrics.map((row) => (
              <tr>
                <td>
                  <code>{row.series}</code>
                </td>
                <td>{row.rps === undefined ? "—" : formatTps(row.rps, lang)}</td>
                <td>{unitText(row.base, row.unit)}</td>
                <td>{unitText(row.run, row.unit)}</td>
              </tr>
            ))}
          </table>
        </section>
      )}
      {view.series.some((s) => s.points.length > 0) ? (
        <section>
          <h2>{t(lang, "capacity")}</h2>
          <CapacityChart
            lang={lang}
            series={view.series}
            slo={sloOf(lang, view)}
            yLabel={`${metricWord(lang, view.metric)}, ${unitOf(lang, view.metric)}`}
          />
        </section>
      ) : null}
      {view.changes.some((c) => c.base !== null && c.run !== null) ? (
        <section>
          <h2>
            {lang === "ru"
              ? `${metricWord(lang, view.metric)} по операциям`
              : `${metricWord(lang, view.metric)} by operation`}
          </h2>
          <Slope
            lang={lang}
            label={metricWord(lang, view.metric)}
            base={view.base.label}
            run={view.run.label}
            changes={view.changes}
          />
        </section>
      ) : null}
      <h2>{t(lang, "operations")}</h2>
      <div class="table-scroll">
        <table class="operations">
          <thead>
            <tr>
              <th>{t(lang, "operation")}</th>
              <th>
                {view.base.label}, {unitOf(lang, view.metric)}
              </th>
              <th>
                {view.run.label}, {unitOf(lang, view.metric)}
              </th>
              <th>{t(lang, "change")}</th>
              <th>{t(lang, "lastRuns")}</th>
            </tr>
          </thead>
          <tbody>
            {view.changes.map((c) => (
              <tr>
                <th>
                  <OpName name={c.operation} color={c.color} />
                </th>
                <td>{ms(lang, c.base)}</td>
                <td>{ms(lang, c.run)}</td>
                <td>
                  <DeltaChip pct={c.pct} />
                </td>
                <td>
                  <Spark values={c.spark} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Layout>,
  )
}
