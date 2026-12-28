// Ход прогона из снимков движка: `capacitylab.progress/2` несёт накопленные с начала нагрузки `sent` и
// `failed` и p99 последних секунд. Точка хода — разница двух снимков, поэтому пропущенный снимок не теряет
// запросов. Закрытые ступени снимка (`stages`) координатор копит отдельно (mergeLiveStages): снимок
// несёт только последние.
// Ряды (`live-series`): снимок несёт и накопленные итерации транзакций и счёты операций; точка — их разницы по
// заголовку `series`, который зафиксировал первый снимок с рядами.

import { Effect, Option, Predicate, Schema, SchemaTransformation, Struct } from "effect"
import { joinSeries, SERIES_MOVES_MAX, type SeriesFields } from "./summary"

export const PROGRESS_POINTS_LIMIT = 300

/** Операций в рядах хода по времени: графику хватает 8 подписей, таблица берёт все из последнего снимка. */
export const PROGRESS_SERIES_OPERATIONS = 8

// Снимок движка и сохранённый ход разбирает одна терпимая схема: испорченное поле или строка выпадают, а снимок
// остаётся (движок не повторяет снимок, а ход нужен графику, пока прогон идёт).

/** Поле снимка: испорченное выпадает, остальной снимок остаётся. */
const field = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  Schema.optionalKey(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)))

type Field = Schema.Top & { readonly DecodingServices: never }

/**
 * Строка снимка: обязательные поля и необязательные. Испорченное необязательное поле выпадает, строка остаётся;
 * испорченное обязательное — выпадает строка. `tolerant` даёт тот же тип, что `strict`, только разбирает медленнее.
 */
const row = <R extends Schema.Struct.Fields, O extends Record<string, Field>>(required: R, optional: O) => {
  const strict = Schema.Struct({ ...required, ...Struct.map(optional, Schema.optionalKey) })
  const tolerant = Schema.Struct({
    ...required,
    ...Object.fromEntries(Object.entries(optional).map(([key, schema]) => [key, field(schema)])),
  })
  return { strict, tolerant: tolerant as unknown as Schema.Codec<typeof strict.Type, unknown> }
}

/**
 * Массив строк снимка: испорченная строка выпадает, остальные остаются (как ступени в liveStageOf). Целый массив
 * разбирается одним строгим проходом, терпимо — только строка, которую строгий не принял: ход в 300 точек
 * читается на каждом снимке.
 */
const rowsOf = <A>({
  strict,
  tolerant,
}: {
  readonly strict: Schema.Codec<A, unknown>
  readonly tolerant: Schema.Codec<A, unknown>
}) => {
  const decodeAll = Schema.decodeUnknownOption(Schema.Array(strict))
  const decodeOne = Schema.decodeUnknownOption(strict)
  const decodeTolerant = Schema.decodeUnknownOption(tolerant)
  const rowOf = (item: unknown): Option.Option<A> => Option.orElse(decodeOne(item), () => decodeTolerant(item))
  return Schema.Array(Schema.Unknown).pipe(
    Schema.decodeTo(
      // Строки уже разобраны: второй проход по ним не нужен.
      Schema.declare((rows: unknown): rows is ReadonlyArray<A> => Array.isArray(rows)),
      SchemaTransformation.transform<ReadonlyArray<A>, ReadonlyArray<unknown>>({
        decode: (items) =>
          Option.getOrElse(decodeAll(items), () => items.flatMap((item) => Option.toArray(rowOf(item)))),
        encode: (rows) => rows,
      }),
    ),
  )
}

/** Счёт или время снимка: конечное и не меньше нуля. */
const Count = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const isCount = Schema.is(Count)
const Numbers = Schema.Array(Count)
const Names = Schema.Array(Schema.String)

/** Причины провалов (`live-failures`) по имени: испорченная или нулевая причина выпадает, остальные остаются. */
const Reasons = Schema.Record(Schema.String, Schema.Unknown).pipe(
  Schema.decodeTo(
    Schema.Record(Schema.String, Count),
    SchemaTransformation.transform({
      decode: (counts) =>
        Object.fromEntries(
          Object.entries(counts).flatMap(([key, n]) => (key.length <= 120 && isCount(n) && n > 0 ? [[key, n]] : [])),
        ),
      encode: (counts) => counts,
    }),
  ),
)

