// Время ответа с процентилями по выбору (metrics.percentile-set): прогон, ступени, шаги и сценарии одной таблицей.
// Одни и те же строки печатает терминал, Markdown и отчёт.
import { Result } from "effect"
import { DEFAULT_PERCENTILES, type Percentile, type Reading, readPercentile, type Times } from "../percentiles"
import type { StageSummary, Summary } from "../summary"

export const PERCENTILES_MAX = 8
/** Знаков после точки у процентиля. */
const DECIMALS_MAX = 3
export const TIME_UNITS = ["auto", "s", "ms", "us"] as const
export type TimeUnit = (typeof TIME_UNITS)[number]
export const VIEW_COLUMNS = ["requests", "errors", "latency"] as const
export type ViewColumn = (typeof VIEW_COLUMNS)[number]

export type TimesView = Readonly<{
  percentiles: ReadonlyArray<Percentile>
  unit: TimeUnit
  columns: ReadonlyArray<ViewColumn>
}>

const EXPECTED = `1 to ${PERCENTILES_MAX} percentiles from 0 to 100 with at most ${DECIMALS_MAX} decimals, or max, e.g. 50,95,99.9,max`

export function parsePercentiles(parts: ReadonlyArray<string | number>): Result.Result<Percentile[], string> {
  const found = new Map<number, Percentile>()
  for (const part of parts) {
    const written = String(part).trim()
    const percent = written === "max" ? 100 : /^\d{1,3}(\.\d{1,3})?$/u.test(written) ? Number(written) : Number.NaN
    if (!(percent >= 0 && percent <= 100)) return Result.fail(EXPECTED)
    // 99.9 / 100 — не точно 0.999: по округлённой доле ищется готовое число.
    const q = Number((percent / 100).toFixed(DECIMALS_MAX + 2))
    found.set(q, { q, name: percent === 100 ? "max" : `p${percent}` })
  }
  return found.size === 0 || found.size > PERCENTILES_MAX ? Result.fail(EXPECTED) : Result.succeed([...found.values()])
}

const number = (value: number): string => String(value >= 100 ? Math.round(value) : Number(value.toPrecision(3)))
export function timeText(ms: number, unit: TimeUnit): string {
  const fits = unit !== "auto" ? unit : ms >= 10_000 ? "s" : ms >= 1 || ms === 0 ? "ms" : "us"
  if (fits === "s") return `${Number((ms / 1000).toPrecision(4))} s`
  return fits === "us" ? `${number(ms * 1000)} µs` : `${number(ms)} ms`
}

function readingText(read: Reading, unit: TimeUnit): string {
  if (read.kind === "too_few") return `too few answers (needs ${read.needed})`
  if (read.kind === "missing") return "not in the summary"
  return `${timeText(read.ms, unit)}${read.error === undefined ? "" : ` ±${Math.round(read.error * 100)}%`}`
}

const ROWS = ["run", "stage", "step", "workflow"] as const
type RowKind = (typeof ROWS)[number]

/** Вид по умолчанию: p50, p95 и p99, единица — по величине. */
export const DEFAULT_VIEW: TimesView = { percentiles: DEFAULT_PERCENTILES, unit: "auto", columns: VIEW_COLUMNS }

