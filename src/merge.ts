// Сведение сводок параллельных машин одного прогона.
// У каждого поля сводки одно правило в таблице `Rules`: ключи таблицы — ключи схемы, поэтому новое поле без правила не
// проходит typecheck. Счётчики и гистограммы складываются, перцентили читаются из суммы гистограмм и не усредняются.
import { Predicate } from "effect"
import { addHistograms, histogramQuantile, type Histogram } from "../shared/analysis/histogram"
import { mergeTimeShare } from "../shared/analysis/time-share"
import {
  CHECK_STAGE_ROWS_MAX,
  ERROR_TEXTS_MAX,
  FAILED_AT_MAX,
  MAX_ADDRESS_ROWS,
  MAX_CERTIFICATES,
  MAX_TLS_ROWS,
  MAX_AUXILIARY_ROWS,
  MAX_CONNECTION_ROWS,
  MAX_TRANSPORT_ROWS,
  PART_POINT_REASONS_MAX,
  POINT_REASONS_MAX,
  RUN_WARNING_CODES,
  RUN_WARNINGS_MAX,
  SERIES_CHECKS_MAX,
  SERIES_METRICS_MAX,
  SERIES_MOVES_MAX,
  SERIES_OPERATIONS_MAX,
  SERIES_WORKFLOWS_MAX,
  SUMMARY_SCHEMA,
  UNMEASURED_STEPS_MAX,
  type AddressLoad,
  type Certificate,
  type NameLookups,
  type TlsConnections,
  type TlsHandshakes,
  type CheckRow,
  type ClientRetry,
  type ConnectionAddress,
  type OperationAddress,
  type Connections,
  type GeneratorError,
  type PoolRow,
  type Measured,
  type LimitRow,
  type MoveSummary,
  type OperationLatency,
  type Outcomes,
  type Reduced,
  type RegionResult,
  type RunMachine,
  type Resent,
  type RunWarning,
  type ScopeRow,
  type StageCause,
  type JudgedChecks,
  type StageCheckRow,
  type StageSummary,
  type TimeShareRow,
  type TimelineMore,
  type TimelinePoint,
  type TimingHist,
  type TimingMs,
  type Traffic,
  type WorkflowLatency,
  type TransportFailure,
  type UnmeasuredStep,
} from "../shared/analysis/summary"
import { hasSelfCheck, INVALID_SECOND_MS } from "../shared/analysis/self-check"
import { stageStartTimes } from "../shared/analysis/stages"
import { markOutliers } from "../shared/analysis/outliers"
import { stoppedItself } from "./runs"
import type { FailureText } from "../shared/analysis/summary"
import { hashPlace, mergeCustom, mergeHops, mergeLabelSets, mergeServerTiming } from "../shared/analysis/slices"
import type { MediaSummary, StreamSummary, Summary, TokenUsage, VoiceSummary, WebsocketSummary } from "./schema"

/** Одна часть параллельного прогона: её регион, вес в плане и сводка; null — часть результата не прислала. */
export type RunPartResult = {
  region: string
  weight: number
  summary: Summary | null
  /** Счёт кадров части: показывается у региона, только если её сводки нет. */
  partial?: RegionResult["partial"]
}

/** Правило поля: `values` — его значения у частей, где поле есть, `rows` — сами строки частей; undefined — поля нет. */
type Rule<Value, Row> = (values: ReadonlyArray<Value>, rows: ReadonlyArray<Row>) => Value | undefined
type Rules<Row> = { readonly [K in keyof Row]-?: Rule<Exclude<Row[K], undefined>, Row> }

/** Строки частей в одну по таблице правил. Поле без значения не пишется: схема сводки `undefined` не принимает. */
function mergeRows<Row extends object>(rules: Rules<Row>, rows: ReadonlyArray<Row>): Row {
  const out: Partial<Row> = {}
  for (const key of Object.keys(rules) as Array<keyof Row>) {
    const values = rows.map((row) => row[key]).filter(Predicate.isNotUndefined)
    const value = rules[key](values as Array<Exclude<Row[typeof key], undefined>>, rows)
    if (value !== undefined) out[key] = value
  }
  return out as Row
}

const total = (values: ReadonlyArray<number>): number => values.reduce((a, b) => a + b, 0)
const filled =
  <Value, Out>(merge: (values: ReadonlyArray<Value>) => Out) =>
  (values: ReadonlyArray<Value>): Out | undefined =>
    values.length === 0 ? undefined : merge(values)

const first = <Value>(values: ReadonlyArray<Value>): Value | undefined => values[0]
const last = <Value>(values: ReadonlyArray<Value>): Value | undefined => values.at(-1)
const sum = filled(total)
const max = filled((values: ReadonlyArray<number>) => Math.max(...values))
const min = filled((values: ReadonlyArray<number>) => Math.min(...values))
/** Сумма, если счётчик прислали все части: неполный занизил бы итог. */
const sumOfAll = (values: ReadonlyArray<number>, rows: ReadonlyArray<unknown>): number | undefined =>
  values.length === rows.length ? sum(values) : undefined
/** Значение, если у всех частей оно одно. */
const uniform = <Value>(values: ReadonlyArray<Value>): Value | undefined =>
  values.every((value) => value === values[0]) ? values[0] : undefined
/** Поле ставит Worker после сведения, в сводках частей его нет. */
const setByWorker = (): undefined => undefined

/** Среднее по частям с весом `weight`; без веса — 0. */
const mean = <Row>(pick: (row: Row) => number | undefined, weight: (row: Row) => number) =>
  filled((rows: ReadonlyArray<Row>) => {
    const known = rows.filter((row) => pick(row) !== undefined)
    if (known.length === 0) return undefined
    const all = total(known.map(weight))
    return all === 0 ? 0 : total(known.map((row) => pick(row)! * weight(row))) / all
  })
const weighted =
  <Row>(pick: (row: Row) => number | undefined, weight: (row: Row) => number): Rule<number, Row> =>
  (_, rows) =>
    mean(pick, weight)(rows)
const byRequests = (row: { readonly requests: number }) => row.requests
const failedRate = weighted<{ readonly failed_rate: number; readonly requests: number }>(
  (r) => r.failed_rate,
  byRequests,
)

/** Счётчики по имени складываются; ключей больше `limit` — редкие уходят в `other`, как у движка (`capCounts`). */
const counts =
  (limit = Infinity) =>
  <Counts extends Readonly<Record<string, number | undefined>>>(values: ReadonlyArray<Counts>): Counts | undefined => {
    if (values.length === 0) return undefined
    const out: Record<string, number> = {}
    for (const value of values) for (const [key, n] of Object.entries(value)) out[key] = (out[key] ?? 0) + (n ?? 0)
    const { other = 0, ...named } = out
    const rows = Object.entries(named).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    if (Object.keys(out).length <= limit) return out as unknown as Counts
    const rest = other + total(rows.slice(limit - 1).map(([, n]) => n))
    return { ...Object.fromEntries(rows.slice(0, limit - 1)), other: rest } as unknown as Counts
  }

const nested = <Row extends object>(rules: Rules<Row>) => filled((rows: ReadonlyArray<Row>) => mergeRows(rules, rows))

/** Строки с одним именем (шаг, ступень, workflow) сводятся вместе, в порядке первого появления. */
const grouped =
  <Row extends object>(name: keyof Row | ((row: Row) => string), rules: Rules<Row>) =>
  (lists: ReadonlyArray<ReadonlyArray<Row>>): ReadonlyArray<Row> | undefined => {
    const groups = Map.groupBy(lists.flat(), (row) => (typeof name === "function" ? name(row) : row[name]))
    return groups.size === 0 ? undefined : [...groups.values()].map((group) => mergeRows(rules, group))
  }

const named =
  <Row extends object>(rules: Rules<Row>) =>
  (values: ReadonlyArray<Readonly<Record<string, Row>>>): Readonly<Record<string, Row>> | undefined => {
    const groups = Map.groupBy(values.flatMap(Object.entries<Row>), ([name]) => name)
    if (groups.size === 0) return undefined
    return Object.fromEntries(
      [...groups].map(([name, rows]) => [
        name,
        mergeRows(
          rules,
          rows.map(([, row]) => row),
        ),
      ]),
    )
  }

/** Имена из списков частей: порядок первой, затем новые; не больше `limit`. */
const union = (limit: number) =>
  filled((lists: ReadonlyArray<ReadonlyArray<string>>) => [...new Set(lists.flat())].slice(0, limit))

// Гистограммы и перцентили. Движок опускает гистограмму, если у части нет ни одного замера или сводка не поместилась в
// предел (`Scales.ladder`). Во втором случае сложить честно нельзя: гистограммы у суммы нет, а перцентиль берётся у
// худшей машины, чтобы не показать лучше, чем было.
const QUANTILES = { p10: 0.1, med: 0.5, p90: 0.9, p95: 0.95, p99: 0.99 }
type Quantiles = { readonly [Q in keyof typeof QUANTILES]?: number }

/** Сумма гистограмм; undefined — замеров нет или их гистограмму прислали не все части с замерами. */
function sumHistograms<Row>(
  rows: ReadonlyArray<Row>,
  hist: (row: Row) => Histogram | undefined,
  measured: (row: Row) => boolean,
): Histogram | undefined {
  if (rows.some((row) => hist(row) === undefined && measured(row))) return undefined
  return addHistograms(rows.map(hist).filter(Predicate.isNotUndefined))
}

