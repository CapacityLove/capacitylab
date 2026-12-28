// Файл подробностей `capacitylab.detail/1`: шапка, строки «секунда × шаг × ступень», последняя строка. Ответ стоит в
// секунде отправки, поэтому строк с одним ключом бывает несколько: их складывают. Перцентили — только из суммы гистограмм.
import { Option, Schema } from "effect"
import { intBetween, text } from "../schema-fields"
import { addHistograms, histogramQuantile, type Histogram as Counts } from "./histogram"
import { Histogram, SUMMARY_SCHEMA, type Summary } from "./summary"

const count = intBetween(0, 1e15)

export const DETAIL_SCHEMA = "capacitylab.detail/1"

const DetailHead = Schema.Struct({
  schema: Schema.Literal(DETAIL_SCHEMA),
  run_id: text(200),
  part: Schema.String,
  started_at: Schema.String,
  steps: Schema.Array(Schema.String),
  stages: Schema.Array(Schema.String),
})
const DetailRow = Schema.Struct({
  s: intBetween(0, 1e9),
  step: Schema.String,
  stage: Schema.String,
  n: count,
  failed: Schema.optionalKey(count),
  /** Микросекунды. */
  sum: Schema.optionalKey(Schema.Finite),
  min: Schema.optionalKey(Schema.Finite),
  max: Schema.optionalKey(Schema.Finite),
  hist: Schema.optionalKey(Histogram),
})
export type DetailRow = typeof DetailRow.Type
const DetailEnd = Schema.Struct({ end: Schema.Literal(true), rows: count, skipped: Schema.optionalKey(count) })

const decodeHead = Schema.decodeUnknownOption(Schema.fromJsonString(DetailHead))
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Union([DetailRow, DetailEnd])))

export type Detail = Readonly<{
  head: typeof DetailHead.Type
  rows: ReadonlyArray<DetailRow>
  /** Есть последняя строка, и в ней нет пропусков. */
  complete: boolean
}>

/** Текст файла без сжатия; обрывок последней строки отбрасывается. `undefined` — это не файл подробностей. */
export function parseDetail(content: string): Detail | undefined {
  const lines = content.split("\n")
  const head = Option.getOrUndefined(decodeHead(lines[0]))
  if (head === undefined) return undefined
  const read = lines.slice(1).flatMap((line) => Option.toArray(decodeLine(line)))
  const end = read.find((line) => "end" in line)
  const rows = read.flatMap((line) => ("end" in line ? [] : [line]))
  return { head, rows, complete: end !== undefined && end.rows === rows.length && end.skipped === undefined }
}

const microsToMs = (us: number) => Math.round(us) / 1000

/** Сложенные строки: счёт, провалы, время. */
export function detailTotals(rows: ReadonlyArray<DetailRow>) {
  const timed = rows.filter((row) => row.hist !== undefined)
  const hist = addHistograms(timed.map((row): Counts => row.hist!))
  const answers = timed.reduce((all, { hist: own }) => all + own!.counts.reduce((sum, n) => sum + n, own!.zero ?? 0), 0)
  // Как у движка: перцентиль не выходит за края измеренного.
  const min = Math.min(...timed.map((row) => row.min ?? Infinity))
  const max = Math.max(...timed.map((row) => row.max ?? 0))
  const at = (q: number) =>
    hist === undefined ? 0 : microsToMs(Math.min(max, Math.max(min, (histogramQuantile(hist, q) ?? 0) * 1000)))
  return {
    requests: rows.reduce((sum, row) => sum + row.n, 0),
    failed: rows.reduce((sum, row) => sum + (row.failed ?? 0), 0),
    ...(hist === undefined ? {} : { hist }),
    latency: {
      avg: answers === 0 ? 0 : microsToMs(timed.reduce((sum, row) => sum + (row.sum ?? 0), 0) / answers),
      min: answers === 0 ? 0 : microsToMs(min),
      med: at(0.5),
      p90: at(0.9),
      p95: at(0.95),
      p99: at(0.99),
      max: microsToMs(max),
    },
  }
}

/**
 * Сводка прогона, от которого остался только файл подробностей: машина упала раньше, чем написала свою. Ступеней в ней
 * нет: план и число итераций файлу неизвестны.
 */
export function summaryOfDetail({ head, rows, complete }: Detail, bytes: number): Summary {
  const seconds = rows.reduce((last, { s }) => Math.max(last, s + 1), 0)
  const all = detailTotals(rows)
  const rate = (failed: number, requests: number) => (requests === 0 ? 0 : failed / requests)
  const steps = Map.groupBy(rows, ({ step }) => step)
  return {
    schema: SUMMARY_SCHEMA,
    precision: "exact",
    started_at: head.started_at,
    requests: all.requests,
    failed_rate: rate(all.failed, all.requests),
    rps_actual: seconds === 0 ? 0 : all.requests / seconds,
    duration_s: seconds,
    unsent_dispatch: 0,
    unsent_slot: 0,
    latency_ms: all.latency,
    ...(all.hist === undefined ? {} : { latency_hist: all.hist }),
    statuses: {},
    operations: [...steps].map(([operation, own]) => {
      const { requests, hist, latency } = detailTotals(own)
      return {
        operation,
        method: "",
        path: "",
        requests,
        latency_ms: { med: latency.med, p95: latency.p95, p99: latency.p99 },
        ...(hist === undefined ? {} : { latency_hist: hist }),
      }
    }),
    detail: { bytes, rows: rows.length, complete },
  }
}
