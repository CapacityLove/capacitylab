// Ряды транзакций и операций на странице прогона (openspec/changes/archive/2026-12-21-live-series, «Кабинет»): чистые функции над
// точками хода и `timeline` сводки. Ряды без данных — undefined: страница рисует как раньше.
import type { LiveStage, ProgressSeries, ProgressSnapshot } from "../progress"
import type { SeriesFields, Summary } from "../summary"
import { LIVE_SMOOTH_S, type ViewPoint } from "./run"
import { decisionLevel } from "../search-answer"

/** Точка рядов: конец окна, его длина, общие счёты и массивы по спискам `workflows`/`operations`. */
export type SeriesPoint = {
  readonly end: number
  readonly seconds: number
  readonly sent: number
  readonly txTotal: number
  readonly tx: ReadonlyArray<number>
  readonly opSent: ReadonlyArray<number>
  readonly opFailed: ReadonlyArray<number>
  /** p95 операции; null — ответов в точке не было (разрыв линии). */
  readonly opP95: ReadonlyArray<number | null>
}

export type SeriesData = {
  readonly workflows: ReadonlyArray<string>
  readonly operations: ReadonlyArray<string>
  readonly points: ReadonlyArray<SeriesPoint>
}

/**
 * Точка хода (shared/analysis/progress.ts ProgressPoint) или `timeline` сводки: обе уже разобраны схемой, у сводки — Summary,
 * у хода — ProgressSnapshot.
 */
type RowPoint = { readonly t_s: number; readonly seconds: number; readonly sent: number } & SeriesFields

/** Ход: заголовок рядов и точки. */
type LiveRows = { readonly series?: ProgressSeries | undefined; readonly points: ReadonlyArray<RowPoint> }

/** Массив точки по длине заголовка: нет массива или значения — 0. */
const aligned = (values: ReadonlyArray<number> | undefined, n: number): number[] =>
  Array.from({ length: n }, (_, i) => values?.[i] ?? 0)

/** Точка рядов по заголовку; `measured` — есть ли у операции p95 в этой точке. */
const seriesPointOf = (
  p: RowPoint,
  header: Pick<ProgressSeries, "workflows" | "operations">,
  measured: (sent: number, p95: number) => boolean,
): SeriesPoint => {
  const operations = header.operations.length
  const opSent = aligned(p.op_sent, operations)
  return {
    end: p.t_s + p.seconds,
    seconds: p.seconds,
    sent: p.sent,
    txTotal: p.tx_total ?? 0,
    tx: aligned(p.tx, header.workflows.length),
    opSent,
    opFailed: aligned(p.op_failed, operations),
    opP95: aligned(p.op_p95_ms, operations).map((p95, k) => (measured(opSent[k]!, p95) ? p95 : null)),
  }
}

/** Ряды итога из `timeline` и `timeline_series`; линия p95 рвётся там, где операция в точке ничего не отправила. */
export function summarySeries(
  summary: Pick<Summary, "timeline" | "timeline_series"> | null | undefined,
): SeriesData | undefined {
  const header = summary?.timeline_series
  const timeline = summary?.timeline ?? []
  if (header === undefined || timeline.length === 0) return undefined
  const { workflows, operations } = header
  return { workflows, operations, points: timeline.map((p) => seriesPointOf(p, header, (sent) => sent > 0)) }
}

/** Ряды хода. Линия рвётся, где недавний p95 — 0 (точка хода — 1 s, p95 в ней — за 5 s). */
export function liveSeries({ series, points }: LiveRows): SeriesData | undefined {
  if (series === undefined) return undefined
  const rows = points.filter((p) => p.tx !== undefined || p.tx_total !== undefined)
  if (rows.length === 0) return undefined
  const { workflows, operations } = series
  return { workflows, operations, points: rows.map((p) => seriesPointOf(p, series, (_, p95) => p95 > 0)) }
}

/** Слой нагрузки: имя, цвет и частота во времени (сглаженная, как факт хода). */
export type LoadLayer = { readonly key: string; readonly name: string; readonly values: ReadonlyArray<ViewPoint> }

