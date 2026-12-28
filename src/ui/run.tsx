// Вид прогона /account/runs/:id по макету (cabinet-layout, «Прогон»): шапка с номером и тегами, ход с
// полосой и подсказкой, итог — вердикт, «Анализ», графики с видом из адреса и таблица операций.
import { LOAD_CHARTS_CSS } from "../../shared/analysis/views/load-charts"
import type { SegmentData } from "../../shared/analysis/segment"
import type { Insight } from "../../shared/analysis/views/insights"
import type { ChartView, Column, OperationRow } from "../../shared/analysis/views/run-detail"
import { viewHref } from "../../shared/analysis/views/run-detail"
import type { StageMark, RunState, ViewPoint } from "../../shared/analysis/views/run"
import { notesHtml, type RunMark } from "../../shared/analysis/note"
import { searchHref } from "../../shared/views/search"
import { OpName } from "./charts"
import { ChartsData, EChart } from "./echart"
import { defaultView, runChartsData, VIEW_PARAM } from "./run-charts"
import { Icon } from "./icon"
import { formatSpan } from "../../shared/views/time"
import { formatNumber, formatRate, formatShare, formatTps, inUnit, type RateUnit } from "../../shared/views/units"
import type { LimitEstimate, Verdict } from "../../shared/analysis/views/verdict"
import { roomsText } from "../../shared/analysis/search-answer"
import { ScenarioBlock, Variant, viewLinkAttrs, type PlanView } from "./plan-view"
import { InsightLine } from "./insights"
import { raw } from "hono/html"
import { DIFF_BLOCK_CSS, diffBlockHtml } from "../../shared/analysis/views/diff-block"
import type { RunComparison } from "../../shared/analysis/views/diff"
import type { findingChart } from "../../shared/analysis/views/diff-chart"
import { t, type Lang, type Word } from "./i18n"
import { Layout, page, type LayoutMode } from "./layout"
import type { ShellView } from "./nav"

export type RunOperationRow = OperationRow & { readonly name: string; readonly color?: string }

/** Адрес вида с режимом нагрузки по плану (`plan=transactions`). */
const planModeHref = (href: string, mode: "operations" | "transactions"): string =>
  mode === "operations" ? href : `${href}${href.includes("?") ? "&" : "?"}plan=transactions`