/**
 * Точка хода (`nextProgress`): окно с `t_s` секунды нагрузки длиной `seconds`. `p99_ms` после слияния — верхняя
 * оценка. Ряды — по заголовку `series` хода: `tx` по `workflows`, `op_*` по `operations`; `op_p95_ms` — p95
 * последних секунд.
 */
const ProgressPointRow = row(
  { t_s: Count, seconds: Count, sent: Count, failed: Count, p99_ms: Count },
  {
    tx_total: Count,
    tx: Numbers,
    op_sent: Numbers,
    op_failed: Numbers,
    op_p95_ms: Numbers,
    rooms: Count,
    players: Count,
    moves_sent: Count,
    messages: Count,
    reply_p95_ms: Count,
    move_p95_ms: Numbers,
  },
)
export type ProgressPoint = typeof ProgressPointRow.strict.Type

/** Имена рядов хода: массивы точек выровнены по ним; `moves` — ходы игры (`game-series`), дописываются по мере появления. */
const ProgressSeriesSchema = Schema.Struct({ workflows: Names, operations: Names, moves: field(Names) })
export type ProgressSeries = typeof ProgressSeriesSchema.Type

const MoveRow = row({ name: Schema.String.check(Schema.isMaxLength(120)) }, { reply_p95_ms: Count })

/**
 * Снимок движка `capacitylab.progress/2` (`PUT /runs/:id/progress`) и сохранённый ход (последний
 * снимок с `series` и `points`, `src/coordinator/solo.ts`). Поля, которых нет здесь, читатели не видят.
 */
export const ProgressSnapshot = Schema.Struct({
  elapsed_s: field(Count),
  sent: field(Count),
  failed: field(Count),
  p99_ms: field(Count),
  in_flight: field(Count),
  transactions_total: field(Count),
  transactions: field(rowsOf(row({ workflow: Schema.String }, { iterations: Count }))),
  operations: field(
    rowsOf(
      row(
        { operation: Schema.String },
        {
          sent: Count,
          failed: Count,
          recent_p95_ms: Count,
          p50_ms: Count,
          p95_ms: Count,
          p99_ms: Count,
          max_ms: Count,
          reasons: Reasons,
        },
      ),
    ),
  ),
  /** Ряды игры у прогона с комнатами (`game-series`). */
  game: field(
    Schema.Struct({
      rooms: field(Count),
      players: field(Count),
      moves_sent: field(Count),
      messages: field(Count),
      reply_p95_ms: field(Count),
      moves: field(rowsOf(MoveRow)),
    }),
  ),
  /** Причины провалов медиаучастников (`live-failures`). */
  media_failed: field(Reasons),
  /** Онлайн-сигнал очереди (online-run-diagnostics): Worker отдаёт его как есть. */
  queue_buildup: Schema.optionalKey(Schema.Unknown),
  /** Заголовок рядов точек сохранённого хода. */
  series: field(ProgressSeriesSchema),
  /** Точки сохранённого хода. */
  points: field(rowsOf(ProgressPointRow)),
})
export type ProgressSnapshot = typeof ProgressSnapshot.Type

/** Последний снимок без хода (`series`, `points`): статусу прогона и провалам точки не нужны, а их до 300. */
export const LiveSnapshot = ProgressSnapshot.mapFields(Struct.omit(["series", "points"]))
export type LiveSnapshot = typeof LiveSnapshot.Type

const decodeSnapshot = Schema.decodeUnknownOption(ProgressSnapshot)
const decodeLiveSnapshot = Schema.decodeUnknownOption(LiveSnapshot)

/** Снимок из чего угодно: не объект — пустой снимок. */
export const progressSnapshotOf = (value: unknown): ProgressSnapshot =>
  Option.getOrElse(decodeSnapshot(value), () => ({}))

type Snapshot = LiveSnapshot
type Game = NonNullable<Snapshot["game"]>