function quantiles<Triple extends Quantiles>(triples: ReadonlyArray<Triple>, hist: Histogram | undefined): Triple {
  const names = Object.keys(triples[0]!) as Array<keyof Quantiles>
  const worst = (name: keyof Quantiles) => Math.max(...triples.map((triple) => triple[name] ?? 0))
  return Object.fromEntries(
    names.map((name) => [name, (hist && histogramQuantile(hist, QUANTILES[name])) ?? worst(name)]),
  ) as Triple
}
/** Перцентили без гистограммы: худшая машина. */
const worst = filled(<Triple extends Quantiles>(triples: ReadonlyArray<Triple>) => quantiles(triples, undefined))

const measuredTriple = (triple: Quantiles | undefined): boolean =>
  triple !== undefined && Object.values(triple).some((value) => value > 0)

/** Пара полей `<name>_ms` и `<name>_hist`: гистограммы складываются, перцентили читаются из суммы. */
function timed<Name extends string>(name: Name) {
  type Row = { readonly [K in `${Name}_ms`]?: Quantiles } & { readonly [K in `${Name}_hist`]?: Histogram }
  const ms = `${name}_ms` as const
  const hist = `${name}_hist` as const
  const merged = (rows: ReadonlyArray<Row>) =>
    sumHistograms<Row>(
      rows,
      (row) => row[hist] as Histogram | undefined,
      (row) => measuredTriple(row[ms] as Quantiles | undefined),
    )
  return {
    [ms]: <Triple extends Quantiles>(triples: ReadonlyArray<Triple>, rows: ReadonlyArray<Row>) =>
      triples.length === 0 ? undefined : quantiles(triples, merged(rows)),
    [hist]: (_: ReadonlyArray<Histogram>, rows: ReadonlyArray<Row>) => merged(rows),
  } as {
    readonly [K in `${Name}_ms`]: <Triple extends Quantiles>(
      triples: ReadonlyArray<Triple>,
      rows: ReadonlyArray<Row>,
    ) => Triple | undefined
  } & { readonly [K in `${Name}_hist`]: Rule<Histogram, Row> }
}
/** Время от запланированного момента: гистограмма без своих перцентилей. */
const intended: Rule<Histogram, { readonly requests: number; readonly intended_hist?: Histogram }> = (_, rows) =>
  sumHistograms(
    rows,
    (row) => row.intended_hist,
    (row) => row.requests > 0,
  )

type TimingRow = { readonly timing_ms?: TimingMs; readonly timing_hist?: TimingHist }
const timingPart = (rows: ReadonlyArray<TimingRow>, key: keyof TimingHist) =>
  sumHistograms(
    rows,
    (row) => row.timing_hist?.[key],
    (row) => measuredTriple(row.timing_ms?.[key]),
  )
/** Фазы запроса: перцентили — из гистограмм; dns, connect и tls движок шлёт без них. */
const timing = {
  timing_ms: (values: ReadonlyArray<TimingMs>, rows: ReadonlyArray<TimingRow>) => {
    const from = (key: keyof TimingHist) =>
      filled((triples: ReadonlyArray<TimingMs["wait"]>) => quantiles(triples, timingPart(rows, key)))
    return nested<TimingMs>({
      blocked: from("blocked"),
      dns: worst,
      connect: worst,
      tls: worst,
      dial: from("dial"),
      send: from("send"),
      wait: from("wait"),
      receive: from("receive"),
    })(values)
  },
  timing_hist: (_: ReadonlyArray<TimingHist>, rows: ReadonlyArray<TimingRow>) => {
    const merged = mergeRows<TimingHist>(
      {
        blocked: () => timingPart(rows, "blocked"),
        dial: () => timingPart(rows, "dial"),
        send: () => timingPart(rows, "send"),
        wait: () => timingPart(rows, "wait"),
        receive: () => timingPart(rows, "receive"),
      },
      [],
    )
    return Object.keys(merged).length === 0 ? undefined : merged
  },
}

const traffic = nested<Traffic>({
  body_in: sum,
  body_out: sum,
  wire_in: sum,
  wire_out: sum,
  overhead_in: sum,
  overhead_out: sum,
  media_in: sum,
  media_out: sum,
})

const byAddress = grouped<ConnectionAddress>((row) => (row.address === "_other" ? "" : `${row.host} ${row.address}`), {
  address: first,
  host: first,
  opened: sum,
  refused: sum,
  reset: sum,
  requests: sum,
  p95_ms: max,
})
/** Строки одного адреса складываются; сверх предела остаются те же адреса, что у каждой машины: по устойчивому хешу. */
const connectionAddresses = (
  lists: ReadonlyArray<ReadonlyArray<ConnectionAddress>>,
): ReadonlyArray<ConnectionAddress> | undefined => {
  const all = byAddress(lists)
  if (all === undefined) return undefined
  const rest = all.filter((row) => row.address === "_other")
  const rows = all
    .filter((row) => row.address !== "_other")
    .map((row) => ({ row, place: hashPlace(["host", "address"], [row.host, row.address]) }))
    .sort((a, b) => (a.place < b.place ? -1 : a.place > b.place ? 1 : 0))
    .map(({ row }) => row)
  const room = rows.length + rest.length > MAX_CONNECTION_ROWS ? MAX_CONNECTION_ROWS - 1 : rows.length
  const folded = [...rest, ...rows.slice(room)].map((row) => ({ ...row, address: "_other", host: "" }))
  const name = (row: ConnectionAddress) => `${row.host} ${row.address}`
  return [
    ...rows.slice(0, room).sort((a, b) => b.requests - a.requests || (name(a) < name(b) ? -1 : 1)),
    ...(folded.length === 0 ? [] : byAddress([folded])!),
  ]
}
const operationAddress = grouped<OperationAddress>("address", {
  address: first,
  requests: sum,
  failed: sum,
  p95_ms: max,
})
/** Адреса шага: самые нагруженные, остальные — в `other`. */
const operationAddresses = filled((lists: ReadonlyArray<ReadonlyArray<OperationAddress>>): OperationAddress[] => {
  const all = operationAddress(lists) ?? []
  const other = all.filter((row) => row.address === "other")
  const rows = all
    .filter((row) => row.address !== "other")
    .sort((a, b) => b.requests - a.requests || (a.address < b.address ? -1 : 1))
  const room = rows.length + other.length > MAX_CONNECTION_ROWS ? MAX_CONNECTION_ROWS - 1 : rows.length
  const folded = [...other, ...rows.slice(room).map((row) => ({ ...row, address: "other" }))]
  return [...rows.slice(0, room), ...(folded.length === 0 ? [] : operationAddress([folded])!)]
})
const connections = nested<Connections>({
  open_max: sum,
  opened: sum,
  closed_local: sum,
  closed_idle: sum,
  closed_age: sum,
  stream_waited: sum,
  goaway: sum,
  closed_remote: sum,
  reset: sum,
  refused: sum,
  timeout: sum,
  reused_requests: sum,
  tls_full: sum,
  tls_resumed: sum,
  tls_ms: worst,
  dns: sum,
  dns_failed: sum,
  dns_ms: worst,
  by_address: connectionAddresses,
})

const MOVE: Rules<MoveSummary> = { step: first, sent: sum, replies: sum, unanswered: sum, ...timed("reply") }

const NAMED_SESSIONS: Rules<NonNullable<WebsocketSummary["named"]>> = {
  opened: sum,
  dropped_idle: sum,
  forgotten: sum,
  lookback_hits: sum,
  lookback_evicted: sum,
}
/** Длина в токенах из своей гистограммы: в ней токены лежат тысячами, как миллисекунды. */
const tokenLength =
  (hist: "input_len_hist" | "output_len_hist"): Rule<Quantiles, TokenUsage> =>
  (values, rows) =>
    values.length === 0 ? undefined : quantiles(values, addHistograms(rows.flatMap((row) => row[hist] ?? [])))
const TOKEN_USAGE: Rules<TokenUsage> = {
  cache_read: sum,
  cache_write: sum,
  cache_input: sum,
  cache_known: sum,
  cache_hits: sum,
  reasoning: sum,
  reasoning_output: sum,
  reasoning_known: sum,
  input_len: tokenLength("input_len_hist") as never,
  input_len_hist: addHistograms,
  output_len: tokenLength("output_len_hist") as never,
  output_len_hist: addHistograms,
  ...timed("first_event_hit"),
  ...timed("first_event_miss"),
}
const STREAM: Rules<StreamSummary> = {
  requests: sum,
  events: sum,
  output_tokens: sum,
  input_tokens: sum,
  tool_calls: sum,
  ...timed("first_event"),
  no_first_event: sum,
  ...timed("first_text"),
  no_first_text: sum,
  ...timed("first_tool"),
  no_first_tool: sum,
  itl_ms: worst,
  itl_gaps: sum,
  ...timed("tpot"),
  no_tpot: sum,
  finish: counts(16),
  cost_micros: sum,
  priced_streams: sum,
  no_cost: sum,
  usage: nested(TOKEN_USAGE),
  duration_ms: (values, rows) =>
    values.length === 0
      ? undefined
      : { ...worst(values)!, avg: mean<StreamSummary>((row) => row.duration_ms?.avg, byRequests)(rows)! },
  endings: counts(),
  tally: counts(),
  reconnects: sum,
  reconnect_failed: sum,
  http1_streams: sum,
  http2_streams: sum,
  buffered_streams: sum,
  requested_transport: uniform,
  hold_ms: uniform,
  // Меньше пяти обрывов — не показатель: части шлют гистограмму, а перцентили появляются, когда обрывов хватает вместе.
  broken_duration_ms: (_, rows) => {
    const hist = addHistograms(rows.flatMap((row) => row.broken_duration_hist ?? []))
    if (hist === undefined || total(rows.map((row) => row.endings?.broken ?? 0)) < 5) return undefined
    return quantiles([{ p10: 0, med: 0, p90: 0 }], hist)
  },
  broken_duration_hist: addHistograms,
  ...timed("reply"),
  named: nested(NAMED_SESSIONS),
  reply_unanswered: sum,
  moves: named(MOVE),
}