/** Частота во времени по окнам за последние `LIVE_SMOOTH_S` секунд, как `smoothed` в run.ts. */
function rateOf(points: ReadonlyArray<SeriesPoint>, count: (p: SeriesPoint) => number): ViewPoint[] {
  return points.map((p) => {
    const recent = points.filter((o) => o.end <= p.end && o.end > p.end - LIVE_SMOOTH_S)
    const seconds = recent.reduce((s, o) => s + o.seconds, 0)
    return { t: p.end, v: seconds > 0 ? recent.reduce((s, o) => s + count(o), 0) / seconds : 0 }
  })
}

export const OTHER_LAYER = "__other"

/**
 * Слои «Нагрузки» по разрезу: транзакции — `tx` и «Прочие» (`tx_total` минус транзакции рядов), операции —
 * `op_sent` и «Прочие» (запросы вне рядов), ручки — операции с тем же методом и путём вместе.
 */
export function loadLayers(
  data: SeriesData,
  cut: "transactions" | "operations" | "handles",
  handleOf: (operation: string) => string | undefined,
): LoadLayer[] {
  const { points } = data
  if (cut === "transactions") {
    const layers = data.workflows.map((name, k) => ({ key: name, name, values: rateOf(points, (p) => p.tx[k] ?? 0) }))
    const other = rateOf(points, (p) => Math.max(0, p.txTotal - p.tx.reduce((s, v) => s + v, 0)))
    return other.some((p) => p.v > 0) ? [...layers, { key: OTHER_LAYER, name: OTHER_LAYER, values: other }] : layers
  }
  const groups = new Map<string, number[]>()
  data.operations.forEach((op, k) => {
    const key = cut === "handles" ? (handleOf(op) ?? op) : op
    groups.set(key, [...(groups.get(key) ?? []), k])
  })
  const layers = [...groups].map(([key, ks]) => ({
    key,
    name: key,
    values: rateOf(points, (p) => ks.reduce((s, k) => s + (p.opSent[k] ?? 0), 0)),
  }))
  const other = rateOf(points, (p) => Math.max(0, p.sent - p.opSent.reduce((s, v) => s + v, 0)))
  return other.some((p) => p.v > 0) ? [...layers, { key: OTHER_LAYER, name: OTHER_LAYER, values: other }] : layers
}

/** Всего в разрезе: транзакции/с или запросы/с, как сумма слоёв. */
export function loadTotal(data: SeriesData, cut: "transactions" | "operations" | "handles"): ViewPoint[] {
  return rateOf(data.points, (p) => (cut === "transactions" ? p.txTotal : p.sent))
}

/** p95 операций во времени; null — разрыв. */
export function latencyLines(data: SeriesData): ReadonlyArray<{
  readonly operation: string
  readonly values: ReadonlyArray<{ readonly t: number; readonly s: number; readonly v: number | null }>
}> {
  return data.operations.map((operation, k) => ({
    operation,
    values: data.points.map((p) => ({ t: p.end, s: p.seconds, v: p.opP95[k] ?? null })),
  }))
}

/** Транзакций/с за последние `LIVE_SMOOTH_S` секунд хода. */
export function liveTps(data: SeriesData): number {
  return loadTotal(data, "transactions").at(-1)?.v ?? 0
}

type Decision = {
  readonly start_s: number
  readonly rps: number
  readonly next_rps?: number
  readonly pause_s?: number
}

/**
 * План поиска пунктиром — целевая частота каждой закрытой ступени, итераций/с. В ходе — из `decision` ступеней
 * хода и `next_rps` последней до `now`; в итоге — из `search.decisions` с длительностью ступеней сводки. Пока
 * решений нет — пусто.
 */
