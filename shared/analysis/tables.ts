// Таблицы прогона в CSV: один код для CLI (`--csv`) и для кнопки анализа. Имена столбцов только добавляются.
import { DEFAULT_PERCENTILES, type Percentile, readPercentile, type Times } from "./percentiles"
import type { MetricCell, Summary } from "./summary"
import { gateRuleName, scopeText, type VerdictFile } from "./verdict-file"

type Cell = string | number | undefined
type Row = Readonly<Record<string, Cell>>
export type TableFile = Readonly<{ name: string; text: string }>

/** Все имена, которые пишет эта команда: свои старые файлы в папке заменяются, чужие не трогаются. */
export const TABLE_NAMES = ["steps", "stages", "workflows", "errors", "timeline", "labels", "custom", "verdict"].map(
  (name) => `${name}.csv`,
)

/** Excel читает UTF-8 только с меткой порядка байтов. */
const BOM = "\uFEFF"
/** С этих знаков Excel начинает формулу: имя шага `=cmd|…` исполнилось бы на машине читателя. */
const FORMULA = /^[=+\-@\t\r]/
const cellText = (value: Cell): string => {
  if (value === undefined) return ""
  // Число без показателя степени: `1e-7` Excel читает не везде.
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(6)))
  const safe = FORMULA.test(value) ? `'${value}` : value
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
}

function csv(rows: ReadonlyArray<Row>): string {
  const [first] = rows
  if (first === undefined) return ""
  const columns = Object.keys(first)
  return `${BOM}${[columns, ...rows.map((row) => columns.map((column) => row[column]))]
    .map((cells) => `${cells.map(cellText).join(",")}\r\n`)
    .join("")}`
}

/** Столбцы времени: число или пусто и причина рядом. */
const timeCells = (times: Times, percentiles: ReadonlyArray<Percentile>): Row =>
  Object.fromEntries(
    percentiles.flatMap((percentile) => {
      const read = readPercentile(times, percentile)
      const note =
        read.kind === "too_few"
          ? `too few answers (needs ${read.needed})`
          : read.kind === "missing"
            ? "not in the summary"
            : read.error === undefined
              ? undefined
              : `±${Math.round(read.error * 100)}%`
      return [
        [`${percentile.name}_ms`, read.kind === "value" ? read.ms : undefined],
        [`${percentile.name}_note`, note],
      ]
    }),
  )

/** Значение своей метрики. Процентили без единицы в имени: единица — в столбце `unit`. */
const metricCells = (value: MetricCell | undefined): Row => ({
  records: value?.count,
  invalid: value?.invalid,
  sum: value?.sum,
  min: value?.min,
  max: value?.max,
  last: value?.last,
  true: value?.true,
  p50: value?.p50,
  p95: value?.p95,
  p99: value?.p99,
})

/** Столбцы у всех строк файла одни: лишние остаются пустыми. */
const blankUnless = (shown: boolean, cells: Row): Row =>
  shown ? cells : Object.fromEntries(Object.keys(cells).map((name) => [name, undefined]))

/** Строка на сочетание меток; у чужих меток клетка пустая, остальные сочетания вместе — `other`. */
function labelRows(sets: NonNullable<Summary["labels"]>, percentiles: ReadonlyArray<Percentile>): ReadonlyArray<Row> {
  const names = [...new Set(sets.flatMap((set) => set.names))].toSorted()
  return sets.flatMap((set) =>
    [
      ...set.rows.map((row) => ({ row, values: row.v, folded: "" })),
      ...(set.other === undefined ? [] : [{ row: set.other, values: [], folded: "other" }]),
    ].map(({ row, values, folded }) => ({
      kind: set.kind,
      name: set.of,
      ...Object.fromEntries(names.map((name) => [`label_${name}`, values[set.names.indexOf(name)]])),
      folded,
      requests: set.kind === "step" ? row.requests : undefined,
      failed: set.kind === "step" ? row.failed : undefined,
      ...blankUnless(
        set.kind === "step",
        timeCells(
          {
            ready: { med: row.p50_ms, p95: row.p95_ms, p99: row.p99_ms, max: row.max_ms },
            hist: row.hist,
            answers: row.requests,
          },
          percentiles,
        ),
      ),
      ...metricCells(row.value),
    })),
  )
}