type SendQueue = NonNullable<WebsocketSummary["send_queue"]>
/** Очередь отправки: средняя взвешена по `weight` строк, где она есть. */
const sendQueue =
  <Row extends { readonly send_queue?: SendQueue }>(weight: (row: Row) => number): Rule<SendQueue, Row> =>
  (values, rows) =>
    values.length === 0
      ? undefined
      : {
          max_bytes: Math.max(...values.map((queue) => queue.max_bytes)),
          avg_bytes: Math.round(
            mean<Row>(
              (row) => row.send_queue?.avg_bytes ?? 0,
              (row) => (row.send_queue === undefined ? 0 : weight(row)),
            )(rows) ?? 0,
          ),
          delayed: values.reduce((total, queue) => total + queue.delayed, 0),
        }

const COMPRESSION = {
  negotiated: sum,
  refused: sum,
  sent_raw: sum,
  sent_wire: sum,
  received_wire: sum,
  received_raw: sum,
} as const
const RECONNECT: Rules<NonNullable<WebsocketSummary["reconnect"]>> = {
  drops: sum,
  attempts: sum,
  restored: sum,
  gave_up: sum,
  connect_ms: worst,
  ...timed("downtime"),
}
const REPEATS = { rounds: sum, late: sum, unmet: sum } as const
const WEBSOCKET: Rules<WebsocketSummary> = {
  named: nested(NAMED_SESSIONS),
  sessions: sum,
  dropped: sum,
  messages: sum,
  connect_ms: worst,
  ...timed("reply"),
  session_ms: (values, rows) =>
    values.length === 0
      ? undefined
      : {
          ...worst(values)!,
          avg: mean<WebsocketSummary>(
            (r) => r.session_ms.avg,
            (r) => r.sessions,
          )(rows)!,
        },
  endings: counts(),
  binary: sum,
  undecoded: sum,
  repeats: nested(REPEATS),
  compression: nested(COMPRESSION),
  socketio: nested({ emitted: sum, events: sum, acks: sum, ack_missing: sum }),
  reconnect: nested(RECONNECT),
  send_queue: sendQueue((row) => row.sessions),
  answer_skipped: sum,
  answer_unanswered: sum,
  tally: counts(),
  moves: named(MOVE),
  ...timed("ping"),
  ping_lost: sum,
  closed: counts(16),
}

/** `loss` — доля потерянных среди ожидавшихся пакетов (пришедшие + потерянные). */
const expectedPackets = (row: { readonly packets: number; readonly loss: number }) => row.packets / (1 - row.loss || 1)
const loss = weighted<{ readonly packets: number; readonly loss: number }>((row) => row.loss, expectedPackets)
const byParticipants = (row: MediaSummary) => row.participants

const MEDIA: Rules<MediaSummary> = {
  step: first,
  participants: sum,
  cancelled: sum,
  connect_ms: worst,
  first_ms: worst,
  packets: sum,
  loss,
  jitter_ms: max,
  rtt_ms: max,
  in_kbps: weighted((row) => row.in_kbps, byParticipants),
  out_kbps: weighted((row) => row.out_kbps, byParticipants),
  tracks: nested({ expected: sum, received: sum }),
  // Битрейт видео — средний по всем участникам: у части без видео он нулевой.
  video: (values, rows) =>
    nested<NonNullable<MediaSummary["video"]>>({
      packets: sum,
      loss,
      in_kbps: () => mean<MediaSummary>((row) => row.video?.in_kbps ?? 0, byParticipants)(rows),
    })(values),
  failed: counts(),
}

const VOICE: Rules<VoiceSummary> = {
  clip_set: first,
  turns: sum,
  completed: sum,
  no_audio: sum,
  timeout: sum,
  ...timed("turn"),
  agent_speech_ms: worst,
  failed: counts(),
}

const OUTCOMES: Rules<Outcomes> = {
  completed: sum,
  failed: sum,
  refused: sum,
  interrupted: sum,
  skipped: sum,
  helper_failed: sum,
}
const CLIENT_RETRY: Rules<ClientRetry> = { attempts: sum, retried: sum, recovered: sum, exhausted: sum }

type Element<List extends ReadonlyArray<object> | undefined> = NonNullable<List>[number]
/** Сбои сети частей складываются по коду, этапу и стороне; `sample` — той части, что названа раньше. */
const transport = <Row extends TransportFailure>(lists: ReadonlyArray<ReadonlyArray<Row>>) => {
  const groups = Map.groupBy(lists.flat(), (row) => `${row.code} ${row.phase} ${row.side}`)
  if (groups.size === 0) return undefined
  return [...groups.values()]
    .map((rows): Row => ({ ...rows[0]!, count: total(rows.map((row) => row.count)) }))
    .sort((a, b) => b.count - a.count)
    .slice(0, MAX_TRANSPORT_ROWS)
}

/** Строки одного адреса складываются; сверх предела — в строку `other`. */
/** Вопросы DNS машин складываются; одна и та же смена у соседних машин — одна. */
const nameLookups = filled((lists: ReadonlyArray<ReadonlyArray<NameLookups>>): NameLookups[] =>
  [...Map.groupBy(lists.flat(), (row) => row.host)]
    .map(([host, rows]) => ({
      host,
      lookups: total(rows.map((row) => row.lookups)),
      failures: total(rows.map((row) => row.failures)),
      changes: rows
        .flatMap((row) => row.changes)
        .toSorted((a, b) => a.at_s - b.at_s)
        .filter((change, at, all) => at === 0 || all[at - 1]!.addresses.join() !== change.addresses.join())
        .slice(0, 16),
    }))
    .toSorted((a, b) => b.lookups - a.lookups)
    .slice(0, 16),
)

const addresses = filled((lists: ReadonlyArray<ReadonlyArray<AddressLoad>>): AddressLoad[] => {
  const add = (rows: ReadonlyArray<AddressLoad>, name: Pick<AddressLoad, "host" | "address">): AddressLoad => ({
    ...name,
    connections: total(rows.map((row) => row.connections)),
    requests: total(rows.map((row) => row.requests)),
  })
  const [other = [], named = []] = [true, false].map((rest) =>
    lists.flat().filter((row) => (row.address === "other") === rest),
  )
  const rows = [...Map.groupBy(named, (row) => `${row.host} ${row.address}`).values()]
    .map((group) => add(group, { host: group[0]!.host, address: group[0]!.address }))
    .sort((a, b) => b.requests - a.requests)
  const kept = rows.length + (other.length > 0 ? 1 : 0) <= MAX_ADDRESS_ROWS ? rows.length : MAX_ADDRESS_ROWS - 1
  const rest = [...rows.slice(kept), ...other]
  return [...rows.slice(0, kept), ...(rest.length === 0 ? [] : [add(rest, { host: "", address: "other" })])]
})

/** Соединения одной версии, шифра и группы складываются; сверх предела — в строку `other`. */
const tlsRows = grouped<TlsConnections>((row) => `${row.version} ${row.cipher} ${row.group}`, {
  version: first,
  cipher: first,
  group: first,
  connections: sum,
})
const tlsConnections = (lists: ReadonlyArray<ReadonlyArray<TlsConnections>>) => {
  const rows = tlsRows(lists)?.toSorted((a, b) => b.connections - a.connections)
  if (rows === undefined || rows.length <= MAX_TLS_ROWS) return rows
  const other = { version: "", cipher: "other", group: "" }
  return tlsRows([rows.map((row, index) => (index < MAX_TLS_ROWS - 1 ? row : { ...row, ...other }))])
}
/** Сертификат у машин один; дней — по самой поздней. */
const allCertificates = grouped<Certificate>("host", {
  host: first,
  subject: first,
  names: first,
  names_more: first,
  issuer: first,
  not_after: first,
  days_left: min,
  chain_len: first,
  unverified: first,
})
const certificates = (lists: ReadonlyArray<ReadonlyArray<Certificate>>) =>
  allCertificates(lists)?.slice(0, MAX_CERTIFICATES)

type Auxiliary = Element<Summary["auxiliary"]>
/** Строки одного назначения и шага складываются; квантили — худшей машины: гистограмм у строк нет. */
const auxiliaryRows = grouped<Auxiliary>((row) => `${row.purpose} ${row.operation}`, {
  purpose: first,
  operation: first,
  requests: sum,
  failed: sum,
  bytes_in: sum,
  duration: nested<Auxiliary["duration"]>({ p50: max, p95: max, p99: max }),
  reasons: counts(32),
})
/** Сверх предела — в `other` своего назначения; назначений мало, место под них оставлено, как у движка. */
const auxiliary = (lists: ReadonlyArray<ReadonlyArray<Auxiliary>>): ReadonlyArray<Auxiliary> | undefined => {
  const rows = auxiliaryRows(lists)?.toSorted((a, b) => b.requests - a.requests)
  if (rows === undefined || rows.length <= MAX_AUXILIARY_ROWS) return rows
  const kept = MAX_AUXILIARY_ROWS - 8
  return auxiliaryRows([rows.map((row, index) => (index < kept ? row : { ...row, operation: "other" }))])
}