/** Заголовок с ходами снимка: новые имена — в конец, до SERIES_MOVES_MAX (старые точки короче — их ходов там не было). */
const withMoves = (header: ProgressSeries, snapshot: Snapshot): ProgressSeries => {
  const moves = [...(header.moves ?? [])]
  for (const { name } of snapshot.game?.moves ?? [])
    if (!moves.includes(name) && moves.length < SERIES_MOVES_MAX) moves.push(name)
  return moves.length === 0 ? header : { ...header, moves }
}

/** p95 до десятых: графику хватает, а ход пишется раз в секунду (ответ быстрее 0,05 ms — не разрыв линии). */
const tenths = (ms: number | undefined): number =>
  ms !== undefined && ms > 0 ? Math.max(0.1, Math.round(ms * 10) / 10) : 0

/** Ряды игры точки: комнаты и участники — сейчас, ходы и сообщения — разницы, p95 — недавние. */
function gamePoint(header: ProgressSeries, from: Snapshot | null, game: Game | undefined): SeriesFields {
  if (game === undefined) return {}
  const before = from?.game
  const moves = new Map((game.moves ?? []).map((row) => [row.name, row] as const))
  return {
    rooms: game.rooms ?? 0,
    players: game.players ?? 0,
    moves_sent: delta(game.moves_sent, before?.moves_sent),
    messages: delta(game.messages, before?.messages),
    reply_p95_ms: tenths(game.reply_p95_ms),
    ...(header.moves === undefined
      ? {}
      : { move_p95_ms: header.moves.map((name) => tenths(moves.get(name)?.reply_p95_ms)) }),
  }
}

const hasSeries = (snapshot: Snapshot): boolean =>
  snapshot.transactions !== undefined || snapshot.operations !== undefined || snapshot.game !== undefined

/** Заголовок из снимка: транзакции — как пришли (движок шлёт не больше 8), операции — первые 8. */
const headerOf = (snapshot: Snapshot): ProgressSeries => ({
  workflows: (snapshot.transactions ?? []).map((row) => row.workflow),
  operations: (snapshot.operations ?? []).map((row) => row.operation).slice(0, PROGRESS_SERIES_OPERATIONS),
})

type Operation = NonNullable<Snapshot["operations"]>[number]

/** Поле строки снимка по имени; нет строки или поля — undefined. */
const byName = <R, K extends keyof R>(rows: ReadonlyArray<R> | undefined, name: (row: R) => string, field: K) => {
  const index = new Map((rows ?? []).map((row) => [name(row), row] as const))
  return (key: string): R[K] | undefined => index.get(key)?.[field]
}
const workflowOf = (row: { readonly workflow: string }) => row.workflow
const operationOf = (row: Operation) => row.operation

/** Прирост накопленного счётчика: прежнего нет — от 0, счётчик назад (перезапуск движка) — 0. */
const delta = (now: number | undefined, before: number | undefined): number => {
  if (now === undefined) return 0
  const from = before ?? 0
  return now >= from ? now - from : 0
}

/** Ряды точки: разницы итераций и счётов операций против прежнего снимка, p95 операций — недавний. */
function seriesPoint(header: ProgressSeries, from: Snapshot | null, snapshot: Snapshot): SeriesFields {
  const txNow = byName(snapshot.transactions, workflowOf, "iterations")
  const txBefore = byName(from?.transactions, workflowOf, "iterations")
  const sentNow = byName(snapshot.operations, operationOf, "sent")
  const sentBefore = byName(from?.operations, operationOf, "sent")
  const failedNow = byName(snapshot.operations, operationOf, "failed")
  const failedBefore = byName(from?.operations, operationOf, "failed")
  const p95 = byName(snapshot.operations, operationOf, "recent_p95_ms")
  const total = snapshot.transactions_total
  return {
    ...(total === undefined ? {} : { tx_total: delta(total, from?.transactions_total) }),
    tx: header.workflows.map((name) => delta(txNow(name), txBefore(name))),
    op_sent: header.operations.map((name) => delta(sentNow(name), sentBefore(name))),
    op_failed: header.operations.map((name) => delta(failedNow(name), failedBefore(name))),
    op_p95_ms: header.operations.map((name) => tenths(p95(name))),
  }
}