/** `rows` — какие строки (все), `rate` — столбец запросов в секунду. */
export function timesTable(
  summary: Summary,
  view: TimesView,
  { rows = ROWS, rate = false }: Readonly<{ rows?: ReadonlyArray<RowKind>; rate?: boolean }> = {},
): string[][] {
  const wanted = (kind: RowKind) => rows.includes(kind)
  const perSecond = (requests: number, seconds: number) =>
    rate ? [seconds > 0 ? (requests / seconds).toFixed(1) : ""] : []

  const has = (column: ViewColumn) => view.columns.includes(column)
  const latency = has("latency") ? view.percentiles : []
  const row = (
    name: string,
    count: number,
    failed: number | undefined,
    times: Times,
    seconds = summary.duration_s,
  ): string[] => [
    name,
    ...(has("requests") ? [String(count)] : []),
    ...perSecond(count, seconds),
    ...(has("errors") ? [failed === undefined ? "" : `${(failed * 100).toFixed(2)}%`] : []),
    ...latency.map((percentile) => readingText(readPercentile(times, percentile), view.unit)),
  ]
  const failures = new Map(
    (summary.failures ?? []).map((one) => [one.operation, one.failed / Math.max(1, one.requests)]),
  )
  const failuresKnown = summary.failures !== undefined || summary.failed_rate === 0
  return [
    [
      "",
      ...(has("requests") ? ["Requests"] : []),
      ...(rate ? ["Req/s"] : []),
      ...(has("errors") ? ["Errors"] : []),
      ...latency.map((percentile) => percentile.name),
    ],
    ...(wanted("run")
      ? [
          row("run", summary.requests, summary.failed_rate, {
            ready: summary.latency_ms,
            hist: summary.latency_hist,
            answers: summary.requests,
          }),
        ]
      : []),
    ...(wanted("stage") ? (summary.stages ?? []) : []).map((one) =>
      row(
        `stage ${one.id}`,
        one.requests,
        one.failed_rate,
        { ready: one.latency_ms, hist: one.latency_hist, answers: one.requests },
        one.duration_s,
      ),
    ),
    ...(wanted("step") ? (summary.operations ?? []) : []).map((one) =>
      row(`step ${one.operation}`, one.requests, failuresKnown ? (failures.get(one.operation) ?? 0) : undefined, {
        ready: one.latency_ms,
        hist: one.latency_hist,
        answers: one.requests,
      }),
    ),
    // У сценария время — вся итерация, поэтому и считаются итерации.
    ...(wanted("workflow") ? (summary.workflows ?? []) : []).map((one) =>
      row(`workflow ${one.workflow} (iterations)`, one.iterations, undefined, {
        ready: one.duration_ms,
        hist: one.duration_hist,
        answers: one.iterations,
      }),
    ),
  ]
}

export function timesText(rows: ReadonlyArray<ReadonlyArray<string>>): string[] {
  const widths = (rows[0] ?? []).map((_, column) => Math.max(...rows.map((row) => (row[column] ?? "").length)))
  return rows.map((row) => `  ${row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join("  ")}`.trimEnd())
}

/** Шаги по ступеням: у шага ступени в сводке есть медиана, p95 и, пока её не ужали, гистограмма. */
export const stageStepsTable = (stage: StageSummary, view: TimesView): string[][] => [
  [`stage ${stage.id}`, "Requests", "Errors", ...view.percentiles.map((percentile) => percentile.name)],
  ...(stage.steps ?? []).map((one) => [
    `step ${one.operation}`,
    String(one.requests),
    `${((one.failed / Math.max(1, one.requests)) * 100).toFixed(2)}%`,
    ...view.percentiles.map((percentile) =>
      readingText(
        readPercentile({ ready: one.latency_ms, hist: one.latency_hist, answers: one.requests }, percentile),
        view.unit,
      ),
    ),
  ]),
]

const PHASES = ["dns", "connect", "tls", "dial", "send", "wait", "receive"] as const

/** Фазы запроса по шагам, `p50 / p95`; пустой — ни у одного шага их не мерили. */
export function phasesTable(summary: Pick<Summary, "operations">, unit: TimeUnit): string[][] {
  const timed = (summary.operations ?? []).flatMap(({ operation, timing_ms }) =>
    timing_ms === undefined ? [] : [{ operation, timing_ms }],
  )
  const phases = PHASES.filter((phase) => timed.some((one) => one.timing_ms[phase] !== undefined))
  if (timed.length === 0) return []
  return [
    ["", ...phases],
    ...timed.map(({ operation, timing_ms }) => [
      `step ${operation}`,
      ...phases.map((phase) => {
        const time = timing_ms[phase]
        return time === undefined ? "" : `${timeText(time.med, unit)} / ${timeText(time.p95, unit)}`
      }),
    ]),
  ]
}
