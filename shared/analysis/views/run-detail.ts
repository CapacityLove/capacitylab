// Итог прогона в кабинете (cabinet-layout, «Прогон»): таблица операций, вид графиков из адреса,
// столбцы из cookie. Чистые функции над `summary/2`.
import type { Histogram } from "../histogram"
import type { Summary } from "../summary"

export type OperationRow = {
  readonly operation: string
  readonly method: string
  readonly path: string
  readonly requests: number
  readonly rps: number
  readonly failedRate: number
  readonly p50: number
  readonly p95: number
  readonly p99: number
  /** `≈` верх старшей непустой корзины гистограммы; без гистограммы — нет. */
  readonly max?: number
  /**
   * Ход с именем внутри WebSocket-шага (ws-named-moves): requests — отправлено, failedRate — доля без ответа в срок,
   * перцентили — время ответа. Нет — операция.
   */
  readonly move?: { readonly step: string; readonly name: string }
}

/** Верх старшей непустой корзины, мс: корзина i лежит в (base^i, base^(i+1)] µs, base = 2^(2^-scale). */
export function histogramMaxMs(histogram: Histogram): number | undefined {
  for (let i = histogram.counts.length - 1; i >= 0; i--) {
    if ((histogram.counts[i] ?? 0) > 0) return 2 ** ((histogram.offset + i + 1) / 2 ** histogram.scale) / 1000
  }
  return (histogram.zero ?? 0) > 0 ? 0 : undefined
}

/** Строки таблицы операций: запросы, RPS за прогон, доля ошибок из `failures`, перцентили, ≈ максимум. */
export function operationRows(
  summary: Pick<Summary, "operations" | "failures" | "duration_s" | "websocket">,
): OperationRow[] {
  return [...requestRows(summary), ...moveRows(summary)]
}

/**
 * Ходы с именем (ws-named-moves): строка на имя после операций; кабинет ставит её под строку её шага
 * (`nestMoveRows`). Отправлено — как запросы, без ответа в срок — как ошибки, перцентили — время ответа.
 */
function moveRows(summary: Pick<Summary, "websocket" | "duration_s">): OperationRow[] {
  return Object.entries(summary.websocket?.moves ?? {}).map(([name, move]) => {
    const max = move.reply_hist === undefined ? undefined : histogramMaxMs(move.reply_hist)
    return {
      operation: `${move.step} › ${name}`,
      method: "WS",
      path: `${move.step} › ${name}`,
      requests: move.sent,
      rps: summary.duration_s > 0 ? move.sent / summary.duration_s : 0,
      failedRate: move.sent > 0 ? move.unanswered / move.sent : 0,
      p50: move.reply_ms.med,
      p95: move.reply_ms.p95,
      p99: move.reply_ms.p99,
      ...(max === undefined ? {} : { max }),
      move: { step: move.step, name },
    }
  })
}

/**
 * Строки ходов — сразу под строкой своего шага: шаг узнаётся по имени строки (`nameOf`) или id операции; не нашёлся —
 * ходы остаются в конце.
 */
export function nestMoveRows<R extends OperationRow & { readonly name: string }>(rows: ReadonlyArray<R>): R[] {
  const moves = rows.filter((row) => row.move !== undefined)
  const out: R[] = []
  const placed = new Set<R>()
  for (const row of rows) {
    if (row.move !== undefined) continue
    out.push(row)
    for (const move of moves) {
      if (!placed.has(move) && (move.move!.step === row.name || move.move!.step === row.operation)) {
        out.push(move)
        placed.add(move)
      }
    }
  }
  return [...out, ...moves.filter((move) => !placed.has(move))]
}

function requestRows(summary: Pick<Summary, "operations" | "failures" | "duration_s">): OperationRow[] {
  return (summary.operations ?? []).map((op) => {
    const failed = summary.failures?.find((f) => f.operation === op.operation)
    const hist = "latency_hist" in op ? op.latency_hist : undefined
    const max = hist === undefined ? undefined : histogramMaxMs(hist)
    return {
      operation: op.operation,
      method: op.method,
      path: op.path,
      requests: op.requests,
      rps: summary.duration_s > 0 ? op.requests / summary.duration_s : 0,
      failedRate: failed !== undefined && failed.requests > 0 ? failed.failed / failed.requests : 0,
      p50: op.latency_ms.med,
      p95: op.latency_ms.p95,
      p99: op.latency_ms.p99,
      ...(max === undefined ? {} : { max }),
    }
  })
}

export type Column = "requests" | "rps" | "errors" | "p50" | "p95" | "p99" | "max"
export const COLUMNS: ReadonlyArray<Column> = ["requests", "rps", "errors", "p50", "p95", "p99", "max"]

/** Столбцы из cookie `cols` (через запятую); пусто или мусор — все. */
export function columnsOf(cookie: string | undefined): ReadonlyArray<Column> {
  const picked = (cookie ?? "").split(",").filter((c): c is Column => COLUMNS.includes(c as Column))
  return picked.length === 0 ? COLUMNS : COLUMNS.filter((c) => picked.includes(c))
}

/** Вид графиков из адреса: ось нагрузки и времени ответа, разрез строк. */
export type ChartView = {
  readonly load: "time" | "stages"
  readonly latency: "time" | "stages"
  readonly cut: "operations" | "handles"
  /** Разрез и вид «Нагрузки» по рядам (live-series): `load_cut`, `view`. */
  readonly loadCut: "transactions" | "operations" | "handles"
  readonly loadView: "stack" | "lines"
}

/** `?load=stages&latency=time&cut=handles`; по умолчанию время ответа по ступеням, если они есть с шагами. */
export function chartViewOf(params: URLSearchParams, hasStageSteps: boolean): ChartView {
  const pick = <T extends string>(name: string, values: ReadonlyArray<T>, fallback: T): T => {
    const value = params.get(name)
    return values.includes(value as T) ? (value as T) : fallback
  }
  return {
    load: pick("load", ["time", "stages"], "time"),
    latency: hasStageSteps ? pick("latency", ["time", "stages"], "stages") : "time",
    cut: pick("cut", ["operations", "handles"], "operations"),
    loadCut: pick("load_cut", ["transactions", "operations", "handles"], "transactions"),
    loadView: pick("view", ["stack", "lines"], "stack"),
  }
}

/** Адрес того же прогона с другим видом: только отличия от вида по умолчанию. */
export function viewHref(path: string, view: ChartView, hasStageSteps: boolean): string {
  const params = new URLSearchParams()
  if (view.load !== "time") params.set("load", view.load)
  if (hasStageSteps && view.latency !== "stages") params.set("latency", view.latency)
  if (view.cut !== "operations") params.set("cut", view.cut)
  if (view.loadCut !== "transactions") params.set("load_cut", view.loadCut)
  if (view.loadView !== "stack") params.set("view", view.loadView)
  const text = params.toString()
  return text === "" ? path : `${path}?${text}`
}