/**
 * Пока точек больше предела — две соседние в одну: самая короткая пара, из равных — старейшая. Так старые секунды
 * укрупняются ступенями 2 → 4 → 8 s и весь ход остаётся на оси (раньше первая точка росла, пока не съедала начало).
 * Счёты складываются, p99 и p95 — наибольшие.
 */
export function capPoints(points: ReadonlyArray<ProgressPoint>, limit = PROGRESS_POINTS_LIMIT): ProgressPoint[] {
  const out = [...points]
  while (out.length > limit && out.length >= 2) {
    let i = 0
    for (let k = 1; k < out.length - 1; k++) {
      if (out[k]!.seconds + out[k + 1]!.seconds < out[i]!.seconds + out[i + 1]!.seconds) i = k
    }
    const [a, b] = [out[i]!, out[i + 1]!]
    out.splice(i, 2, {
      t_s: a.t_s,
      seconds: a.seconds + b.seconds,
      sent: a.sent + b.sent,
      failed: a.failed + b.failed,
      p99_ms: Math.max(a.p99_ms, b.p99_ms),
      ...joinSeries([a, b]),
    })
  }
  return out
}

/** Сохранённый ход: последний снимок как пришёл, заголовок рядов и точки. */
export type StoredProgress = Readonly<Record<string, unknown>> & {
  readonly series?: ProgressSeries
  readonly points: ReadonlyArray<ProgressPoint>
}

/**
 * Что записать в `progress` после снимка `/2`: точки прежнего хода и новая точка.
 * Последний снимок хранится целиком (все операции — живой таблице); `series` — заголовок рядов точек.
 * Прежний ход и снимок разбирает ProgressSnapshot: испорченное поле не учитывается, а не роняет ход.
 */
export function nextProgress(previous: unknown, raw: Readonly<Record<string, unknown>>): StoredProgress {
  const from = previous === null ? null : progressSnapshotOf(previous)
  const snapshot = Option.getOrElse(decodeLiveSnapshot(raw), (): LiveSnapshot => ({}))
  // Движок выбирает ряды по плану один раз: заголовок не меняется, имена вне его не учитываются.
  const fixed = from?.series ?? (hasSeries(snapshot) ? headerOf(snapshot) : undefined)
  const header = fixed === undefined ? undefined : withMoves(fixed, snapshot)
  const stored = (points: ReadonlyArray<ProgressPoint>): StoredProgress => ({
    ...raw,
    ...(header === undefined ? {} : { series: header }),
    points,
  })
  const { elapsed_s: elapsed, sent, failed } = snapshot
  const points = from?.points ?? []
  if (elapsed === undefined || sent === undefined || failed === undefined) return stored(points)
  const prevElapsed = from?.elapsed_s ?? 0
  const prevSent = from?.sent ?? 0
  const prevFailed = from?.failed ?? 0
  const seconds = elapsed - prevElapsed
  // Снимок той же секунды или счётчики назад (перезапуск движка) — точки нет, только последний снимок.
  if (seconds <= 0 || sent < prevSent || failed < prevFailed) return stored(points)
  const point: ProgressPoint = {
    t_s: prevElapsed,
    seconds,
    sent: sent - prevSent,
    failed: failed - prevFailed,
    p99_ms: snapshot.p99_ms ?? 0,
    ...(header === undefined || !hasSeries(snapshot)
      ? {}
      : { ...seriesPoint(header, from, snapshot), ...gamePoint(header, from, snapshot.game) }),
  }
  return stored(capPoints([...points, point]))
}

/** Предел закрытых ступеней хода: столько же решений держит сводка поиска. */
export const LIVE_STAGES_LIMIT = 64

/** Предел операций в рядах хода и сводки (`live-series`). */
export const LIVE_STEPS_LIMIT = 16

/**
 * Закрытая ступень живого хода (движок, `generator/engine/internal/runner/live.go`): полка нужной длины или ступень
 * поиска. Ответы, ошибки и p95 — после перехода; `verdict` — вердикт ступени, который движок вынес по ходу (нет —
 * ступень поиска закрыл `target_stop`); `end` — как закрылась полка; `decision` — решение поиска после неё.
 * Источник правды — сводка: эти числа видно, пока прогон идёт. Исходы — строки, а не перечни: новый исход движка
 * не должен ломать разбор ответа `GET /runs/:id` в уже установленном CLI.
 */