export type RunView = {
  /** Пояс клиента: время шапки в нём, с подписью. */
  readonly tz: string
  /** Граф сценария и нагрузка по плану (scenario-funnel): у прогонов с планом. */
  readonly scenario?: Pick<PlanView, "scenario" | "stages" | "mode" | "names" | "fact">
  readonly id: string
  /** «R7»; у прогонов до номеров — начало id. */
  readonly label: string
  /** Заголовок сценария (`info.title`). */
  readonly title?: string
  /** Заметка владельца, в разметке; отметки — на графиках и списком. */
  readonly note?: string
  readonly marks?: ReadonlyArray<RunMark>
  readonly status: "starting" | "armed" | "running" | "stopping" | "done" | "failed" | "stopped"
  readonly state: RunState
  readonly createdAt: number
  /** Начало нагрузки (выдача задания), от него считаются секунды графиков; нет — графики в секундах. */
  readonly startedAt?: number
  readonly tags: ReadonlyArray<string>
  /** Сводку прислал клиент со своей машины. */
  readonly source?: "own_machine"
  /** Ключ `private_reports`: только статус, время, цена, теги и «Остановить». */
  readonly private: boolean
  readonly target: string
  readonly durationS: number
  /** Цена в долларах: `$0.05`. */
  readonly price: string
  /** Доля пройденного времени, пока прогон идёт. */
  readonly progress?: number
  readonly plan: ReadonlyArray<ViewPoint>
  readonly fact: ReadonlyArray<ViewPoint>
  readonly stages: ReadonlyArray<StageMark>
  readonly latency?: { readonly med: ReadonlyArray<ViewPoint>; readonly p99: ReadonlyArray<ViewPoint> }
  readonly peak: number
  /** Конец прогона, если он закончился: для времени шапки «14:20–14:24». */
  readonly finishedAt?: number
  /** «Сейчас» запроса: год в дате шапки показывается, только если он другой. */
  readonly now: number
  /** Итог: запросы, доля ошибок и вердикт данными (shared/analysis/views/verdict.ts). */
  readonly result?: {
    readonly requests: number
    readonly failedRate: number
    readonly verdict: Verdict | null
    readonly estimate?: LimitEstimate | null
  }
  /** Ход: запросов/с сейчас, запросов и доля ошибок с начала. */
  readonly live?: {
    readonly rps: number
    readonly requests: number
    readonly inFlight: number
    readonly failedRate: number
    /** Провалы по причинам из снимка (live-failures): `play: 3 failed — media: token ×3`. */
    readonly failures?: ReadonlyArray<string>
    /** Ряды (live-series): транзакций/с за последние 5 s и с начала; без них — запросы, как раньше. */
    readonly tps?: number
    readonly transactions?: number
  }
  /** Единицы частоты транзакций клиента (cookie `units`). */
  readonly units: RateUnit
  /**
   * Ряды транзакций и операций (live-series): «Нагрузка» по разрезу из адреса и p95 операций во времени. Частоты —
   * в секунду; план — в TPS для транзакций и в RPS для остальных разрезов. Без рядов — графики как раньше.
   */
  readonly series?: {
    readonly plan: ReadonlyArray<ViewPoint>
    readonly layers: ReadonlyArray<{
      readonly name: string
      readonly color: string
      readonly values: ReadonlyArray<ViewPoint>
    }>
    readonly total: ReadonlyArray<ViewPoint>
    readonly latency: ReadonlyArray<{
      readonly name: string
      readonly color: string
      readonly muted?: boolean
      readonly values: ReadonlyArray<{ readonly t: number; readonly v: number | null }>
    }>
    /** Границы ступеней поиска: начало и уровень («16 games»). */
    readonly marks?: ReadonlyArray<{ readonly t: number; readonly label: string }>
    readonly handles: boolean
  }
  /** Те же ряды по каждому разрезу «Нагрузки»: данные всех разрезов в JSON графиков, клиент переключает. */
  readonly seriesCuts?: Partial<Record<ChartView["loadCut"], NonNullable<RunView["series"]>>>
  /** Точки времени закончившегося прогона для выделения отрезка. */
  readonly segment?: SegmentData
  readonly insights?: ReadonlyArray<Insight>
  /** Показатели серверов клиента: готовый экранированный раздел. */
  readonly serverMetricsHtml?: string
  /** Сравнение с базой прогона (run-comparison): факторы и выводы; нет базы или публичная ссылка — нет. */
  readonly diff?: {
    readonly baseId: string
    readonly baseLabel: string
    readonly comparison: RunComparison
    readonly summary: Parameters<typeof findingChart>[1]
  }
  readonly hint?: Insight | null
  /** Онлайн-сигналы хода: queue_buildup, attribution, generator_degraded. */
  readonly signals?: Record<string, unknown>
  /** Вид графиков из адреса и есть ли у ступеней шаги (для оси «ступени» времени ответа). */
  readonly view: ChartView
  readonly hasStageSteps: boolean
  readonly stageLoad: ReadonlyArray<{ readonly id: string; readonly rate: number }>
  readonly stageLatency: {
    readonly stages: ReadonlyArray<string>
    readonly series: ReadonlyArray<{
      readonly id: string
      readonly name: string
      readonly handle: string
      readonly color?: string
      readonly muted?: boolean
      readonly values: ReadonlyArray<number | null>
    }>
  }
  /**
   * «Нагрузка» прогона с комнатами (game-series): комнаты в игре ступенькой (`unit` — как их зовёт сценарий),
   * ходов/с и сообщений/с. Нет — график как раньше.
   */
  readonly game?: {
    readonly unit?: string
    readonly rooms: ReadonlyArray<ViewPoint>
    readonly moves: ReadonlyArray<ViewPoint>
    readonly messages: ReadonlyArray<ViewPoint>
  }
  readonly operations: ReadonlyArray<RunOperationRow>
  readonly columns: ReadonlyArray<Column>
  readonly hasReport: boolean
  readonly baselineId?: string
  /** Задан для публичной ссылки (`/s/<token>`): изолированный вид одного прогона без кабинета, цены и форм. */
  readonly shareBase?: string
}

export type RunShareBarView = {
  readonly runId: string
  readonly url: string | null
}

const titleOf = (lang: Lang, view: RunView) =>
  view.shareBase !== undefined
    ? (view.title ?? `${t(lang, "run")} ${view.id.slice(0, 8)}`)
    : view.title === undefined
      ? `${t(lang, "run")} ${view.label}`
      : `${view.label} · ${view.title}`

/** Прогон идёт или запускается: страница слушает поток. */
export const isActiveView = (view: RunView) =>
  view.status === "starting" || view.status === "armed" || view.status === "running" || view.status === "stopping"

/**
 * Панель управления публичной ссылкой на `/account/runs/:id`: живёт вне `#run-body`, чтобы живые патчи SSE
 * не сбрасывали выделение и кнопки.
 */
function RunShareBar(props: { lang: Lang; share: RunShareBarView }) {
  const { lang, share } = props
  const base = `/account/runs/${encodeURIComponent(share.runId)}/share`
  return (
    <div id="run-share" class="run-share">
      <details class="view-menu share-pop">
        <summary class="icon-button" aria-label={t(lang, "share")} title={t(lang, "share")}>
          <Icon name="share-2" size={18} />
        </summary>
        <div class="menu share-menu">
          {share.url === null ? (
            <form method="post" action={base} data-inplace="run-share">
              <button type="submit" class="outline-button">
                <Icon name="link" size={16} /> {t(lang, "share")}
              </button>
            </form>
          ) : (
            <>
              <code class="share-url" title={t(lang, "shareLinkLabel")}>
                {share.url}
              </code>
              <button
                type="button"
                class="icon-button"
                data-copy={share.url}
                aria-label={t(lang, "copy")}
                title={t(lang, "copy")}
              >
                <Icon name="copy" size={16} />
              </button>
              <form method="post" action={`${base}/rotate`} data-inplace="run-share">
                <button
                  type="submit"
                  class="icon-button"
                  aria-label={t(lang, "shareRotate")}
                  title={t(lang, "shareRotate")}
                >
                  <Icon name="refresh-cw" size={16} />
                </button>
              </form>
              <form method="post" action={`${base}/revoke`} data-inplace="run-share">
                <button
                  type="submit"
                  class="icon-button"
                  aria-label={t(lang, "shareRevoke")}
                  title={t(lang, "shareRevoke")}
                >
                  <Icon name="link-off" size={16} />
                </button>
              </form>
            </>
          )}
        </div>
      </details>
    </div>
  )
}