export function searchPlan(
  decisions: ReadonlyArray<Decision & { readonly duration_s: number }>,
  now?: number,
): ViewPoint[] {
  const out: ViewPoint[] = []
  decisions.forEach((d, i) => {
    const end = d.start_s + d.duration_s
    out.push({ t: d.start_s, v: d.rps }, { t: end, v: d.rps })
    // Пауза после fail: генератор молчит — план тоже 0, как факт.
    const next = decisions[i + 1]?.start_s ?? (now !== undefined ? end + (d.pause_s ?? 0) : end)
    if (next - end >= 1) out.push({ t: end, v: 0 }, { t: next, v: 0 })
  })
  const last = decisions.at(-1)
  if (last?.next_rps !== undefined && now !== undefined) {
    const from = last.start_s + last.duration_s + (last.pause_s ?? 0)
    if (now > from) out.push({ t: from, v: last.next_rps }, { t: now, v: last.next_rps })
  }
  return out
}

/** Решения поиска хода: закрытые ступени с `decision`, по времени. */
export function liveDecisions(stages: ReadonlyArray<LiveStage>): Array<Decision & { duration_s: number }> {
  return (
    stages
      // Ступени поиска комнат (`level`, без `rps`) — комнаты в игре, а не частота: на графике частоты им места нет.
      .flatMap((s) =>
        s.decision?.rps === undefined
          ? []
          : [
              {
                start_s: s.start_s,
                duration_s: s.duration_s,
                rps: s.decision.rps,
                ...(s.decision.next_rps === undefined ? {} : { next_rps: s.decision.next_rps }),
                ...(s.decision.pause_s === undefined ? {} : { pause_s: s.decision.pause_s }),
              },
            ],
      )
      .sort((a, b) => a.start_s - b.start_s)
  )
}

/** Решения поиска итога с длительностью ступеней сводки. */
export function summaryDecisions(
  summary: Pick<Summary, "search" | "stages"> | null | undefined,
): Array<Decision & { duration_s: number }> {
  // Поиск комнат: уровень — комнаты в игре, а не частота, пунктира плана частоты у него нет.
  if (summary?.search?.unit === "rooms") return []
  const stages = new Map((summary?.stages ?? []).map((s) => [s.id, s.duration_s] as const))
  return (summary?.search?.decisions ?? []).map((d) => ({
    start_s: d.start_s,
    duration_s: stages.get(d.stage) ?? 0,
    rps: decisionLevel(d),
  }))
}

/** Строка живой таблицы операций: из последних снимков частей; при нескольких частях перцентили — наибольшие. */
export type LiveOperationRow = {
  readonly operation: string
  readonly requests: number
  readonly rps: number
  readonly failedRate: number
  readonly p50: number
  readonly p95: number
  readonly p99: number
  readonly max: number
}

export function liveOperationRows(snapshot: Pick<ProgressSnapshot, "elapsed_s" | "operations">): LiveOperationRow[] {
  const elapsed = snapshot.elapsed_s ?? 0
  return (snapshot.operations ?? []).map((op) => {
    const { sent = 0, failed = 0 } = op
    return {
      operation: op.operation,
      requests: sent,
      rps: elapsed > 0 ? sent / elapsed : 0,
      failedRate: sent > 0 ? failed / sent : 0,
      p50: op.p50_ms ?? 0,
      p95: op.p95_ms ?? 0,
      p99: op.p99_ms ?? 0,
      max: op.max_ms ?? 0,
    }
  })
}

/** Отметка ступени на графике времени: начало, подпись («16 games», «40 it/s»). */
export type StageMark = { readonly t: number; readonly label: string }

const levelLabel = (
  level: number,
  units: { readonly one: string; readonly many: string } | undefined,
  rooms: boolean,
): string =>
  rooms ? `${level} ${level === 1 ? (units?.one ?? "room") : (units?.many ?? "rooms")}` : `${+level.toFixed(2)} it/s`

/** Границы ступеней поиска итога: начало каждой ступени и её уровень (комнаты — в `units` сценария). */
export function summaryStageMarks(summary: Pick<Summary, "search"> | null | undefined): StageMark[] {
  const search = summary?.search
  if (search === undefined) return []
  const rooms = search.unit === "rooms"
  return search.decisions.map((d) => ({ t: d.start_s, label: levelLabel(decisionLevel(d), search.unit_names, rooms) }))
}