/** Причина — первой остановившейся части; срабатывания того же действия складываются. */
const scenarioStop = (stops: ReadonlyArray<NonNullable<Summary["scenario_stop"]>>): Summary["scenario_stop"] => {
  const chosen = stops.find(({ mode }) => mode !== "mark") ?? stops[0]
  return chosen === undefined
    ? undefined
    : {
        ...chosen,
        verdict: stops.some(({ verdict }) => verdict === "fail") ? "fail" : "inconclusive",
        count: total(
          stops.flatMap((stop) =>
            stop.workflow === chosen.workflow && stop.action === chosen.action ? [stop.count] : [],
          ),
        ),
      }
}

const resent = nested<Resent>({ stale: sum, refused: sum, expect: sum })

type StageStep = Element<StageSummary["steps"]>

type GrpcStream = NonNullable<NonNullable<StageStep["grpc"]>["stream"]>
const GRPC_STREAM: Rules<GrpcStream> = {
  sent: sum,
  received: sum,
  undecoded: sum,
  repeats: nested(REPEATS),
  answer_skipped: sum,
  answer_unanswered: sum,
  ...timed("first_message"),
  ...timed("message"),
  ...timed("gap"),
  ...timed("stream"),
  ...timed("reply"),
  endings: counts(),
  tally: counts(),
  moves: named(MOVE),
  send_queue: sendQueue((row) => row.sent),
}

const GRPC: Rules<NonNullable<StageStep["grpc"]>> = {
  codes: counts(17),
  bytes: nested<NonNullable<StageStep["grpc"]>["bytes"]>({ sent: sum, received: sum, received_unpacked: sum }),
  deadline_client: sum,
  deadline_server: sum,
  reasons: counts(16),
  stream: nested(GRPC_STREAM),
}

const STAGE_STEP: Rules<StageStep> = {
  grpc: nested(GRPC),
  operation: first,
  requests: sum,
  failed: sum,
  transport,
  ...timed("latency"),
  intended_hist: intended,
  bytes_in: sum,
  traffic,
  stream: nested(STREAM),
  // Часть с нагрузкой без ответов (ни одного или сводка ужата по размеру) делает шаг неизмеренным: по остальным
  // регионам его не судят.
  websocket: (values, rows) =>
    rows.some((row) => row.requests > 0 && row.websocket === undefined)
      ? undefined
      : nested<NonNullable<StageStep["websocket"]>>({ reply_hist: addHistograms, answer_unanswered: sum })(values),
  voice: nested(VOICE),
}

/** Проверка: у каждой части свои ответы, поэтому все счёты складываются. Пара «операция, имя» — ключ строки. */
const CHECK: Rules<CheckRow> = {
  name: first,
  severity: first,
  passed: sum,
  failed: sum,
  skipped: sum,
  not_run: sum,
  blamed: sum,
}
const STAGE_CHECK: Rules<StageCheckRow> = { operation: first, ...CHECK }
const stageChecks: Rule<ReadonlyArray<StageCheckRow>, StageSummary> = (lists) => {
  const groups = Map.groupBy(lists.flat(), ({ operation, name }) => JSON.stringify([operation, name]))
  if (groups.size === 0) return undefined
  const rows = [...groups.values()].map((group) => mergeRows(STAGE_CHECK, group))
  return rows.length <= CHECK_STAGE_ROWS_MAX
    ? rows
    : rows.toSorted((a, b) => b.failed - a.failed).slice(0, CHECK_STAGE_ROWS_MAX)
}

const judgedChecks = grouped<JudgedChecks>((row) => JSON.stringify([row.operation, row.name]), {
  operation: first,
  name: first,
  passed: sum,
  failed: sum,
})

/** Ступень: части шли по одному расписанию одновременно, и каждая шлёт частоту всего плана. */
const groups = grouped<Element<Summary["groups"]>>((row) => JSON.stringify([row.workflow, row.path]), {
  workflow: first,
  path: first,
  runs: sum,
  failed: sum,
  refused: sum,
  cut: sum,
  ...timed("duration"),
  ...timed("response"),
  failed_duration_ms: worst,
})

const LIMIT: Rules<LimitRow> = {
  metric: first,
  stat: first,
  n: sum,
  sum,
  min,
  max,
  last: (_, rows) =>
    rows
      .filter((row) => row.last !== undefined)
      .reduce<LimitRow | undefined>(
        (best, row) => (best === undefined || (row.last_at_s ?? 0) > (best.last_at_s ?? 0) ? row : best),
        undefined,
      )?.last,
  last_at_s: max,
  so_far: sum,
  missed: sum,
  left_out: sum,
  value_hist: (_, rows) =>
    sumHistograms(
      rows,
      (row) => row.value_hist,
      (row) => row.n > (row.missed ?? 0),
    ),
}
/** Пределы условия — по месту: один и тот же может быть назван дважды, снизу и сверху. */
const limits = filled((lists: ReadonlyArray<ReadonlyArray<LimitRow>>) =>
  lists[0]!.map((_, index) =>
    mergeRows(
      LIMIT,
      lists.flatMap((list) => list[index] ?? []),
    ),
  ),
)
const scopes = grouped<ScopeRow>((row) => JSON.stringify([row.condition, row.workflow, row.operation]), {
  condition: first,
  workflow: first,
  operation: first,
  group: first,
  labels: first,
  requests: sum,
  failed: sum,
  unsent_slot: sum,
  limits,
})

const timeShare = (lists: ReadonlyArray<ReadonlyArray<TimeShareRow>>): ReadonlyArray<TimeShareRow> | undefined => {
  const groups = Map.groupBy(lists.flat(), (row) => row.condition)
  return groups.size === 0 ? undefined : [...groups.values()].map(mergeTimeShare)
}

const STAGE: Rules<StageSummary> = {
  id: first,
  duration_s: first,
  start_rps: first,
  target_rps: first,
  requests: sum,
  business_operations: sum,
  failed_rate: failedRate,
  ...timed("latency"),
  err_latency_hist: addHistograms,
  ...timing,
  new_conns: sum,
  bytes_in: sum,
  traffic,
  connections,
  share: setByWorker,
  unsent_part_lost: setByWorker,
  planned: sumOfAll,
  unsent_dispatch: sumOfAll,
  unsent_slot: sumOfAll,
  iterations_cut: sum,
  rate_capped: sumOfAll,
  outcomes: nested(OUTCOMES),
  measure: first,
  shape: first,
  peak_rps: first,
  users_start: first,
  users_end: first,
  users_avg: sum,
  workflow: first,
  start_s: first,
  manual: first,
  burst: nested<NonNullable<StageSummary["burst"]>>({ size: first, count: max, spread_ms: max, unsent_slot: sum }),
  dispatch_delay_p99_ms: max,
  slot_wait_p99_ms: max,
  lateness_ms: max,
  seconds: max,
  invalid_seconds: max,
  unreliable: (values) => (values.length === 0 ? undefined : values.includes(true)),
  causes: grouped<StageCause>("code", { code: first, seconds: max, worst: max }),
  adaptive_hold: first,
  steps: grouped("operation", STAGE_STEP),
  groups,
  scopes,
  time_share: timeShare,
  checks: stageChecks,
  judged_checks: judgedChecks,
  stream: nested(STREAM),
  websocket: nested(WEBSOCKET),
  media: nested(MEDIA),
  voice: nested(VOICE),
}

const sumArrays = filled((rows: ReadonlyArray<ReadonlyArray<number>>) =>
  rows[0]!.map((_, i) => total(rows.map((row) => row[i] ?? 0))),
)
const maxArrays = filled((rows: ReadonlyArray<ReadonlyArray<number>>) =>
  rows[0]!.map((_, i) => Math.max(...rows.map((row) => row[i] ?? 0))),
)
const pointHistogram = (rows: ReadonlyArray<TimelinePoint>) =>
  sumHistograms(
    rows,
    (row) => row.latency_hist,
    (row) => row.sent > 0,
  )
const pointQuantile =
  (q: number): Rule<number, TimelinePoint> =>
  (values, rows) => {
    const hist = pointHistogram(rows)
    return (hist && histogramQuantile(hist, q)) ?? max(values)
  }
const perSecond = (sent: number, seconds: number) => (seconds > 0 ? sent / seconds : 0)

const more = (limit: number) =>
  nested<TimelineMore>({
    status: sumArrays,
    reasons: counts(limit),
    phases: nested<NonNullable<TimelineMore["phases"]>>({ connect: maxArrays, wait: maxArrays, receive: maxArrays }),
    bytes_in: sum,
    bytes_out: sum,
  })