/**
 * Страница прогона. Пока прогон идёт, `data-init` открывает поток `/live` — адрес берётся из `location`
 * (с видом графиков), в выражении нет данных прогона. Поток заменяет `#run-body` целиком.
 */
export function runPage(lang: Lang, view: RunView, shell?: ShellView, share?: RunShareBarView): string {
  const shared = view.shareBase !== undefined
  const active = isActiveView(view)
  const mode: LayoutMode = shared ? (active ? "shared-live" : "shared-static") : "cabinet"
  return page(
    <Layout lang={lang} title={titleOf(lang, view)} shell={shared ? undefined : shell} mode={mode}>
      {active ? <div id="run-live" data-init="@get(location.pathname + '/live' + location.search)" /> : null}
      {!shared && share !== undefined ? <RunShareBar lang={lang} share={share} /> : null}
      <RunBody lang={lang} view={view} />
      {shared ? (
        <footer class="shared-footer muted">
          {t(lang, "poweredBy")} <a href="https://capacitylab.dev">CapacityLab</a>
        </footer>
      ) : null}
    </Layout>,
  )
}

/** Единая 404-страница для всех недействительных/отозванных публичных ссылок `/s/:token*` без скриптов. */
export function sharedNotFoundPage(lang: Lang): string {
  return page(
    <Layout lang={lang} title={t(lang, "run")} mode="shared-static">
      <p class="muted">{t(lang, "shareNotFound")}</p>
    </Layout>,
  )
}

/** Фрагмент `#run-body` при отзыве/замене/удалении во время открытого потока `/s/:token/live`. */
export const sharedRevokedBodyHtml = (lang: Lang): string =>
  String(
    <section id="run-body">
      <p class="muted">{t(lang, "shareRevoked")}</p>
    </section>,
  )

/** Фрагмент для потока: то же тело, что на странице, но без серверного SVG графиков — их держит и обновляет public/charts.js. */
export const runBodyHtml = (lang: Lang, view: RunView): string => String(<RunBody lang={lang} view={view} stream />)

type ViewOption<F extends keyof ChartView = keyof ChartView> = {
  readonly word: Word
  readonly field: F
  readonly value: ChartView[F]
}

/** Меню вида графика: варианты ссылками, выбранный отмечен; со скриптом — переключение на месте. */
function ViewMenu(props: { lang: Lang; view: RunView; options: ReadonlyArray<ViewOption> }) {
  const path = props.view.shareBase ?? `/account/runs/${encodeURIComponent(props.view.id)}`
  const fallback = defaultView(props.view.hasStageSteps)
  return (
    <details class="view-menu">
      <summary aria-label={t(props.lang, "chartView")} title={t(props.lang, "chartView")}>
        <Icon name="sliders-horizontal" size={16} />
      </summary>
      <ul class="menu">
        {props.options.map((o) => (
          <li>
            <a
              href={viewHref(path, { ...props.view.view, [o.field]: o.value }, props.view.hasStageSteps)}
              aria-current={props.view.view[o.field] === o.value ? "true" : undefined}
              {...viewLinkAttrs(VIEW_PARAM[o.field], o.value, fallback[o.field])}
            >
              {t(props.lang, o.word)}
            </a>
          </li>
        ))}
      </ul>
    </details>
  )
}

/**
 * Графики прогона (ECharts): данные всех вариантов вида одним JSON, на месте графика — SVG выбранного вида;
 * public/charts.js рисует живой график и переключает вид без запроса.
 */
