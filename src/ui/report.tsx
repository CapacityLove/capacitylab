// Анализ /reports/:id: графики на компонентах, затем разделы отчёта shared/analysis/report.ts (уже экранированные).
import { raw } from "hono/html"
import type { StageMark, ViewPoint, StepCell } from "../../shared/analysis/views/run"
import { OpName } from "./charts"
import { PALETTE, xyOf, type ChartSpec, type ChartsData as ChartsJson, type Variant } from "./chart-option"
import { ChartsData, EChart } from "./echart"
import { t, type Lang } from "./i18n"
import { Layout, page, type LayoutMode } from "./layout"
import type { ShellView } from "./nav"

export type AnalysisView = {
  readonly id: string
  readonly headerHtml: string
  readonly bodyHtml: string
  readonly plan: ReadonlyArray<ViewPoint>
  readonly fact: ReadonlyArray<ViewPoint>
  readonly stages: ReadonlyArray<StageMark>
  readonly latency: { readonly med: ReadonlyArray<ViewPoint>; readonly p99: ReadonlyArray<ViewPoint> }
  readonly workflows: ReadonlyArray<{
    readonly id: string
    readonly plan: ReadonlyArray<ViewPoint>
    readonly iterations?: number
    readonly p95?: number
  }>
  /** Ось X графиков — время суток: начало нагрузки и пояс (без пояса — UTC). */
  readonly clock?: { readonly start: number; readonly tz: string }
  readonly matrix: {
    readonly stages: ReadonlyArray<string>
    readonly rows: ReadonlyArray<{
      readonly operation: string
      readonly color?: string
      readonly cells: ReadonlyArray<StepCell | null>
    }>
  }
}

const one = (spec: ChartSpec): ReadonlyArray<Variant> => [{ when: {}, spec }]

/** Графики анализа (ECharts): нагрузка, время ответа и план каждого сценария. */
function analysisCharts(lang: Lang, view: AnalysisView): ChartsJson {
  const until = Math.max(0, ...view.plan.map((p) => p.t), ...view.fact.map((p) => p.t))
  return {
    lang,
    ...(view.clock === undefined ? {} : { clock: view.clock }),
    charts: {
      load: one({
        type: "time",
        y: [t(lang, "rps")],
        shade: view.stages
          .filter((s) => s.shortfall === true)
          .map((s) => ({ from: s.from, to: s.to, label: t(lang, "shortfall") })),
        series: [
          { name: t(lang, "plan"), role: "plan", data: xyOf(view.plan) },
          { name: t(lang, "fact"), color: PALETTE[0]!, data: xyOf(view.fact) },
        ],
      }),
      ...(view.latency.p99.length > 0
        ? {
            latency: one({
              type: "time",
              y: [t(lang, "latencyMs")],
              until,
              series: [
                ...(view.latency.med.length > 0
                  ? [{ name: "p50", color: PALETTE[0]!, data: xyOf(view.latency.med) }]
                  : []),
                { name: "p99", color: PALETTE[1]!, data: xyOf(view.latency.p99) },
              ],
            }),
          }
        : {}),
      ...Object.fromEntries(
        view.workflows.map((w, i) => [
          `workflow-${i}`,
          one({
            type: "time",
            y: [t(lang, "rps")],
            series: [{ name: t(lang, "plan"), role: "plan", data: xyOf(w.plan) }],
          }),
        ]),
      ),
    },
  }
}

const ms = (v: number) => (v >= 100 ? `${Math.round(v)} ms` : `${Number(v.toFixed(1))} ms`)

/** Сортировка, поиск шага и время суток; тот же текст встроен в файл `--report`. */
const REPORT_VIEW_JS = "/report-view.js"

export function analysisPage(
  lang: Lang,
  view: AnalysisView,
  shell?: ShellView,
  options?: { readonly runHref?: string; readonly mode?: LayoutMode },
): string {
  const mode = options?.mode ?? "cabinet"
  const runHref = options?.runHref ?? `/account/runs/${encodeURIComponent(view.id)}`
  const charts = analysisCharts(lang, view)
  return page(
    <Layout
      lang={lang}
      title={`${t(lang, "analysis")} ${view.id.slice(0, 8)}`}
      shell={mode === "cabinet" ? shell : undefined}
      mode={mode}
    >
      <h1>{t(lang, "analysis")}</h1>
      {raw(view.headerHtml)}
      <p>
        <a href={runHref}>{`${t(lang, "run")} ${view.id.slice(0, 8)}`}</a>
        {mode === "cabinet" ? (
          <>
            {" · "}
            <a href={`/reports/${encodeURIComponent(view.id)}/tables.zip`} download>
              {t(lang, "tablesCsv")}
            </a>
          </>
        ) : null}
      </p>
      <ChartsData data={charts} live={mode !== "shared-static"} />
      <EChart id="load" data={charts} variants={charts.charts.load} />
      {charts.charts.latency === undefined ? null : (
        <EChart id="latency" data={charts} variants={charts.charts.latency} />
      )}
      {view.workflows.length > 1 ? (
        <section>
          <h2>{t(lang, "byScenario")}</h2>
          {view.workflows.map((workflow, i) => (
            <article>
              <h3>{workflow.id}</h3>
              <p>
                {[
                  workflow.iterations === undefined ? "" : `${workflow.iterations} it`,
                  workflow.p95 === undefined ? "" : `p95 ${ms(workflow.p95)}`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              <EChart id={`workflow-${i}`} data={charts} variants={charts.charts[`workflow-${i}`]} />
            </article>
          ))}
        </section>
      ) : null}
      {view.matrix.rows.length > 0 && view.matrix.stages.length > 1 ? (
        <section>
          <h2>{t(lang, "stagesBySteps")}</h2>
          <div class="table-scroll">
            <table>
              <thead>
                <tr>
                  <th />
                  {view.matrix.stages.map((stage) => (
                    <th>{stage}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {view.matrix.rows.map((row) => (
                  <tr>
                    <th>
                      <OpName name={row.operation} color={row.color} />
                    </th>
                    {row.cells.map((cell) => (
                      <td>
                        {cell === null
                          ? ""
                          : `${ms(cell.p95)} · ${cell.requests} · ${(cell.failedRate * 100).toFixed(1)}%`}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
      {raw(view.bodyHtml)}
      {mode === "cabinet" ? <script type="module" src={REPORT_VIEW_JS} /> : null}
    </Layout>,
  )
}

/**
 * Анализа нет: прогон ещё идёт — ссылка на вид прогона; сорван или остановлен без сводки — сколько списано
 * (`charge`, строка shared/analysis/report.ts chargeLine).
 */
export function pendingAnalysisPage(
  lang: Lang,
  id: string,
  charge?: string,
  shell?: ShellView,
  options?: { readonly runHref?: string; readonly mode?: LayoutMode; readonly over?: boolean },
): string {
  const mode = options?.mode ?? "cabinet"
  const runHref = options?.runHref ?? `/account/runs/${encodeURIComponent(id)}`
  const finished = charge !== undefined || options?.over === true
  return page(
    <Layout lang={lang} title={t(lang, "analysis")} shell={mode === "cabinet" ? shell : undefined} mode={mode}>
      <p>
        {finished ? t(lang, "noAnalysis") : t(lang, "noAnalysisYet")}{" "}
        <a href={runHref}>{`${t(lang, "run")} ${id.slice(0, 8)}`}</a>
      </p>
      {charge === undefined ? null : <p>{charge}</p>}
    </Layout>,
  )
}