/** Соседние по времени точки одной машины в одну: счёты и секунды складываются, остальное — наибольшее. */
const ADJACENT: Rules<TimelinePoint> = {
  t_s: first,
  seconds: sum,
  sent: sum,
  failed: sum,
  rps: (_, rows) => perSecond(total(rows.map((row) => row.sent)), total(rows.map((row) => row.seconds))),
  med_ms: pointQuantile(0.5),
  p99_ms: pointQuantile(0.99),
  in_flight: max,
  open_conns: max,
  more: more(PART_POINT_REASONS_MAX),
  in_flight_avg: weighted(
    (row) => row.in_flight_avg,
    (row) => row.seconds,
  ),
  dispatch_delay_p99_ms: max,
  slot_wait_p99_ms: max,
  mqtt_open: max,
  invalid_seconds: sum,
  latency_hist: (_, rows) => pointHistogram(rows),
  tx_total: sum,
  tx: sumArrays,
  op_sent: sumArrays,
  op_failed: sumArrays,
  op_p95_ms: maxArrays,
  rooms: max,
  players: max,
  moves_sent: sum,
  messages: sum,
  reply_p95_ms: max,
  move_p95_ms: maxArrays,
  check_failed: sumArrays,
  metric_n: sumArrays,
  metric_sum: sumArrays,
}
/** Одна и та же секунда разных машин: они идут одновременно, поэтому время — наибольшее, а занятость складывается. */
const PARALLEL: Rules<TimelinePoint> = {
  ...ADJACENT,
  seconds: max,
  rps: (_, rows) => perSecond(total(rows.map((row) => row.sent)), Math.max(...rows.map((row) => row.seconds))),
  in_flight: sum,
  open_conns: sum,
  in_flight_avg: sum,
  mqtt_open: sum,
  invalid_seconds: max,
  rooms: sum,
  players: sum,
}

type Series = NonNullable<Summary["timeline_series"]>
const SERIES: Rules<Series> = {
  workflows: union(SERIES_WORKFLOWS_MAX),
  operations: union(SERIES_OPERATIONS_MAX),
  moves: union(SERIES_MOVES_MAX),
  metrics: union(SERIES_METRICS_MAX),
  checks: filled((lists: ReadonlyArray<NonNullable<Series["checks"]>>) =>
    [...Map.groupBy(lists.flat(), checkKey).values()].map(([row]) => row!).slice(0, SERIES_CHECKS_MAX),
  ),
}
const checkKey = ({ operation, name }: Readonly<{ operation: string; name: string }>) =>
  JSON.stringify([operation, name])

/**
 * Заголовок рядов: объединение имён частей с непустым `timeline`. Хоть у одной такой части рядов нет — их нет и у
 * склейки: ряд по части нагрузки рисовал бы на графике неправду.
 */
function mergeTimelineSeries(summaries: ReadonlyArray<Summary>): Series | undefined {
  const headers = summaries.filter((summary) => (summary.timeline ?? []).length > 0).map((s) => s.timeline_series)
  const present = headers.filter(Predicate.isNotUndefined)
  return present.length === 0 || present.length < headers.length ? undefined : mergeRows(SERIES, present)
}

/** Ряды точки с заголовка части `from` на заголовок склейки `to` по имени (нет имени у части — 0); без `to` — без рядов. */
function alignSeries(point: TimelinePoint, from: Series | undefined, to: Series | undefined): TimelinePoint {
  const { tx_total, tx, op_sent, op_failed, op_p95_ms, move_p95_ms, check_failed, metric_n, metric_sum, ...rest } =
    point
  if (from === undefined || to === undefined) return rest
  const remap = (values: ReadonlyArray<number> | undefined, names: "workflows" | "operations" | "moves" | "metrics") =>
    values && (to[names] ?? []).map((name) => values[(from[names] ?? []).indexOf(name)] ?? 0)
  const checks = from.checks?.map(checkKey) ?? []
  return mergeRows(ADJACENT, [
    {
      ...point,
      tx: remap(tx, "workflows"),
      op_sent: remap(op_sent, "operations"),
      op_failed: remap(op_failed, "operations"),
      op_p95_ms: remap(op_p95_ms, "operations"),
      move_p95_ms: remap(move_p95_ms, "moves"),
      metric_n: remap(metric_n, "metrics"),
      metric_sum: remap(metric_sum, "metrics"),
      check_failed: check_failed && to.checks?.map((row) => check_failed[checks.indexOf(checkKey(row))] ?? 0),
    } as TimelinePoint,
  ])
}

/**
 * Точки части с явным `invalid_seconds`: точку без него судим, как `invalidSecondsIn` (секунда с задержкой отправки выше
 * порога), иначе при сжатии она бы потерялась. Без самоконтроля (`hasSelfCheck`) таймлайн остаётся как есть.
 */
function partTimeline(summary: Summary, series: Series | undefined): TimelinePoint[] {
  const points = (summary.timeline ?? []).map((point) => alignSeries(point, summary.timeline_series, series))
  if (!hasSelfCheck(summary)) return points
  return points.map((point) => ({
    ...point,
    invalid_seconds:
      point.invalid_seconds ??
      (point.seconds <= 1 && (point.dispatch_delay_p99_ms ?? 0) > INVALID_SECOND_MS ? point.seconds : 0),
  }))
}

const MAX_TIMELINE_POINTS = 300

/** Каждая машина раскладывается на общую сетку (шаг — самая грубая точка), затем ячейки складываются и сжимаются. */
function mergeTimeline(summaries: ReadonlyArray<Summary>, series: Series | undefined): TimelinePoint[] | undefined {
  const parts = summaries.map((summary) => partTimeline(summary, series))
  if (parts.every((points) => points.length === 0)) return undefined
  const grid = Math.max(1, ...parts.flat().map((point) => point.seconds))
  const cell = (point: TimelinePoint) => Math.floor(point.t_s / grid) * grid
  const cells = parts.flatMap((points) =>
    [...Map.groupBy(points, cell)].map(([t_s, group]) => ({ ...mergeRows(ADJACENT, group), t_s })),
  )
  let points = [...Map.groupBy(cells, (point) => point.t_s).values()]
    .map((group) => mergeRows(PARALLEL, group))
    .sort((a, b) => a.t_s - b.t_s)
  while (points.length > MAX_TIMELINE_POINTS)
    points = points.flatMap((_, i) => (i % 2 === 0 ? [mergeRows(ADJACENT, points.slice(i, i + 2))] : []))
  return points.map((point) =>
    point.more === undefined ? point : { ...point, more: more(POINT_REASONS_MAX)([point.more])! },
  )
}

const MAX_EXEMPLARS = 600

/** Примеры запросов без дублей по `trace_id`: больше предела — сначала ранние ошибки, затем самые медленные. */
const exemplars: Rule<NonNullable<Summary["exemplars"]>, Summary> = (lists) => {
  const seen = new Set<string>()
  const all = lists.flat().filter((item) => !seen.has(item.trace_id) && seen.add(item.trace_id))
  if (all.length === 0) return undefined
  if (all.length <= MAX_EXEMPLARS) return all
  const errors = all.filter((item) => item.kind === "error").sort((a, b) => a.at_s - b.at_s)
  const slow = all.filter((item) => item.kind === "slow").sort((a, b) => b.ms - a.ms)
  return [...errors, ...slow].slice(0, MAX_EXEMPLARS)
}

const [MAX_ITERATIONS, TOP_ITERATIONS] = [20, 3]

/** По 3 первые неудачные и 3 самые долгие из остальных на workflow; порядок — по важности, как у движка. */
const iterations: Rule<NonNullable<Summary["iterations"]>, Summary> = (lists) => {
  const groups = [...Map.groupBy(lists.flat(), (row) => row.workflow).values()].map((rows) => {
    const failed = rows.filter((row) => row.outcome !== "completed").sort((a, b) => a.at_ms - b.at_ms)
    const slow = [...rows.filter((row) => row.outcome === "completed"), ...failed.slice(TOP_ITERATIONS)].sort(
      (a, b) => b.duration_ms - a.duration_ms,
    )
    return [slow, failed.slice(0, TOP_ITERATIONS)]
  })
  const all = Array.from({ length: TOP_ITERATIONS }, (_, place) =>
    groups.flatMap((lists) => lists.flatMap((rows) => rows.slice(place, place + 1))),
  ).flat()
  return all.length === 0 ? undefined : all.slice(0, MAX_ITERATIONS)
}

/** Строки частей с одинаковым ключом складываются; порядок и предел — как у движка: сперва частые. */
const countedRows =
  <Row extends object>(key: (row: Row) => readonly string[], counts: readonly (keyof Row)[], most: number) =>
  (lists: ReadonlyArray<ReadonlyArray<Row>>): Row[] | undefined => {
    const total = (row: Row) => counts.reduce((all, name) => all + Number(row[name]), 0)
    const rows = new Map<string, Row>()
    for (const row of lists.flat()) {
      const at = JSON.stringify(key(row))
      const known = rows.get(at)
      rows.set(
        at,
        known === undefined
          ? row
          : { ...row, ...Object.fromEntries(counts.map((name) => [name, Number(row[name]) + Number(known[name])])) },
      )
    }
    if (rows.size === 0) return undefined
    return [...rows.values()].toSorted((a, b) => total(b) - total(a)).slice(0, most)
  }
/** Тексты ошибок частей, частые выше; порядок равных — как у движка. */
const errorTexts = (lists: ReadonlyArray<ReadonlyArray<FailureText>>): FailureText[] => {
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  return [...Map.groupBy(lists.flat(), (row) => JSON.stringify([row.reason, row.text])).values()]
    .map((rows) => ({ ...rows[0]!, count: total(rows.map((row) => row.count)) }))
    .sort((a, b) => b.count - a.count || order(a.reason, b.reason) || order(a.text, b.text))
}
const outputMisses: Rule<NonNullable<Summary["output_misses"]>, Summary> = countedRows(
  (row: Element<Summary["output_misses"]>) => [row.operation, row.output],
  ["defaulted", "absent"],
  100,
)
const naughty: Rule<NonNullable<Summary["naughty"]>, Summary> = countedRows(
  (row: Element<Summary["naughty"]>) => [row.step, row.input, String(row.string)],
  ["failed"],
  50,
)
const expressionFailures: Rule<NonNullable<Summary["expression_failures"]>, Summary> = countedRows(
  (row: Element<Summary["expression_failures"]>) => [row.step, row.place, row.fn, row.kind],
  ["count"],
  20,
)