/** Границы закрытых ступеней поиска хода. */
export function liveStageMarks(stages: ReadonlyArray<LiveStage>): StageMark[] {
  return stages
    .flatMap((s) => {
      const d = s.decision
      if (d === undefined) return []
      const level = d.level ?? d.rps
      return level === undefined ? [] : [{ t: s.start_s, label: levelLabel(level, s.units, d.level !== undefined) }]
    })
    .sort((a, b) => a.t - b.t)
}

/**
 * p95 ответа на ход по ступеням итога (WebSocket, `reply`): горизонталь на длину ступени, между ступенями — разрыв.
 * Общая линия — «reply» шага, у именованных ходов — по линии «шаг › ход». Посекундных рядов ответа нет, поэтому
 * ступень — одно значение.
 */
export function replyLines(
  summary: Pick<Summary, "stages" | "search" | "websocket"> | null | undefined,
): ReadonlyArray<{
  readonly name: string
  readonly values: ReadonlyArray<{ readonly t: number; readonly v: number | null }>
}> {
  const stages = summary?.stages ?? []
  if (!stages.some((s) => s.websocket !== undefined)) return []
  const starts = new Map((summary?.search?.decisions ?? []).map((d) => [d.stage, d.start_s] as const))
  let cursor = 0
  const spans = stages.map((s) => {
    const start = starts.get(s.id) ?? cursor
    cursor = start + s.duration_s
    return { start, end: start + s.duration_s, ws: s.websocket }
  })
  const lineOf = (pick: (ws: NonNullable<(typeof spans)[number]["ws"]>) => number | undefined) =>
    spans.flatMap((span) => {
      const v = span.ws === undefined ? undefined : pick(span.ws)
      return v === undefined || !(v > 0)
        ? []
        : [
            { t: span.start, v },
            { t: span.end, v },
            { t: span.end, v: null },
          ]
    })
  const step = Object.values(summary?.websocket?.moves ?? {})[0]?.step ?? "reply"
  const out = [{ name: step === "reply" ? "reply" : `${step} › reply`, values: lineOf((ws) => ws.reply_ms.p95) }]
  const moves = [...new Set(stages.flatMap((s) => Object.keys(s.websocket?.moves ?? {})))]
  for (const name of moves) {
    const moveStep = stages.map((s) => s.websocket?.moves?.[name]?.step).find((v) => v !== undefined)
    out.push({
      name: moveStep === undefined ? name : `${moveStep} › ${name}`,
      values: lineOf((ws) => ws.moves?.[name]?.reply_ms.p95),
    })
  }
  return out.filter((line) => line.values.length > 0)
}

/**
 * Ряды игры (openspec/changes/game-series): у прогона с комнатами — комнаты и участники в игре, ходы и сообщения
 * в окне, p95 ответа на ход общий и по именам ходов; null — ответов в окне не было (разрыв линии).
 */
export type GamePoint = {
  readonly end: number
  readonly seconds: number
  readonly rooms: number
  readonly players: number
  readonly moves: number
  readonly messages: number
  readonly reply: number | null
  readonly byMove: ReadonlyArray<number | null>
}

export type GameData = { readonly moves: ReadonlyArray<string>; readonly points: ReadonlyArray<GamePoint> }

const gamePointOf = (p: RowPoint, moves: number): GamePoint => {
  const reply = p.reply_p95_ms ?? 0
  return {
    end: p.t_s + p.seconds,
    seconds: p.seconds,
    rooms: p.rooms ?? 0,
    players: p.players ?? 0,
    moves: p.moves_sent ?? 0,
    messages: p.messages ?? 0,
    reply: reply > 0 ? reply : null,
    byMove: aligned(p.move_p95_ms, moves).map((v) => (v > 0 ? v : null)),
  }
}

/** Ряды игры по точкам с комнатами; без них (старый движок, #517, или прогон без комнат) — undefined. */
const gameOf = (points: ReadonlyArray<RowPoint>, moves: ReadonlyArray<string> = []): GameData | undefined => {
  const rooms = points.filter((p) => p.rooms !== undefined)
  return rooms.length === 0 ? undefined : { moves, points: rooms.map((p) => gamePointOf(p, moves.length)) }
}