function RunCharts(props: { lang: Lang; view: RunView; stream?: boolean }) {
  const { lang, view } = props
  const data = runChartsData(lang, view)
  const axis: ReadonlyArray<ViewOption> = [
    { word: "axisTime", field: "load", value: "time" },
    { word: "axisStages", field: "load", value: "stages" },
  ]
  const cut = (loadCut: ChartView["loadCut"]): ViewOption => ({
    word: loadCut === "transactions" ? "cutTransactions" : loadCut === "operations" ? "cutOperations" : "cutHandles",
    field: "loadCut",
    value: loadCut,
  })
  const seriesTime = view.game === undefined && view.series !== undefined
  const loadOptions: ReadonlyArray<ViewOption> = [
    ...(view.stageLoad.length > 0 ? axis : []),
    ...(seriesTime
      ? [
          cut("transactions"),
          cut("operations"),
          ...(view.series!.handles ? [cut("handles")] : []),
          { word: "viewStack", field: "loadView", value: "stack" } as ViewOption,
          { word: "viewLines", field: "loadView", value: "lines" } as ViewOption,
        ]
      : []),
  ]
  return (
    <>
      <ChartsData data={data} live={view.shareBase === undefined || isActiveView(view)} />
      <section class="chart-block">
        <header>
          <h2>{t(lang, "load")}</h2>
          {loadOptions.length > 0 ? <ViewMenu lang={lang} view={view} options={loadOptions} /> : null}
        </header>
        <EChart id="load" data={data} variants={data.charts.load} ssr={props.stream !== true} />
        {view.game === undefined ? null : (
          <EChart id="load-rate" data={data} variants={data.charts["load-rate"]} ssr={props.stream !== true} />
        )}
      </section>
      {(data.charts.latency ?? []).length === 0 ? null : (
        <section class="chart-block">
          <header>
            <h2>{t(lang, "latency")}</h2>
            {view.hasStageSteps ? (
              <ViewMenu
                lang={lang}
                view={view}
                options={[
                  { word: "axisTime", field: "latency", value: "time" },
                  { word: "axisStages", field: "latency", value: "stages" },
                  { word: "cutOperations", field: "cut", value: "operations" },
                  { word: "cutHandles", field: "cut", value: "handles" },
                ]}
              />
            ) : null}
          </header>
          <EChart id="latency" data={data} variants={data.charts.latency} ssr={props.stream !== true} />
        </section>
      )}
      {/* Отрезок рисует public/charts.js; без скрипта выделять нечем. */}
      {data.segment === undefined || view.shareBase !== undefined ? null : (
        <section class="chart-block" id="segment" data-ignore-morph hidden />
      )}
    </>
  )
}

const COLUMN_WORD: Record<Column, Word> = {
  requests: "requests",
  rps: "rpsShort",
  errors: "errors",
  p50: "p50",
  p95: "p95",
  p99: "p99",
  max: "maxApprox",
}

function cell(lang: Lang, column: Column, row: RunOperationRow): string {
  switch (column) {
    case "requests":
      return formatNumber(row.requests, lang)
    case "rps":
      return formatTps(row.rps, lang)
    case "errors":
      return formatShare(row.failedRate, lang)
    case "p50":
      return formatNumber(row.p50, lang)
    case "p95":
      return formatNumber(row.p95, lang)
    case "p99":
      return formatNumber(row.p99, lang)
    case "max":
      return row.max === undefined ? "" : `≈${formatNumber(row.max, lang)}`
  }
}