const stepLogs: Rule<NonNullable<Summary["step_logs"]>, Summary> = countedRows(
  (row: Element<Summary["step_logs"]>) => [row.step],
  ["count"],
  100,
)

const MAX_CACHE_ROWS = 64
type CacheHits = Element<Summary["cache_hits"]>
const cacheHits = grouped<CacheHits>("operation", {
  operation: first,
  method: first,
  path: first,
  requests: sum,
  hits: sum,
  sources: counts(8),
})

type Otlp = NonNullable<Summary["otlp"]>
const otlpCounts = nested<Otlp["exported"]>({ points: sum, spans: sum, seconds: sum })
const OTLP: Rules<Otlp> = {
  name: first,
  exported: otlpCounts,
  dropped: otlpCounts,
  check: first,
  disabled_at_s: min,
  last_error: first,
  temporality: first,
  series_dropped: sum,
  kept_traces: sum,
  trace_buffer_dropped: sum,
}

const OPERATION: Rules<OperationLatency> = {
  operation: first,
  method: first,
  path: first,
  requests: sum,
  ...timed("latency"),
  intended_hist: intended,
  err_latency_hist: addHistograms,
  ...timing,
  resent,
  new_conns: sum,
  bytes_in: sum,
  traffic,
  stream: nested(STREAM),
  voice: nested(VOICE),
  checks: grouped("name", CHECK),
  client_retry: nested(CLIENT_RETRY),
  grpc: nested(GRPC),
  graphql: nested<NonNullable<OperationLatency["graphql"]>>({ errors: sum, partial: sum }),
  mcp: nested<NonNullable<OperationLatency["mcp"]>>({
    results: sum,
    tool_errors: sum,
    errors: counts(16),
    first_notification_ms: nested({ med: max, p95: max }),
    notifications: sum,
    json: sum,
    sse: sum,
    sessions: sum,
    sessions_lost: sum,
    resumed: sum,
  }),
  redirects: nested<NonNullable<OperationLatency["redirects"]>>({ responses: sum, hops: sum }),
  wire: nested<NonNullable<OperationLatency["wire"]>>({
    sent: sum,
    received: sum,
    bytes_out: sum,
    bytes_in: sum,
    opened: sum,
    codes: counts(16),
    counts: counts(),
    commands: named({ med: max, p95: max }),
  }),
  bytes_decoded: sum,
  encodings: counts(8),
  http_versions: counts(2),
  decode_partial: sum,
  aborted: sum,
  network: nested<NonNullable<OperationLatency["network"]>>({ delay_ms: worst, profiles: counts(16) }),
  connection: nested<NonNullable<OperationLatency["connection"]>>({
    tls: counts(MAX_CONNECTION_ROWS),
    addresses: operationAddresses,
  }),
  measure: first,
  outputs_max_bytes: max,
}

/** Провалы по шагам: частые выше, сверх предела — в `other`, она последняя. */
const failedAt = filled((lists: ReadonlyArray<NonNullable<WorkflowLatency["failed_at"]>>) => {
  // Причина — если она у всех частей одна.
  const codes = Map.groupBy(lists.flat(), (row) => row.step)
  const codeOf = (step: string) => {
    const [one, ...rest] = new Set(codes.get(step)?.map((row) => row.code))
    return one === undefined || rest.length > 0 ? {} : { code: one }
  }
  const { other = 0, ...steps } = counts(FAILED_AT_MAX + 1)(
    lists.map((rows) => Object.fromEntries(rows.map((row) => [row.step, row.count]))),
  )!
  const rows = Object.entries(steps)
    .map(([step, count]) => ({ step, count, ...codeOf(step) }))
    .sort((a, b) => b.count - a.count || (a.step < b.step ? -1 : 1))
  return other === 0 ? rows : [...rows, { step: "other", count: other }]
})

const USERS: Rules<NonNullable<WorkflowLatency["users"]>> = {
  mode: (values) => (values.includes("persistent") ? "persistent" : "new"),
  keep: first,
  started: sum,
  returned: sum,
  state_bytes_max: max,
}

const USER_SETUP: Rules<NonNullable<WorkflowLatency["user_setup"]>> = {
  runs: sum,
  failed: sum,
  users_lost: sum,
  all_lost: filled((flags: readonly boolean[]) => flags.includes(true)),
  renewed: sum,
  ...timed("duration"),
  requests: sum,
  failed_requests: sum,
  failed_at: failedAt,
}

const WORKFLOW: Rules<WorkflowLatency> = {
  workflow: first,
  iterations: sum,
  ...timed("duration"),
  outcomes: nested(OUTCOMES),
  failed_at: failedAt,
  users_lost: sum,
  pace_missed: sum,
  started_at_s: first,
  not_started: first,
  users: nested(USERS),
  user_setup: nested(USER_SETUP),
  user_teardown: nested<NonNullable<WorkflowLatency["user_teardown"]>>({ runs: sum, failed: sum, missed: sum }),
  ...timed("completed"),
}

/** Время ответа прогона: среднее — по числу запросов, крайние — среди частей, где запросы были. */
type LatencyRow = Pick<Measured, "requests" | "latency_ms" | "latency_hist">
const runLatency = (values: ReadonlyArray<Measured["latency_ms"]>, rows: ReadonlyArray<LatencyRow>) => {
  const answered = rows.filter((row) => row.requests > 0).map((row) => row.latency_ms)
  return {
    ...timed("latency").latency_ms(values, rows)!,
    avg: mean<LatencyRow>((row) => row.latency_ms.avg, byRequests)(rows)!,
    min: answered.length === 0 ? 0 : Math.min(...answered.map((row) => row.min)),
    max: Math.max(0, ...answered.map((row) => row.max)),
  }
}

/** Без исключённых ступеней: расписание у частей одно, поэтому отрезок — самый долгий, а счёт складывается. */
const MEASURED: Rules<Measured> = {
  seconds: max,
  requests: sum,
  failed_rate: failedRate,
  rps_actual: (_, rows) => perSecond(total(rows.map(byRequests)), Math.max(...rows.map((row) => row.seconds))),
  latency_ms: runLatency,
  latency_hist: timed("latency").latency_hist,
  operations: grouped("operation", OPERATION),
  workflows: grouped("workflow", WORKFLOW),
  excluded: nested<Measured["excluded"]>({ stages: union(64), seconds: max, requests: sum }),
}

/** Предупреждения о том, чего не случилось ни разу: верны для прогона, только если так у каждой части. */
const NEVER: ReadonlySet<RunWarning["code"]> = new Set([
  "no_iterations",
  "step_never_ran",
  "requests_identical",
  "check_never_passed",
])
const warnings: Rule<ReadonlyArray<RunWarning>, Summary> = (lists, parts) => {
  const same = Map.groupBy(lists.flat(), (row) => JSON.stringify([row.code, row.workflow, row.step]))
  const rows = [...same.values()]
    .filter((group) => !NEVER.has(group[0]!.code) || group.length === parts.length)
    .map((group) => {
      // Дни до конца сертификата и расхождение часов не складываются: берётся худшая часть.
      const { code } = group[0]!
      const count = code === "certificate_expires" ? min : code === "clock_skew" ? max : sum
      return mergeRows<RunWarning>({ code: first, workflow: first, step: first, count }, group)
    })
    .sort((a, b) => RUN_WARNING_CODES.indexOf(a.code) - RUN_WARNING_CODES.indexOf(b.code))
  return rows.length === 0 ? undefined : rows.slice(0, RUN_WARNINGS_MAX)
}

/** Что ужато: по каждому виду — самая ужатая часть. */
const reduced = filled((lists: ReadonlyArray<ReadonlyArray<Reduced>>) =>
  [...Map.groupBy(lists.flat(), (row) => row.what).values()].map((rows) =>
    rows.reduce((least, row) => (row.level < least.level ? row : least)),
  ),
)

/** Сборка движка у всех частей одна; разные — ошибка сервиса (`engineVersionsOf`), и общей у прогона нет. */
const engine = (values: ReadonlyArray<NonNullable<Summary["engine"]>>) =>
  new Set(values.map(({ name, version, commit }) => `${name} ${version} ${commit}`)).size === 1 ? values[0] : undefined

const byTime = (a: string, b: string) => Date.parse(a) - Date.parse(b)