export const LiveStage = Schema.Struct({
  /** Как id фазы плана (shared/load-plan.ts) или ступени поиска `sN`. */
  id: Schema.String.check(Schema.isMaxLength(128)),
  start_s: Schema.Finite,
  duration_s: Schema.Finite,
  rps: Schema.Finite,
  requests: Schema.Finite,
  failed: Schema.Finite,
  p95_ms: Schema.Finite,
  first_event_p95_ms: Schema.optionalKey(Schema.Finite),
  verdict: Schema.optionalKey(Schema.String),
  end: Schema.String,
  /**
   * Операции ступени: `[запросы, ошибки, p95 мс]` по порядку `operations` снимка, без имён (`live-series`):
   * 64 ступени × 16 операций — ~15 КБ. Только кабинету: `GET /runs/{id}` их не отдаёт.
   */
  steps: Schema.optionalKey(
    Schema.Array(Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite])).check(
      Schema.isMaxLength(LIVE_STEPS_LIMIT),
    ),
  ),
  /** Решение поиска по ступени; у поиска комнат — `level`/`next_level` (комнаты в игре) вместо `rps`/`next_rps`. */
  decision: Schema.optionalKey(
    Schema.Struct({
      stage: Schema.String,
      start_s: Schema.Finite,
      rps: Schema.optionalKey(Schema.Finite),
      level: Schema.optionalKey(Schema.Finite),
      outcome: Schema.String,
      next_rps: Schema.optionalKey(Schema.Finite),
      next_level: Schema.optionalKey(Schema.Finite),
      pause_s: Schema.optionalKey(Schema.Finite),
      recovery_timeout: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  /** Ступень поиска комнат: `rps` — комнат в игре, так их и называть (`units` сценария). */
  units: Schema.optionalKey(Schema.Struct({ one: Schema.String, many: Schema.String })),
})
export type LiveStage = typeof LiveStage.Type

const decodeLiveStage = Schema.decodeUnknownOption(LiveStage)
const sameStage = Schema.toEquivalence(LiveStage)

/** Ступень с испорченными `steps` остаётся ступенью: без операций, а не выпадает целиком. */
const liveStageOf = (item: unknown): Option.Option<LiveStage> => {
  const stage = decodeLiveStage(item)
  if (Option.isSome(stage) || !Predicate.isObject(item) || !Predicate.hasProperty(item, "steps")) return stage
  const { steps: _steps, ...rest } = item
  return decodeLiveStage(rest)
}

const liveStagesFrom = (value: unknown): LiveStage[] =>
  Array.isArray(value) ? value.flatMap((item) => Option.toArray(liveStageOf(item))) : []

/**
 * Ступени после снимка: прежние и ступени снимка по `id` (та же ступень — из снимка), по началу, не больше предела.
 * `undefined` — снимок ничего не добавил и не изменил: писать нечего.
 */
export function mergeLiveStages(stored: ReadonlyArray<LiveStage>, incoming: unknown): LiveStage[] | undefined {
  const fresh = liveStagesFrom(incoming)
  const byId = new Map(stored.map((stage) => [stage.id, stage]))
  let changed = false
  for (const incoming of fresh) {
    const before = byId.get(incoming.id)
    // Движок срезает `steps` старых ступеней, когда снимок не влезает: срез не стирает сохранённые.
    const stage =
      incoming.steps === undefined && before?.steps !== undefined
        ? Option.getOrElse(decodeLiveStage({ ...incoming, steps: before.steps }), () => incoming)
        : incoming
    if (before !== undefined && sameStage(before, stage)) continue
    byId.set(stage.id, stage)
    changed = true
  }
  if (!changed) return undefined
  return [...byId.values()].sort((a, b) => a.start_s - b.start_s).slice(-LIVE_STAGES_LIMIT)
}

/** Операций с провалами в живом ходе (`live-failures`): строк хватает, остальные видно в сводке. */
export const LIVE_FAILURES_LIMIT = 8

const Counts = Schema.Record(Schema.String, Schema.Finite)

/**
 * Провалы живого хода (`live-failures`): у операции — причины с начала нагрузки (статус HTTP или исход сессии
 * WebSocket/SSE: media, timeout, closed…; движок шлёт до 4, прочие — other), у медиаучастников — причины провала
 * (token, connect, ice, disconnected, no_media). Строки, а не перечни: новая причина движка не ломает разбор.
 */
export const LiveFailures = Schema.Struct({
  operations: Schema.Array(Schema.Struct({ operation: Schema.String, failed: Schema.Finite, reasons: Counts })).check(
    Schema.isMaxLength(LIVE_FAILURES_LIMIT),
  ),
  media_failed: Schema.optionalKey(Counts),
})
export type LiveFailures = typeof LiveFailures.Type

/** Провалы из снимка движка; провалов нет или снимок до `live-failures` (без `reasons`) — undefined. */
export function liveFailuresOf(snapshot: LiveSnapshot | null | undefined): LiveFailures | undefined {
  const operations = (snapshot?.operations ?? [])
    .flatMap(({ operation, failed = 0, reasons = {} }) => (failed > 0 ? [{ operation, failed, reasons }] : []))
    .slice(0, LIVE_FAILURES_LIMIT)
  const media = snapshot?.media_failed ?? {}
  if (operations.length === 0 && Object.keys(media).length === 0) return undefined
  return { operations, ...(Object.keys(media).length === 0 ? {} : { media_failed: media }) }
}

/** Ход прогона для терминала CLI: счёты с начала нагрузки и таблица операций. `iterations` нет у прогона из нескольких машин. */
export const LiveProgress = Schema.Struct({
  elapsed_s: Schema.Finite,
  in_flight: Schema.Finite,
  sent: Schema.Finite,
  failed: Schema.Finite,
  iterations: Schema.optionalKey(Schema.Finite),
  p99_ms: Schema.optionalKey(Schema.Finite),
  operations: Schema.Array(
    Schema.Struct({
      operation: Schema.String,
      sent: Schema.Finite,
      failed: Schema.Finite,
      p95_ms: Schema.optionalKey(Schema.Finite),
      reasons: Schema.optionalKey(Counts),
    }),
  ),
})
export type LiveProgress = typeof LiveProgress.Type

/** Ход из снимка движка; снимок без времени — нагрузка ещё не началась. */
export function liveProgressOf(snapshot: LiveSnapshot): LiveProgress | undefined {
  if (snapshot.elapsed_s === undefined) return undefined
  return {
    elapsed_s: snapshot.elapsed_s,
    in_flight: snapshot.in_flight ?? 0,
    sent: snapshot.sent ?? 0,
    failed: snapshot.failed ?? 0,
    ...(snapshot.transactions_total === undefined ? {} : { iterations: snapshot.transactions_total }),
    ...(snapshot.p99_ms === undefined ? {} : { p99_ms: snapshot.p99_ms }),
    operations: (snapshot.operations ?? []).map(({ operation, sent = 0, failed = 0, p95_ms, reasons }) => ({
      operation,
      sent,
      failed,
      ...(p95_ms === undefined ? {} : { p95_ms }),
      ...(reasons === undefined || Object.keys(reasons).length === 0 ? {} : { reasons }),
    })),
  }
}

const byCount = (counts: Record<string, number>): string =>
  Object.entries(counts)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .map(([key, n]) => `${key} ×${n}`)
    .join(", ")

/**
 * Строки провалов: `play: 3 failed — media: token ×3`, `login: 5 failed — 503 ×3, timeout ×2`. Исход `media`
 * раскрывается причинами медиаучастников (они общие на прогон).
 */
export function liveFailureLines(failures: LiveFailures | undefined): string[] {
  if (failures === undefined) return []
  const media = failures.media_failed === undefined ? "" : byCount(failures.media_failed)
  const lines = failures.operations.map(({ operation, failed, reasons }) => {
    const parts = Object.entries(reasons)
      .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
      .map(([key, n]) => (key === "media" && media !== "" ? `media: ${media}` : `${key} ×${n}`))
    return `${operation}: ${failed} failed${parts.length === 0 ? "" : ` — ${parts.join(", ")}`}`
  })
  if (media !== "" && !failures.operations.some(({ reasons }) => "media" in reasons)) lines.push(`media: ${media}`)
  return lines
}