export function runTables(
  summary: Summary,
  verdict: VerdictFile,
  options: Readonly<{ percentiles?: ReadonlyArray<Percentile>; startedAt?: number | undefined }> = {},
): Readonly<{ files: ReadonlyArray<TableFile>; missing: ReadonlyArray<string> }> {
  const percentiles = options.percentiles ?? DEFAULT_PERCENTILES
  const { startedAt } = options
  const failed = new Map((summary.failures ?? []).map((row) => [row.operation, row.failed]))
  const failedKnown = summary.failures !== undefined || summary.failed_rate === 0
  const tables: Record<string, ReadonlyArray<Row>> = {
    steps: (summary.operations ?? []).map((row) => ({
      step: row.operation,
      method: row.method,
      path: row.path,
      requests: row.requests,
      failed: failedKnown ? (failed.get(row.operation) ?? 0) : undefined,
      ...timeCells({ ready: row.latency_ms, hist: row.latency_hist, answers: row.requests }, percentiles),
      body_in_bytes: row.bytes_in,
    })),
    stages: (summary.stages ?? []).map((row) => ({
      stage: row.id,
      duration_s: row.duration_s,
      start_rps: row.start_rps,
      target_rps: row.target_rps,
      requests: row.requests,
      iterations: row.business_operations,
      failed_ratio: row.failed_rate,
      ...timeCells({ ready: row.latency_ms, hist: row.latency_hist, answers: row.requests }, percentiles),
      planned_iterations: row.planned,
      unsent_dispatch: row.unsent_dispatch,
      unsent_slot: row.unsent_slot,
      body_in_bytes: row.bytes_in,
    })),
    workflows: (summary.workflows ?? []).map((row) => ({
      workflow: row.workflow,
      iterations: row.iterations,
      ...timeCells({ ready: row.duration_ms, hist: row.duration_hist, answers: row.iterations }, percentiles),
    })),
    errors: (summary.failures ?? []).flatMap((row) =>
      Object.entries(row.reasons).map(([reason, count]) => ({
        step: row.operation,
        method: row.method,
        path: row.path,
        reason,
        errors: count,
        step_requests: row.requests,
      })),
    ),
    timeline: (summary.timeline ?? []).map((row) => ({
      time_s: row.t_s,
      ...(startedAt === undefined ? {} : { time_utc: new Date(startedAt + row.t_s * 1000).toISOString() }),
      duration_s: row.seconds,
      requests: row.sent,
      failed: row.failed,
      requests_per_s: row.rps,
      ...timeCells(
        { ready: { med: row.med_ms, p99: row.p99_ms }, hist: row.latency_hist, answers: row.sent },
        percentiles,
      ),
      in_flight: row.in_flight,
      dispatch_delay_p99_ms: row.dispatch_delay_p99_ms,
      slot_wait_p99_ms: row.slot_wait_p99_ms,
      unreliable_s: row.invalid_seconds,
    })),
    labels: labelRows(summary.labels ?? [], percentiles),
    custom: (summary.custom ?? []).flatMap((row) =>
      [{ stage: undefined, value: row.value }, ...(row.stages ?? [])].map(({ stage, value }) => ({
        metric: row.name,
        kind: row.kind,
        unit: row.unit,
        stage,
        ...metricCells(value),
      })),
    ),
    verdict: [
      ...verdict.conditions.map((row) => ({
        source: row.source,
        name: row.name,
        stage: row.stage,
        steps: scopeText(row).replaceAll(", ", " ") || undefined,
        metric: row.metric,
        stat: row.stat,
        op: row.op,
        limit: row.limit,
        value: row.value,
        unit: row.unit,
        good: row.good,
        answers: row.n,
        outcome: row.outcome,
        level: row.level,
        reason: row.reason,
        baseline: undefined,
        noise_ratio: undefined,
      })),
      ...verdict.gate.map((row) => ({
        source: "gate",
        name: gateRuleName(row),
        stage: undefined,
        steps: row.scope,
        metric: row.metric,
        stat: row.stat,
        op: undefined,
        limit: row.limit,
        value: row.value,
        unit: undefined,
        good: undefined,
        answers: undefined,
        outcome: row.outcome,
        level: "fail",
        reason: row.reason,
        baseline: row.baseline,
        noise_ratio: row.noise,
      })),
    ],
  }
  const present = Object.entries(tables).filter(([, rows]) => rows.length > 0)
  // Чего не было в прогоне — не пропажа: файла просто нет. Пропажа — то, что должно быть у любого прогона с ответами.
  const expected = summary.requests === 0 ? [] : ["steps", "stages", "timeline", ...(failedKnown ? [] : ["errors"])]
  const absent = expected.filter((name) => tables[name]!.length === 0)
  const reduced = (summary.reduced ?? []).map((row) => row.what)
  return {
    files: present.map(([name, rows]) => ({ name: `${name}.csv`, text: csv(rows) })),
    missing: [
      ...absent.map((name) => `no ${name}.csv: the summary has none`),
      ...(reduced.length === 0 ? [] : [`the summary was cut to its size limit: ${reduced.join(", ")}`]),
    ],
  }
}