const SUMMARY: Rules<Summary> = {
  schema: () => SUMMARY_SCHEMA,
  // Сумма точной и переведённой гистограмм — при масштабе переведённой: грубая.
  precision: (values) => (values.every((value) => value === "exact") ? "exact" : "coarse"),
  pause_factor: first,
  timing_version: max,
  seed: first,
  parallel_run: (values) => (values.length === 0 ? undefined : values.includes(true)),
  channel: first,
  variables: first,
  environment: first,
  preview: first,
  requests: sum,
  failed_rate: failedRate,
  iteration_budget: nested<NonNullable<Summary["iteration_budget"]>>({
    planned: sum,
    started: sum,
    finished: sum,
    cut: sum,
    not_started: sum,
  }),
  request_rate: nested<NonNullable<Summary["request_rate"]>>({ target: first, actual: sum, retries: sum }),
  stop: nested<NonNullable<Summary["stop"]>>({ by: first, grace_ms: max, finished: sum, cut: sum }),
  planned: sumOfAll,
  unsent_dispatch: sum,
  unsent_slot: sum,
  // Машины работали одновременно: длительность — самая долгая, частота — все запросы за неё, как у одной машины.
  rps_actual: (_, rows) => perSecond(total(rows.map(byRequests)), Math.max(...rows.map((row) => row.duration_s))),
  duration_s: max,
  latency_ms: runLatency,
  latency_hist: timed("latency").latency_hist,
  err_latency_hist: addHistograms,
  ...timing,
  // Как у движка (summary/merge.blood).
  resent,
  new_conns: sum,
  addresses,
  dns: nameLookups,
  auxiliary,
  dns_select: first,
  overrides: first,
  families: nested<NonNullable<Summary["families"]>>({ v4: sum, v6: sum }),
  preflights: nested<NonNullable<Summary["preflights"]>>({ sent: sum, cached: sum, refused: sum }),
  browser_cache: nested<NonNullable<Summary["browser_cache"]>>({
    hits: sum,
    revalidated: sum,
    stored: sum,
    evicted: sum,
  }),
  resources: nested<NonNullable<Summary["resources"]>>({
    loaded: sum,
    skipped: nested<NonNullable<Summary["resources"]>["skipped"]>({ foreign: sum, filtered: sum, over_limit: sum }),
  }),
  ports: nested<NonNullable<Summary["ports"]>>({ in_use_max: max, limit: max }),
  response_memory: nested<NonNullable<Summary["response_memory"]>>({
    limit: max,
    peak: max,
    paused_ms: max,
    paused_reads: sum,
  }),
  tls_connections: tlsConnections,
  tls_handshakes: nested<TlsHandshakes>({ full: sum, resumed: sum, full_ms: worst, resumed_ms: worst }),
  certificates,
  generator_errors: grouped<GeneratorError>("code", { code: first, count: sum, first_s: min, sample: first }),
  pools: grouped<PoolRow>("target", {
    target: first,
    size: sum,
    open_max: sum,
    taken: sum,
    waited: sum,
    wait_ms: sum,
    wait_timeouts: sum,
  }),
  bytes_in: sum,
  traffic,
  // Секунды у машин общие: наибольшее по ряду точнее суммы их пиков.
  connections: (values, rows) => {
    const merged = connections(values)
    const open = Math.max(0, ...(mergeTimeline(rows, undefined) ?? []).map((point) => point.open_conns ?? 0))
    return merged && open > 0 ? { ...merged, open_max: open } : merged
  },
  statuses: counts(16),
  business_operations: sumOfAll,
  response_check_passed: weighted<Summary>((row) => row.response_check_passed, byRequests),
  target_stop: first,
  generator_stop: first,
  scenario_stop: scenarioStop,
  // Подготовку ведёт одна машина, список у всех один.
  workflows_dropped: first,
  // Команда приходит всем машинам с одним моментом.
  control: first,
  slo_stop: setByWorker,
  slo_warned: (values) => {
    const lines = [...new Set(values.flat())].slice(0, 8)
    return lines.length === 0 ? undefined : lines
  },
  slo_skipped_windows: sum,
  iterations_cut: sum,
  regions: setByWorker,
  stages: grouped("id", STAGE),
  operations: grouped("operation", OPERATION),
  stream: nested(STREAM),
  websocket: nested(WEBSOCKET),
  media: nested(MEDIA),
  voice: nested(VOICE),
  // Части держат свои комнаты одновременно: сумма — оценка сверху, если пики разошлись.
  room_members_max: sum,
  groups,
  judged_checks: judgedChecks,
  // Места у каждой машины свои: `busy_share` — самой занятой.
  helpers: grouped<Element<Summary["helpers"]>>("name", {
    name: first,
    requests: sum,
    failed: sum,
    ...timed("latency"),
    ...timed("wait"),
    busy_share: max,
  }),
  // Файлы частей не сливаются: читатель открывает их по списку.
  detail: (values, rows) => {
    const files = values.filter((value) => value !== undefined)
    if (files.length === 0) return undefined
    const skipped = files.reduce((all, file) => all + (file.skipped ?? 0), 0)
    return {
      bytes: files.reduce((all, file) => all + file.bytes, 0),
      rows: files.reduce((all, file) => all + file.rows, 0),
      ...(skipped === 0 ? {} : { skipped }),
      complete: files.length === rows.length && files.every(({ complete }) => complete),
      parts: files.flatMap(({ parts, skipped: _skipped, ...file }) => parts ?? [file]),
    }
  },
  samples: (values) => {
    const files = values.filter((value) => value !== undefined)
    if (files.length === 0) return undefined
    const stopped = files.find((one) => one.stopped !== undefined)?.stopped
    return {
      written: files.reduce((all, one) => all + one.written, 0),
      dropped: files.reduce((all, one) => all + one.dropped, 0),
      share: files[0]!.share,
      ...(stopped === undefined ? {} : { stopped }),
      files: files.flatMap((one) => one.files).slice(0, 1000),
    }
  },
  captures: grouped<Element<Summary["captures"]>>("name", {
    name: first,
    format: first,
    rows: sum,
    bytes: sum,
    dropped: sum,
    error: first,
  }),
  // Чужие ключи соседних машин — норма: у частей `foreign` нет.
  deliveries: grouped<Element<Summary["deliveries"]>>("name", {
    name: first,
    sent: sum,
    delivered: sum,
    lost: sum,
    late: sum,
    duplicates: sum,
    foreign: sum,
    evicted: sum,
    duplicate_keys: sum,
    pending: sum,
    ...timed("latency"),
  }),
  // Хранилища у машин свои: `max` — самое полное, прочее складывается.
  stores: grouped<Element<Summary["stores"]>>("name", {
    name: first,
    kind: first,
    put: sum,
    seeded: sum,
    taken: sum,
    returned: sum,
    dropped: sum,
    left: sum,
    max,
    hits: sum,
    misses: sum,
    waited_out: sum,
    waiting: sum,
    ...timed("wait"),
  }),
  data: grouped<Element<Summary["data"]>>((row) => `${row.workflow} ${row.input}`, {
    workflow: first,
    input: first,
    rows: max,
    // Машины берут разные строки, пока таблица не пошла по кругу.
    used: (values, rows) => Math.min(sum(values)!, Math.max(...rows.map((row) => row.rows))),
    left: (_, rows) =>
      Math.max(0, Math.max(...rows.map((row) => row.rows)) - rows.reduce((all, row) => all + row.used, 0)),
    rounds: sum,
    skipped: sum,
    exhausted_at_s: max,
  }),
  proxies: grouped<Element<Summary["proxies"]>>((row) => row.proxy, { proxy: first, requests: sum, failed: sum }),
  target_addresses: grouped<Element<Summary["target_addresses"]>>((row) => `${row.target} ${row.url}`, {
    target: first,
    url: first,
    iterations: sum,
    requests: sum,
    failed: sum,
    latency_ms: worst,
  }),
  throttle: grouped<Element<Summary["throttle"]>>((row) => row.scope, {
    scope: first,
    waited: sum,
    throttled: sum,
    wait_ms: worst,
    queue_max: sum,
  }),
  gathers: grouped<Element<Summary["gathers"]>>((row) => `${row.workflow} ${row.step}`, {
    workflow: first,
    step: first,
    full: sum,
    partial: sum,
    size_min: min,
    size_max: max,
    wait_ms: worst,
    spread_ms: max,
  }),
  flow_nodes: grouped<Element<Summary["flow_nodes"]>>((row) => `${row.workflow} ${row.step}`, {
    workflow: first,
    step: first,
    skipped: sum,
    retried: sum,
    recovered: sum,
    passes: sum,
    limit: sum,
    pace_missed: sum,
    missed: sum,
    executed: sum,
    allowed: first,
    simulated: sum,
    simulated_failed: sum,
  }),
  soak_quarters: grouped<Element<Summary["soak_quarters"]>>("quarter", {
    quarter: first,
    requests: sum,
    failed_rate: failedRate,
    ...timed("latency"),
  }),
  failures: grouped<Element<Summary["failures"]>>("operation", {
    operation: first,
    method: first,
    path: first,
    requests: sum,
    failed: sum,
    reasons: counts(32),
    transport,
    output_limit: (values) => values.toSorted((a, b) => b.bytes - a.bytes)[0],
    texts: (lists) => (lists.length === 0 ? undefined : errorTexts(lists).slice(0, ERROR_TEXTS_MAX)),
    // Сколько ответов осталось без своей строки: сумма с `texts` точна.
    texts_other: (values, rows) => {
      const rest = errorTexts(rows.map((row) => row.texts ?? [])).slice(ERROR_TEXTS_MAX)
      return total(values) + total(rest.map((row) => row.count)) || undefined
    },
  }),
  // Порядок и предел — как у движка: больше попаданий выше, лишними выпадают строки с нулём.
  cache_hits: (lists) =>
    cacheHits(lists)
      ?.toSorted((a, b) => b.hits - a.hits)
      .slice(0, MAX_CACHE_ROWS),
  workflows: grouped("workflow", WORKFLOW),
  background: grouped<Element<Summary["background"]>>("workflow", {
    workflow: first,
    iterations: sum,
    requests: sum,
    failed_rate: failedRate,
    latency_ms: worst,
  }),
  background_iterations: sum,
  timeline: (_, rows) => mergeTimeline(rows, mergeTimelineSeries(rows)),
  timeline_series: (_, rows) => mergeTimelineSeries(rows),
  // Самоконтроль — худшая машина: перегруженная видна сразу.
  generator: nested<NonNullable<Summary["generator"]>>({
    lag_p99_ms: max,
    sched_p99_max_ms: max,
    cpu_pct_max: max,
    thread_pct_max: max,
    rss_max_mb: max,
    invalid_seconds: max,
    cpus: max,
    memory_mb: max,
    throttled_ms_max: max,
    throttled_seconds: max,
  }),
  exemplars,
  iterations,
  captured: nested<NonNullable<Summary["captured"]>>({ requests: sum, dropped: sum, bytes: sum }),
  output_misses: outputMisses,
  expression_failures: expressionFailures,
  naughty,
  data_skew: first,
  step_logs: stepLogs,
  capabilities_used: union(64),
  search: first,
  attribution: first,
  setup: first,
  teardown: last,
  setups: first,
  teardowns: last,
  setup_reused: first,
  // Экспорт OTLP у каждой машины свой: складывается всё, и секунды тоже.
  otlp: nested<Otlp>(OTLP),
  otlp_by_receiver: grouped("name", OTLP),
  client_retry: nested(CLIENT_RETRY),
  measured: nested(MEASURED),
  warnings,
  labels: filled((lists: ReadonlyArray<NonNullable<Summary["labels"]>>) =>
    [...Map.groupBy(lists.flat(), ({ kind, of }) => `${kind} ${of}`).values()].map(mergeLabelSets),
  ),
  custom: filled((lists: ReadonlyArray<NonNullable<Summary["custom"]>>) => mergeCustom(lists.flat())),
  server_timing: filled((lists: ReadonlyArray<NonNullable<Summary["server_timing"]>>) =>
    mergeServerTiming(lists.flat()),
  ),
  server_timing_invalid: sum,
  hops: filled((lists: ReadonlyArray<NonNullable<Summary["hops"]>>) => mergeHops(lists.flat())),
  unmeasured_steps: (lists) =>
    grouped<UnmeasuredStep>((row) => `${row.workflow} ${row.step}`, {
      step: first,
      workflow: first,
      requests: sum,
      failed: sum,
      reasons: counts(4),
    })(lists)?.slice(0, UNMEASURED_STEPS_MAX),
  reduced,
  engine,
  started_at: (values) => values.toSorted(byTime)[0],
  ended_at: (values) => values.toSorted(byTime).at(-1),
  part: setByWorker,
  parts: setByWorker,
  noise: setByWorker,
  generator_abort: setByWorker,
  previous: setByWorker,
}