export const summaryGame = (
  summary: Pick<Summary, "timeline" | "timeline_series"> | null | undefined,
): GameData | undefined => gameOf(summary?.timeline ?? [], summary?.timeline_series?.moves)

export const liveGame = ({ series, points }: LiveRows): GameData | undefined => gameOf(points, series?.moves)

/**
 * «Нагрузка» игры: комнаты в игре ступенькой (значение держится всё окно точки), ходов/с и сообщений/с — сглаженно,
 * как факт хода.
 */
export function gameLoad(data: GameData): {
  readonly rooms: ViewPoint[]
  readonly moves: ViewPoint[]
  readonly messages: ViewPoint[]
} {
  const rate = (count: (p: GamePoint) => number): ViewPoint[] =>
    data.points.map((p) => {
      const recent = data.points.filter((o) => o.end <= p.end && o.end > p.end - LIVE_SMOOTH_S)
      const seconds = recent.reduce((s, o) => s + o.seconds, 0)
      return { t: p.end, v: seconds > 0 ? recent.reduce((s, o) => s + count(o), 0) / seconds : 0 }
    })
  return {
    rooms: data.points.flatMap((p) => [
      { t: p.end - p.seconds, v: p.rooms },
      { t: p.end, v: p.rooms },
    ]),
    moves: rate((p) => p.moves),
    messages: rate((p) => p.messages),
  }
}

/**
 * p95 ответа на ход во времени: общая линия «reply» и по линии на ход с именем; null — разрыв. В секунду, где ответил
 * ровно один именованный ход, общая линия совпадает с ним и не рисуется (null).
 */
export function gameReplyLines(data: GameData): ReadonlyArray<{
  readonly name: string
  readonly values: ReadonlyArray<{ readonly t: number; readonly s: number; readonly v: number | null }>
}> {
  const line = (pick: (p: GamePoint) => number | null) =>
    data.points.map((p) => ({ t: p.end, s: p.seconds, v: pick(p) }))
  const named = (p: GamePoint) => data.moves.reduce((n, _, k) => n + ((p.byMove[k] ?? null) === null ? 0 : 1), 0)
  return [
    { name: "reply", values: line((p) => (data.moves.length > 0 && named(p) === 1 ? null : p.reply)) },
    ...data.moves.map((name, k) => ({ name, values: line((p) => p.byMove[k] ?? null) })),
  ].filter((l) => l.values.some((p) => p.v !== null))
}

/**
 * Время ответа по ступеням для комнат: подпись ступени — уровень поиска («16 games»), p95 ответа на ход каждой
 * ступени — общий и по ходам (`stages[].websocket`). Без WebSocket у ступеней — пусто.
 */
export function stageReplies(summary: Pick<Summary, "stages" | "search"> | null | undefined): {
  readonly labels: ReadonlyArray<string>
  readonly series: ReadonlyArray<{ readonly name: string; readonly values: ReadonlyArray<number | null> }>
} {
  const stages = summary?.stages ?? []
  const marks = new Map((summary?.search?.decisions ?? []).map((d) => [d.stage, d] as const))
  const search = summary?.search
  const labels = stages.map((s) => {
    const d = marks.get(s.id)
    return d === undefined || search === undefined
      ? s.id
      : levelLabel(decisionLevel(d), search.unit_names, search.unit === "rooms")
  })
  if (!stages.some((s) => s.websocket !== undefined)) return { labels, series: [] }
  const pick = (v: number | undefined) => (v !== undefined && v > 0 ? v : null)
  const moves = [...new Set(stages.flatMap((s) => Object.keys(s.websocket?.moves ?? {})))]
  return {
    labels,
    series: [
      { name: "reply", values: stages.map((s) => pick(s.websocket?.reply_ms.p95)) },
      ...moves.map((name) => ({ name, values: stages.map((s) => pick(s.websocket?.moves?.[name]?.reply_ms.p95)) })),
    ].filter((line) => line.values.some((v) => v !== null)),
  }
}