/** Таблица операций; «Макс» — только если хоть у одной операции есть гистограмма. */
function OperationsTable(props: { lang: Lang; view: RunView }) {
  const { lang, view } = props
  const handles = view.view.cut === "handles"
  // Все столбцы в разметке, скрытые — классом таблицы `hide-<столбец>`: меню переключает их без запроса.
  const columns = (Object.keys(COLUMN_WORD) as Column[]).filter(
    (c) => c !== "max" || view.operations.some((row) => row.max !== undefined),
  )
  const hidden = columns.filter((c) => !view.columns.includes(c)).map((c) => `hide-${c}`)
  // Разрез строк меняет меню времени ответа (ступени с шагами): оба имени в разметке.
  const name = (row: RunOperationRow, cut: ChartView["cut"]) =>
    cut === "handles" ? `${row.method} ${row.path}` : row.name
  return (
    <section>
      <header class="chart-block-head">
        <h2>{t(lang, "operations")}</h2>
        {view.shareBase !== undefined ? null : (
          <details class="view-menu" data-columns>
            <summary class="outline-button">
              <Icon name="columns-3" size={16} /> {t(lang, "columns")}
            </summary>
            <form class="menu">
              {(Object.keys(COLUMN_WORD) as Column[]).map((c) => (
                <label>
                  <input type="checkbox" name="col" value={c} checked={view.columns.includes(c)} />{" "}
                  {t(lang, COLUMN_WORD[c])}
                </label>
              ))}
            </form>
          </details>
        )}
      </header>
      <div class="table-scroll">
        <table class={["operations", "wide", ...hidden].join(" ")} data-op-table>
          <thead>
            <tr>
              <th />
              {columns.map((c) => (
                <th class={`col-${c}`}>{t(lang, COLUMN_WORD[c])}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {view.operations.map((row) => (
              <tr>
                <th>
                  {view.hasStageSteps ? (
                    (["operations", "handles"] as const).map((cut) => (
                      <Variant when={{ cut }} on={view.view.cut === cut}>
                        <OpName name={name(row, cut)} color={row.color} />
                      </Variant>
                    ))
                  ) : (
                    <OpName name={name(row, handles ? "handles" : "operations")} color={row.color} />
                  )}
                </th>
                {columns.map((c) => (
                  <td class={`col-${c}`}>{cell(lang, c, row)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

const tps = (lang: Lang, v: number) => `${formatTps(v, lang)} TPS`
const msText = (lang: Lang, v: number) => `${formatNumber(v, lang)} ${lang === "ru" ? "мс" : "ms"}`

/** Что не так на ступени: ошибки и/или недобор. */
function failure(lang: Lang, v: { errors: number | null; delivered: number | null }): string {
  const ru = lang === "ru"
  return [
    v.errors === null ? "" : ru ? `${formatShare(v.errors, lang)} ошибок` : `${formatShare(v.errors, lang)} errors`,
    v.delivered === null
      ? ""
      : ru
        ? `начато ${formatShare(v.delivered, lang)} плана`
        : `${formatShare(v.delivered, lang)} of the plan started`,
  ]
    .filter(Boolean)
    .join(ru ? " и " : " and ")
}

/** Вердикт: заголовок «Предел …» и одно предложение. */
function verdictText(lang: Lang, v: Verdict): [string, string] {
  const ru = lang === "ru"
  switch (v.kind) {
    case "limit":
      return ru
        ? [
            `Предел между ${tps(lang, v.held)} и ${tps(lang, v.failed)}`,
            `${tps(lang, v.held)} выдержано, p95 ${msText(lang, v.p95)}; на ${tps(lang, v.failed)} — ${failure(lang, v)}.`,
          ]
        : [
            `The limit is between ${tps(lang, v.held)} and ${tps(lang, v.failed)}`,
            `${tps(lang, v.held)} held, p95 ${msText(lang, v.p95)}; at ${tps(lang, v.failed)}: ${failure(lang, v)}.`,
          ]
    case "holds":
      if (v.unjudged)
        return ru
          ? [
              "Данных мало",
              `Ступени не сорвались до ${tps(lang, v.held)}, но судить о SLO не по чему: нужен прогон длиннее.`,
            ]
          : [
              "Too little data",
              `No stage broke up to ${tps(lang, v.held)}, but there is too little data to judge the SLO: run longer.`,
            ]
      return ru
        ? [
            "Предел не достигнут",
            v.notRun > 0
              ? `Прошедшие ступени выдержаны до ${tps(lang, v.held)}, но ${v.notRun} не прошли: прогон кончился раньше.`
              : `Все ступени выдержаны до ${tps(lang, v.held)}: ошибок меньше 1 %, план доставлен.`,
          ]
        : [
            "No limit reached",
            v.notRun > 0
              ? `The stages that ran held up to ${tps(lang, v.held)}, but ${v.notRun} did not run: the run ended early.`
              : `Every stage held up to ${tps(lang, v.held)}: under 1% errors, the plan delivered.`,
          ]
    case "below":
      return ru
        ? [
            `Предел ниже ${tps(lang, v.failed)}`,
            v.first
              ? `Уже первая ступень не выдержала: ${failure(lang, v)}. Начните ниже.`
              : `Ни одна частота не выдержана: на ${tps(lang, v.failed)} — ${failure(lang, v)}, это опровергает ступени до неё. Начните ниже.`,
          ]
        : [
            `The limit is below ${tps(lang, v.failed)}`,
            v.first
              ? `The first stage did not hold: ${failure(lang, v)}. Start lower.`
              : `No rate held: at ${tps(lang, v.failed)}, ${failure(lang, v)}, which disproves the stages before it. Start lower.`,
          ]
    case "slo": {
      const at = v.stoppedAt === null ? "" : ru ? ` на ${tps(lang, v.stoppedAt)}` : ` at ${tps(lang, v.stoppedAt)}`
      const breached = v.breached.length === 0 ? "" : `: ${v.breached.join("; ")}`
      const ended = v.stopped
        ? ru
          ? `прогон остановлен по SLO${at}${breached}`
          : `the run stopped on its SLO${at}${breached}`
        : ru
          ? `SLO провален${at}${breached}`
          : `the SLO failed${at}${breached}`
      return v.held === null
        ? ru
          ? ["SLO не выдержан", `${ended[0]!.toUpperCase()}${ended.slice(1)}. Начните ниже.`]
          : ["The SLO did not hold", `${ended[0]!.toUpperCase()}${ended.slice(1)}. Start lower.`]
        : ru
          ? [`SLO выдержан до ${tps(lang, v.held)}`, `p95 ${msText(lang, v.p95!)}; ${ended}.`]
          : [`The SLO held up to ${tps(lang, v.held)}`, `p95 ${msText(lang, v.p95!)}; ${ended}.`]
    }
    case "search": {
      if (v.rooms !== undefined) return roomSearchText(lang, v, v.rooms)
      const pass = v.pass === null ? null : tps(lang, v.pass)
      switch (v.end) {
        case "precision":
        case "inconclusive_zone":
          if (pass === null)
            return ru
              ? [`Предел ниже ${tps(lang, v.fail ?? v.to)}`, "Ни одна ступень поиска не выдержана."]
              : [`The limit is below ${tps(lang, v.fail ?? v.to)}`, "No search stage held."]
          return ru
            ? [
                `Предел между ${pass} и ${tps(lang, v.fail ?? v.to)}`,
                v.end === "precision"
                  ? "Поиск сузил зону до заданной точности."
                  : "Две неясные ступени легли рядом: предел около них.",
              ]
            : [
                `The limit is between ${pass} and ${tps(lang, v.fail ?? v.to)}`,
                v.end === "precision"
                  ? "The search narrowed the zone to the set precision."
                  : "Two inconclusive stages fell close together: the limit is about there.",
              ]
        case "holds_to":
          return ru
            ? [`Предел выше ${tps(lang, v.to)}`, "До верха диапазона ни одна ступень не упала: поднимите to."]
            : [`The limit is above ${tps(lang, v.to)}`, "No stage failed up to the top of the range: raise to."]
        case "below_from":
          return ru
            ? [`Предел ниже ${tps(lang, v.from)}`, "Упала уже первая ступень: разберите ошибки или опустите from."]
            : [`The limit is below ${tps(lang, v.from)}`, "The first stage failed: check the errors, or lower from."]
        default: {
          const why = {
            not_delivered: ru
              ? "Выше генератор не довёз нагрузку: это не предел сервиса."
              : "Above it the generator could not deliver the load: not the target's limit.",
            too_few: ru
              ? "Ступень не набрала ответов: сервис почти не отвечал."
              : "A stage got too few answers: the target barely answered.",
            target_stop: ru
              ? "Сервис перестал отвечать, прогон остановлен."
              : "The target stopped answering, so the run stopped.",
            stopped: ru ? "Поиск остановили до ответа." : "The search was stopped before an answer.",
          }[v.end]
          return [
            pass === null
              ? ru
                ? "Ни одна ступень не выдержана"
                : "No stage held"
              : ru
                ? `Выдержано ${pass}`
                : `Held ${pass}`,
            why,
          ]
        }
      }
    }
  }
}

/** «Предел ≈ 28 TPS» и «между 20 и 40 TPS, оценка по p99»: частоты — в единицах клиента. */
export function estimateText(lang: Lang, e: LimitEstimate): [string, string] {
  const ru = lang === "ru"
  const unit = e.unit.toUpperCase()
  const rate = (perSecond: number) => {
    const v = inUnit(perSecond, e.unit)
    return formatNumber(v, lang, v >= 10 ? 0 : 2)
  }
  const by = e.by === "errors" ? (ru ? "ошибкам" : "errors") : e.by
  return ru
    ? [
        `Предел ≈ ${formatNumber(e.value, lang)} ${unit}`,
        `между ${rate(e.held)} и ${rate(e.failed)} ${unit}, оценка по ${by}`,
      ]
    : [
        `Limit ≈ ${formatNumber(e.value, lang)} ${unit}`,
        `between ${rate(e.held)} and ${rate(e.failed)} ${unit}, estimated by ${by}`,
      ]
}

function VerdictBlock(props: { lang: Lang; verdict: Verdict; estimate?: LimitEstimate | null | undefined }) {
  const [head, line] = verdictText(props.lang, props.verdict)
  const estimate = props.estimate == null ? null : estimateText(props.lang, props.estimate)
  return (
    <section class="verdict">
      <h2>{estimate?.[0] ?? head}</h2>
      {estimate === null ? null : <p class="muted">{estimate[1]}</p>}
      <p class="muted">{line}</p>
    </section>
  )
}

/** Поиск комнат (room-search): предел — партии в игре одновременно, названные как в сценарии. */
function roomSearchText(
  lang: Lang,
  v: Extract<Verdict, { kind: "search" }>,
  names: { readonly one: string; readonly many: string },
): [string, string] {
  const ru = lang === "ru"
  const n = (value: number) => roomsText(value, names)
  const at = ru ? "одновременно" : "at once"
  const reply =
    v.p95 === null ? "" : ru ? ` Ответ на ход p95 ${msText(lang, v.p95)}.` : ` Move reply p95 ${msText(lang, v.p95)}.`
  switch (v.end) {
    case "precision":
    case "inconclusive_zone":
      if (v.pass === null)
        return ru
          ? [`Не держит ${n(v.fail ?? v.to)} ${at}`, "Ни одна ступень не выдержана."]
          : [`Does not hold ${n(v.fail ?? v.to)} ${at}`, "No stage held."]
      return ru
        ? [`Держит ${n(v.pass)} ${at}`, `Ломается на ${v.fail ?? v.to}.${reply}`]
        : [`Holds ${n(v.pass)} ${at}`, `Fails at ${v.fail ?? v.to}.${reply}`]
    case "holds_to":
      return ru
        ? [`Держит не меньше ${n(v.to)} ${at}`, `До верха диапазона ни одна ступень не упала: поднимите to.${reply}`]
        : [`Holds at least ${n(v.to)} ${at}`, `No stage failed up to the top of the range: raise to.${reply}`]
    case "below_from":
      return ru
        ? [`Не держит даже ${n(v.from)} ${at}`, "Упала уже первая ступень: разберите ошибки или опустите from."]
        : [`Does not hold even ${n(v.from)} ${at}`, "The first stage failed: check the errors, or lower from."]
    default: {
      const why = {
        not_delivered: ru
          ? "Выше генератор не удержал партии: это не предел сервиса."
          : "Above it the generator could not keep the games going: not the target's limit.",
        too_few: ru ? "Ступень не набрала ответов на ходы." : "A stage got too few replies to moves.",
        target_stop: ru
          ? "Сервис перестал отвечать, прогон остановлен."
          : "The target stopped answering, so the run stopped.",
        stopped: ru ? "Поиск остановили до ответа." : "The search was stopped before an answer.",
      }[v.end]
      return [
        v.pass === null
          ? ru
            ? "Ни одна ступень не выдержана"
            : "No stage held"
          : ru
            ? `Держит ${n(v.pass)} ${at}`
            : `Holds ${n(v.pass)} ${at}`,
        why,
      ]
    }
  }
}

/** Выдержанная частота и p95 на ней из вердикта. */
function heldOf(v: Verdict | null | undefined): { tps: number; p95: number | null } | null {
  if (v == null || (v.kind === "holds" && v.unjudged)) return null
  if (v.kind === "limit" || v.kind === "holds") return { tps: v.held, p95: v.p95 }
  if (v.kind === "slo" && v.held !== null) return { tps: v.held, p95: v.p95 }
  // Поиск комнат держит партии, а не частоту: его предел — в строке вердикта, не в «выдержано, TPS».
  if (v.kind === "search" && v.pass !== null && v.rooms === undefined) return { tps: v.pass, p95: v.p95 }
  return null
}

/** Ряд цифр: итог — выдержано, p95 на пределе, ошибки, цена (без цены в shared); ход — сейчас, запросов, в полёте, ошибки, цена. */
function Figures(props: { lang: Lang; view: RunView }) {
  const { lang, view } = props
  const shared = view.shareBase !== undefined
  const cells: Array<[Word, string]> =
    view.result !== undefined
      ? (() => {
          const held = heldOf(view.result.verdict)
          return [
            ["held", held === null ? "—" : formatRate(held.tps, view.units, lang)],
            ["p95AtLimit", held?.p95 == null ? "—" : msText(lang, held.p95)],
            ["errors", formatShare(view.result.failedRate, lang)],
            ...(shared ? [] : ([["planPrice", view.price]] satisfies Array<[Word, string]>)),
          ]
        })()
      : view.live !== undefined
        ? [
            ...(view.live.tps !== undefined && view.live.transactions !== undefined
              ? ([
                  ["now", formatRate(view.live.tps, view.units, lang)],
                  ["txCount", formatNumber(view.live.transactions, lang)],
                ] satisfies Array<[Word, string]>)
              : ([
                  ["now", `${formatTps(view.live.rps, lang)} RPS`],
                  ["requests", formatNumber(view.live.requests, lang)],
                ] satisfies Array<[Word, string]>)),
            ["inFlight", formatNumber(view.live.inFlight, lang)],
            ["errors", formatShare(view.live.failedRate, lang)],
            ...(shared ? [] : ([["planPrice", view.price]] satisfies Array<[Word, string]>)),
          ]
        : []
  if (cells.length === 0) return null
  const failures = view.result === undefined ? (view.live?.failures ?? []) : []
  return (
    <>
      <dl class="figures">
        {cells.map(([word, value]) => (
          <div>
            <dt>{t(lang, word)}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {failures.length === 0 ? null : (
        <ul class="live-failures">
          {failures.map((line) => (
            <li>{line}</li>
          ))}
        </ul>
      )}
    </>
  )
}

/** Строки онлайн-сигналов для кабинета. */
function signalLines(signals: Record<string, unknown>): string[] {
  const lines: string[] = []
  const qb = signals.queue_buildup as { stage_id?: string; windows?: number; p95_rise_pct?: number } | undefined
  if (qb !== undefined)
    lines.push(
      `Queue is growing on ${qb.stage_id ?? "stage"}: p95 +${(qb.p95_rise_pct ?? 0).toFixed(1)}% over ${qb.windows ?? 0} windows`,
    )
  const attr = signals.attribution as { scope?: string; region?: string; delta_p95_ms?: number } | undefined
  if (attr !== undefined)
    lines.push(
      `Latency degradation: ${attr.scope === "region" ? `region ${attr.region ?? "?"}` : "origin"} +${(attr.delta_p95_ms ?? 0).toFixed(0)} ms`,
    )
  const degraded = signals.generator_degraded as Array<{ part?: string; reasons?: string[] }> | undefined
  for (const part of degraded ?? [])
    lines.push(`Generator ${part.part ?? "?"} degraded: ${(part.reasons ?? []).join(", ")}`)
  return lines
}

/** Тело прогона: всё, что меняется по ходу. */
export function RunBody(props: { lang: Lang; view: RunView; stream?: boolean }) {
  const { lang, view } = props
  const shared = view.shareBase !== undefined
  const runPath = view.shareBase ?? `/account/runs/${encodeURIComponent(view.id)}`
  const reportPath = shared ? `${view.shareBase}/report` : `/reports/${encodeURIComponent(view.id)}`
  const active = view.status === "starting" || view.status === "armed" || view.status === "running"
  const nameOf = (id: string) => view.operations.find((row) => row.operation === id)?.name ?? id
  const compareHref =
    view.diff === undefined
      ? ""
      : `/account/compare?run=${encodeURIComponent(view.diff.baseId)}&run=${encodeURIComponent(view.id)}`
  // Блок — только когда есть вывод или запрет: норма без бейджей (diffBlockHtml пуст).
  const diffHtml =
    view.diff === undefined
      ? ""
      : diffBlockHtml(view.diff.comparison, view.diff.summary, lang, {
          charts: 1,
          moreHref: compareHref,
          rate: (perSecond) => formatRate(perSecond, view.units, lang),
          name: nameOf,
        })
  return (
    <section id="run-body">
      <header class="run-head">
        <div>
          <h1>
            {titleOf(lang, view)}{" "}
            <span class="muted">
              {formatSpan(view.createdAt, view.finishedAt, view.tz, lang, view.now)} <span class="tz">{view.tz}</span>
            </span>
          </h1>
          {view.source === undefined ? null : (
            <p>
              <span class="tag shared-badge">{t(lang, "ownMachine")}</span>
            </p>
          )}
          {view.status === "done" || view.status === "running" ? null : (
            <p class="muted">{t(lang, `st_${view.status}` as Word)}</p>
          )}
          {view.tags.length === 0 ? null : (
            <p class="tags">
              {view.tags.map((tag) =>
                shared ? (
                  <span class="tag">{tag}</span>
                ) : (
                  <a class="tag" href={searchHref({ tags: [tag], q: "" })}>
                    {tag}
                  </a>
                ),
              )}
            </p>
          )}
        </div>
        {shared ? null : (
          <div class="run-actions">
            {active ? (
              <form method="post" action={`/account/runs/${encodeURIComponent(view.id)}/stop`} data-inplace="run-body">
                <button type="submit" class="icon-button stop" aria-label={t(lang, "stop")} title={t(lang, "stop")}>
                  <Icon name="square" size={18} />
                </button>
              </form>
            ) : null}
            {view.baselineId === undefined || view.private ? null : (
              <a
                class="icon-button"
                href={`/account/compare?run=${encodeURIComponent(view.baselineId)}&run=${encodeURIComponent(view.id)}`}
                title={t(lang, "compareBase")}
                aria-label={t(lang, "compareBase")}
              >
                <Icon name="git-compare" size={18} />
              </a>
            )}
          </div>
        )}
      </header>
      {raw(notesHtml(view))}
      {view.progress === undefined ? null : <progress value={view.progress.toFixed(3)} max="1" />}
      {view.private ? (
        <p class="muted">{t(lang, "privateRun")}</p>
      ) : (
        <>
          {view.result?.verdict == null ? null : (
            <VerdictBlock lang={lang} verdict={view.result.verdict} estimate={view.result.estimate} />
          )}
          <Figures lang={lang} view={view} />
          {view.signals === undefined ? null : (
            <ul class="insights">
              {signalLines(view.signals).map((line) => (
                <li>{line}</li>
              ))}
            </ul>
          )}
          {view.hint == null ? null : (
            <ul class="insights">
              <InsightLine lang={lang} insight={view.hint} nameOf={nameOf} />
            </ul>
          )}
          {view.insights === undefined || view.insights.length === 0 ? null : (
            <section>
              <h2>{t(lang, "analysis")}</h2>
              <ul class="insights">
                {view.insights.map((insight) => (
                  <InsightLine lang={lang} insight={insight} nameOf={nameOf} />
                ))}
              </ul>
            </section>
          )}
          {view.diff === undefined || diffHtml === "" ? null : (
            <section class="diff">
              <style>{raw(DIFF_BLOCK_CSS)}</style>
              <h2>
                {t(lang, "comparison")}{" "}
                <a class="muted" href={compareHref}>
                  {view.diff.baseLabel}
                </a>
              </h2>
              {raw(diffHtml)}
            </section>
          )}
          <RunCharts lang={lang} view={view} {...(props.stream === true ? { stream: true } : {})} />
          {view.serverMetricsHtml === undefined ? null : (
            <section>
              <style>{raw(LOAD_CHARTS_CSS)}</style>
              {raw(view.serverMetricsHtml)}
            </section>
          )}
          {view.scenario === undefined ? null : (
            <ScenarioBlock
              lang={lang}
              view={view.scenario}
              modeHref={(mode) => planModeHref(viewHref(runPath, view.view, view.hasStageSteps), mode)}
            />
          )}
          {view.operations.length === 0 ? null : <OperationsTable lang={lang} view={view} />}
          {view.hasReport ? (
            <p>
              <a href={reportPath}>{t(lang, "fullReport")} →</a>
            </p>
          ) : null}
        </>
      )}
    </section>
  )
}