/** Сборки движка, которыми шли части: больше одной — образ сменился посреди запуска, и части считали по-разному. */
export const engineVersionsOf = (summaries: ReadonlyArray<Summary>): string[] => [
  ...new Set(summaries.flatMap(({ engine }) => (engine ? [`${engine.name} ${engine.version}`] : []))),
]

/**
 * Итерации ступени у оставшихся с секунды `lost` до `end`: по ним видно, сколько не отправила потерянная. Частота ступени
 * меняется линейно; где плана нет (закрытая модель), счёт идёт по сделанному. То же — `unsent_after` движка.
 */
function unsentAfter(stage: StageSummary, lost: number, end: number): number {
  const last = Math.min(stage.duration_s, end)
  const from = Math.max(lost, 0)
  if (last <= from) return 0
  const { start_rps: a, target_rps: b, duration_s: long } = stage
  const area = (t: number) => a * t + ((b - a) * t * t) / (2 * long)
  const part = area(last) > 0 ? (area(last) - area(from)) / area(last) : (last - from) / last
  return (stage.planned ?? stage.business_operations) * part
}

/** `weight` — доля потерянной относительно оставшихся, `at` — секунда нагрузки, на которой она пропала. */
function withLost(
  stages: ReadonlyArray<StageSummary>,
  lost: ReadonlyArray<Readonly<{ weight: number; at: number }>>,
  end: number,
): StageSummary[] {
  const starts = stageStartTimes(stages)
  return stages.map((stage, index) => {
    const from = starts[index]!
    const unsent = total(lost.map(({ weight, at }) => weight * unsentAfter(stage, at - from, end - from)))
    return unsent < 0.5 ? stage : { ...stage, unsent_part_lost: Math.floor(unsent + 0.5) }
  })
}

/** Имя машины: регион, а у нескольких машин одного региона — «fra #2». */
const nameOf = (parts: ReadonlyArray<RunPartResult>, at: number): string => {
  const { region } = parts[at]!
  return parts.filter((other) => other.region === region).length > 1 ? `${region} #${at + 1}` : region
}

/** У каждого примера запроса — номер его машины. */
const numbered = (summary: Summary, part: number): Summary =>
  summary.exemplars === undefined
    ? summary
    : { ...summary, exemplars: summary.exemplars.map((example) => ({ ...example, part })) }

/**
 * Общая сводка прогона из сводок его параллельных частей (регионы или шарды флота). Часть без сводки попадает только в
 * таблицу регионов с пометкой `lost`; если сводок нет ни у одной — undefined.
 */
export function mergeSummaries(
  parts: ReadonlyArray<RunPartResult>,
  /** `onPartLost: continue`: прогон пережил потерю — ступени судятся по долям оставшихся, недосланное потерянными названо. */
  { wentOn = false }: Readonly<{ wentOn?: boolean }> = {},
): Summary | undefined {
  const reported = parts.filter((part): part is RunPartResult & { summary: Summary } => part.summary !== null)
  if (reported.length === 0) return undefined
  const merged = mergeRows(
    SUMMARY,
    parts.flatMap(({ summary }, part) => (summary === null ? [] : [numbered(summary, part)])),
  )
  const totalWeight = total(parts.map((part) => part.weight))
  const shareOf = (weight: number) => (totalWeight > 0 ? weight / totalWeight : 0)

  // Машины одного региона — одной строкой; каждая — в `parts`.
  const regions = [...Map.groupBy(parts, ({ region }) => region)].map(([region, members]): RegionResult => {
    const weight = total(members.map((part) => part.weight))
    const row = { region, weight: Math.min(weight, 100), share: shareOf(weight) }
    const lost = members.find(({ summary }) => summary === null)
    const missing =
      lost === undefined
        ? {}
        : { lost: true as const, ...(lost.partial === undefined ? {} : { partial: lost.partial }) }
    const own = members.flatMap(({ summary }) => (summary === null ? [] : [summary]))
    const [only] = own
    if (only === undefined) return { ...row, ...missing }
    const latency =
      own.length === 1
        ? only.latency_ms
        : own.length === reported.length
          ? merged.latency_ms
          : runLatency(
              own.map(({ latency_ms }) => latency_ms),
              own,
            )
    return {
      ...row,
      requests: total(own.map(({ requests }) => requests)),
      failed_rate:
        own.length === 1
          ? only.failed_rate
          : failedRate(
              own.map(({ failed_rate }) => failed_rate),
              own,
            ),
      rps_actual: total(own.map(({ rps_actual }) => rps_actual)),
      latency_ms: { med: latency.med, p95: latency.p95, p99: latency.p99 },
      ...missing,
    }
  })

  const machines = markOutliers(
    parts.map(({ region, weight, summary, partial }, part): RunMachine => {
      const row = { part, name: nameOf(parts, part), region, share: shareOf(weight) }
      if (summary === null) return { ...row, lost_at_s: partial?.until_s ?? 0 }
      const { requests, failed_rate, latency_ms, generator } = summary
      return {
        ...row,
        requests,
        failed_rate,
        latency_ms: { med: latency_ms.med, p95: latency_ms.p95, p99: latency_ms.p99 },
        ...(generator === undefined ? {} : { cpu_peak_pct: generator.cpu_pct_max }),
      }
    }),
  )

  // Кто остановился сам: к нарушению окна SLO дописывается регион, где оно замечено; полку судят по всем частям.
  const stops = reported.flatMap(({ region, summary }) =>
    summary.slo_stop === undefined ? [] : [{ region, stop: summary.slo_stop }],
  )
  const failedHolds = new Set(merged.stages?.flatMap((s) => (s.adaptive_hold?.end === "fail" ? [s.id] : [])))
  const breached = stops.flatMap(({ region, stop }) =>
    stop.breached.map((line) => (failedHolds.has(stop.stage_id ?? "") ? line : `${region}: ${line}`).slice(0, 600)),
  )
  const stageId = stops[0]?.stop.stage_id

  // Доля плана меньше всей только у остановки (slo_stop, target_stop): остальные машины Worker уничтожил
  // сам. Регион, потерянный без остановки, — не измерение: его ступени судятся по всему плану.
  const covered = shareOf(total(reported.map((part) => part.weight)))
  const goneOn = wentOn && covered > 0 && covered < 1
  const lost = parts.flatMap(({ summary, weight, partial: seen }) =>
    summary === null && covered > 0 ? [{ weight: shareOf(weight) / covered, at: seen?.until_s ?? 0 }] : [],
  )
  const partial = (goneOn || stops.length > 0 || stoppedItself(merged)) && covered > 0 && covered < 1
  return {
    ...merged,
    regions,
    parts: machines,
    ...(partial && merged.stages
      ? {
          stages: withLost(
            merged.stages.map((stage) => ({ ...stage, share: covered })),
            goneOn ? lost : [],
            merged.duration_s,
          ),
        }
      : {}),
    ...(stops.length === 0
      ? {}
      : { slo_stop: { ...(stageId === undefined ? {} : { stage_id: stageId }), breached: breached.slice(0, 8) } }),
  }
}
