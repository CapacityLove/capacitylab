// Сводка прогона и условия остановки по SLO: одна схема для Worker (проверяет тело генератора) и CLI
// (читает ответ API); типы для shared/analysis/verdict.ts и отчётов выводятся из неё.
//
// `Summary` — `capacitylab.summary/2`: её читают отчёт, вердикт, склейка регионов и CLI. Сводки прежнего формата в
// D1 переведены разово (задача 22a, оригиналы — `archive/summary_v1.json` в бакете отчётов);
// другой формат — ошибка (`StoredSummary`).
import { CONTROL_COMMANDS, CONTROLS_MAX, MAX_REGIONS, STAGES_MAX } from "../run-limits"
import { Predicate, Schema, Struct } from "effect"
import { PLAN_OPERATIONS_MAX, SCOPE_ROWS_MAX, TIME_SLICES_MAX, UnitNames } from "../load-plan"
import { GRPC_CODES, intBetween, METADATA_MAX, metricKindSchema, METRICS_MAX, text } from "../schema-fields"

const latency = Schema.Struct({
  avg: Schema.Finite,
  min: Schema.Finite,
  med: Schema.Finite,
  p90: Schema.Finite,
  p95: Schema.Finite,
  p99: Schema.Finite,
  max: Schema.Finite,
})

const share = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))

/**
 * Гистограмма OpenTelemetry (shared/analysis/histogram.ts): base-2 экспоненциальная, µs. Счётчики подряд с `offset`,
 * пустые корзины по краям опущены. Корзины лежат от 0,5 µs до 2^40 µs (12 суток): перцентиль всегда конечен, а
 * склейка двух гистограмм не раздувает массив.
 */
export const Histogram = Schema.Struct({
  scale: intBetween(0, 8),
  offset: Schema.Int,
  counts: Schema.Array(intBetween(0, 1e12)).check(Schema.isMaxLength(4096)),
  zero: Schema.optionalKey(intBetween(0, 1e12)),
}).check(
  Schema.makeFilter(
    (histogram) =>
      (histogram.offset >= -(2 ** histogram.scale) &&
        histogram.offset + histogram.counts.length <= 40 * 2 ** histogram.scale) ||
      "Histogram buckets must lie between 0.5 µs and 2^40 µs",
  ),
)

/** Фаза HTTP-запроса, мс; `p99` движок шлёт со второй версии фаз. */
const TimingPhase = Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.optionalKey(Schema.Finite) })
/** Время HTTP-запроса по фазам. Без новых соединений (`new_conns == 0`) нет dns, connect, tls и dial. */
const TimingMs = Schema.Struct({
  /** Ожидание соединения; только запросы, которым пришлось ждать. */
  blocked: Schema.optionalKey(TimingPhase),
  dns: Schema.optionalKey(TimingPhase),
  connect: Schema.optionalKey(TimingPhase),
  tls: Schema.optionalKey(TimingPhase),
  dial: Schema.optionalKey(TimingPhase),
  /** Отправка тела запроса; у операций без тела её нет. */
  send: Schema.optionalKey(TimingPhase),
  wait: TimingPhase,
  receive: TimingPhase,
})
export type TimingMs = typeof TimingMs.Type

/**
 * Отправки сверх `requests`, которых сценарий не видит: `stale` — готовое соединение оборвалось до ответа, `refused` —
 * сервер сказал, что запроса не начинал (GOAWAY, REFUSED_STREAM).
 */
const Resent = Schema.Struct({
  stale: intBetween(0, 1e12),
  refused: intBetween(0, 1e12),
  /** Повторы после ответа 417 на `Expect: 100-continue`. */
  expect: Schema.optionalKey(intBetween(1, 1e12)),
})
export type Resent = typeof Resent.Type

/** Запросы, не ушедшие из-за самой машины генератора: их нет в `requests`, ошибках и SLO. `first_s` — с какой секунды. */
const GeneratorError = Schema.Struct({
  code: text(32),
  count: intBetween(1, 1e12),
  first_s: intBetween(0, 1e9),
  sample: Schema.optionalKey(text(300)),
})
export type GeneratorError = typeof GeneratorError.Type

/**
 * Служебные запросы, которых сценарий не писал: ответы с переходом (`hop`), вход (`auth`), разогрев (`warmup`),
 * ресурсы страниц (`resource`). В
 * `requests`, ошибках и SLO их нет. Строка `operation: "other"` — всё, что не вошло в предел.
 */
const AuxiliaryRequests = Schema.Struct({
  purpose: text(32),
  operation: text(120),
  requests: intBetween(0, 1e12),
  failed: intBetween(0, 1e12),
  bytes_in: intBetween(0, 1e15),
  duration: Schema.Struct({ p50: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite }),
  reasons: Schema.optionalKey(Schema.Record(Schema.String, intBetween(0, 1e12))),
})
export type AuxiliaryRequests = typeof AuxiliaryRequests.Type
export const MAX_AUXILIARY_ROWS = 64

/** Отправки (вместе с `resent`) и новые соединения адреса; строка `address: "other"` — всё, что не вошло в предел. */
const AddressLoad = Schema.Struct({
  host: text(253),
  address: text(64),
  connections: intBetween(0, 1e12),
  requests: intBetween(0, 1e12),
})
export type AddressLoad = typeof AddressLoad.Type
export const MAX_ADDRESS_ROWS = 32

/** Имя, чьи соединения план увёл на другой адрес. */
export const AddressOverride = Schema.Struct({ host: text(256), address: text(280) })
export type AddressOverride = typeof AddressOverride.Type

/** Вопросы DNS об имени за прогон; смена — новый набор адресов в ответе. */
const NameLookups = Schema.Struct({
  host: text(253),
  lookups: intBetween(0, 1e12),
  failures: intBetween(0, 1e12),
  changes: Schema.Array(
    Schema.Struct({ at_s: intBetween(0, 1e7), addresses: Schema.Array(text(64)).check(Schema.isMaxLength(8)) }),
  ).check(Schema.isMaxLength(16)),
})
export type NameLookups = typeof NameLookups.Type

/** Соединения TLS с целями по согласованному; у возобновлённого сеанса 1.2 группы нет, сверх предела — `cipher: "other"`. */
const TlsConnections = Schema.Struct({
  version: text(8),
  cipher: text(64),
  group: text(32),
  connections: intBetween(0, 1e12),
})
export type TlsConnections = typeof TlsConnections.Type
export const MAX_TLS_ROWS = 16
/** Полные рукопожатия и возобновлённые по билету; время — от ClientHello до готового соединения. */
const HandshakeMs = Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite })
const TlsHandshakes = Schema.Struct({
  full: intBetween(0, 1e12),
  resumed: intBetween(0, 1e12),
  full_ms: Schema.optionalKey(HandshakeMs),
  resumed_ms: Schema.optionalKey(HandshakeMs),
})
export type TlsHandshakes = typeof TlsHandshakes.Type
/** Сертификат цели `host` («имя:порт»); `names_more` — сколько имён не показано, `unverified` — проверка была выключена. */
const Certificate = Schema.Struct({
  host: text(300),
  subject: text(1024),
  names: Schema.Array(text(300)).check(Schema.isMaxLength(10)),
  names_more: Schema.optionalKey(intBetween(1, 1e6)),
  issuer: text(1024),
  not_after: text(40),
  days_left: Schema.Finite,
  chain_len: intBetween(0, 255),
  unverified: Schema.optionalKey(Schema.Boolean),
})
export type Certificate = typeof Certificate.Type
export const MAX_CERTIFICATES = 8

const bytes = Schema.optionalKey(intBetween(0, 1e15))
/**
 * Байты: `body_*` — тела (принятое — до распаковки), `wire_*` — сокеты вместе с заголовками и TLS, `overhead_*` — то, чего
 * нет ни у одного шага (рукопожатия, служебные кадры и запросы), `media_*` — звонки, в `wire_*` их нет.
 */
const Traffic = Schema.Struct({
  body_in: intBetween(0, 1e15),
  body_out: intBetween(0, 1e15),
  wire_in: bytes,
  wire_out: bytes,
  overhead_in: bytes,
  overhead_out: bytes,
  media_in: bytes,
  media_out: bytes,
})
export type Traffic = typeof Traffic.Type

const medP95 = Schema.Struct({ med: Schema.Finite, p95: Schema.Finite })
const events = intBetween(0, 1e12)
/** События адреса цели; `_other` — всё, что не вошло в предел. */
const ConnectionAddress = Schema.Struct({
  address: text(64),
  host: text(253),
  opened: events,
  refused: events,
  reset: events,
  requests: events,
  /** Есть, если у имени цели больше одного адреса. */
  p95_ms: Schema.optionalKey(Schema.Finite),
})
export type ConnectionAddress = typeof ConnectionAddress.Type
export const MAX_CONNECTION_ROWS = 16
/**
 * Соединения с целью: кто закрыл, сколько отказов, сколько запросов пошло по готовому. `reset` — обрыв посреди запроса: это
 * тот же случай, что причина запроса в `failures`, складывать их нельзя.
 */
const Connections = Schema.Struct({
  /** Наибольшее число открытых разом; у ступени из нескольких машин — оценка сверху. */
  open_max: events,
  opened: events,
  closed_local: events,
  /** Из закрытых нами — по сроку простоя и по возрасту: у прогонов с пределами пула. */
  closed_idle: Schema.optionalKey(events),
  closed_age: Schema.optionalKey(events),
  /** С `connections.channels`: вызовов ждало свободный поток, получено GOAWAY. */
  stream_waited: Schema.optionalKey(events),
  goaway: Schema.optionalKey(events),
  closed_remote: events,
  reset: events,
  refused: events,
  timeout: events,
  reused_requests: events,
  tls_full: events,
  tls_resumed: events,
  tls_ms: Schema.optionalKey(medP95),
  dns: events,
  dns_failed: events,
  dns_ms: Schema.optionalKey(medP95),
  /** Внутренние адреса цели: в публичном отчёте скрыты. */
  by_address: Schema.optionalKey(Schema.Array(ConnectionAddress).check(Schema.isMaxLength(MAX_CONNECTION_ROWS))),
})
export type Connections = typeof Connections.Type

/** Общие соединения цели не по HTTP; `wait_ms` — всё ожидание вместе. */
const PoolRow = Schema.Struct({
  target: text(64),
  size: events,
  open_max: events,
  taken: events,
  waited: events,
  wait_ms: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  wait_timeouts: events,
})
export type PoolRow = typeof PoolRow.Type

const pair = Schema.Array(Schema.Finite).check(Schema.isMaxLength(2))
/** Причин в точке целого прогона вместе с `other`; точка части хранит больше, иначе при склейке третья причина пропала бы. */
export const POINT_REASONS_MAX = 3
export const PART_POINT_REASONS_MAX = 5
/** Подробности точки ряда: первыми уходят, когда сводка не помещается. */
const TimelineMore = Schema.Struct({
  /** Ответы 2xx, 3xx, 4xx, 5xx и запросы без ответа. */
  status: Schema.Array(events).check(Schema.isMaxLength(5)),
  reasons: Schema.optionalKey(Schema.Record(text(64), events).check(Schema.isMaxProperties(PART_POINT_REASONS_MAX))),
  /** Фаза: медиана и p95, мс. */
  phases: Schema.optionalKey(
    Schema.Struct({
      connect: Schema.optionalKey(pair),
      wait: Schema.optionalKey(pair),
      receive: Schema.optionalKey(pair),
    }),
  ),
  /** Байты сокетов. */
  bytes_in: bytes,
  bytes_out: bytes,
})
export type TimelineMore = typeof TimelineMore.Type

/** Компактные гистограммы фаз (scale 3). */
const TimingHist = Schema.Struct({
  blocked: Schema.optionalKey(Histogram),
  dial: Schema.optionalKey(Histogram),
  send: Schema.optionalKey(Histogram),
  wait: Schema.optionalKey(Histogram),
  receive: Schema.optionalKey(Histogram),
})
export type TimingHist = typeof TimingHist.Type

const endingCount = Schema.optionalKey(intBetween(0, 1e12))
/**
 * Потоки по тому, как кончились (движок Go). `aborted` — открытые в момент остановки прогона (срок, stop):
 * в `requests` и времени их нет.
 */
const StreamEndings = Schema.Struct({
  done: endingCount,
  held: endingCount,
  timeout: endingCount,
  broken: endingCount,
  error: endingCount,
  aborted: endingCount,
  closed_early: endingCount,
  refused: endingCount,
})
export type StreamEndings = typeof StreamEndings.Type
/** Повторы сценария (`repeat`): кругов начато, начато позже `every`, повторов, не дождавшихся `until`. */
/** Сжатие сокета: сессий с ним и без него (сервер не взял), байты сообщений до сжатия и на проводе. */
const CompressionSummary = Schema.Struct({
  negotiated: intBetween(0, 1e15),
  refused: intBetween(0, 1e15),
  sent_raw: intBetween(0, 1e15),
  sent_wire: intBetween(0, 1e15),
  received_wire: intBetween(0, 1e15),
  received_raw: intBetween(0, 1e15),
})
/** Socket.IO: событий отправлено и получено, подтверждений пришло и не дождались. */
const SocketIoSummary = Schema.Struct({
  emitted: intBetween(0, 1e15),
  events: intBetween(0, 1e15),
  acks: intBetween(0, 1e15),
  ack_missing: intBetween(0, 1e15),
})
const RepeatsSummary = Schema.Struct({
  rounds: intBetween(0, 1e15),
  late: intBetween(0, 1e15),
  unmet: intBetween(0, 1e15),
})

/**
 * Сессии WebSocket по тому, как кончились (движок Go). `aborted` — открытые в момент остановки прогона (срок,
 * stop): в `sessions` и времени их нет.
 */
const WebsocketEndings = Schema.Struct({
  done: endingCount,
  closed_early: endingCount,
  timeout: endingCount,
  refused: endingCount,
  aborted: endingCount,
  /** Комнату отменил провал другого участника: не провал и не таймаут цели. */
  cancelled: endingCount,
  /** Участник не дождался барьера комнаты. */
  room_wait: endingCount,
  /** Провалилось медиа сессии (livekit-media): причина — в media.failed. */
  media: endingCount,
  /** Значение сценария не поместилось в поле protobuf: сообщение не ушло, сеанс закрыт. */
  encode_failed: endingCount,
  /** Цель не читала: очередь отправки дошла до `sendQueue`. */
  send_backlog: endingCount,
  /** Pong не пришёл в срок `ping.timeout`, а шаг просил рвать. */
  pong_timeout: endingCount,
  /** Сжатие: сервер ответил тем, чего мы не читаем; сообщение не распаковалось. */
  bad_extension: endingCount,
  bad_compression: endingCount,
  /** Попытки `reconnect` кончились. */
  reconnect_exhausted: endingCount,
  /** Сервер прислал сообщение из `error`; сообщение ряда `collect` не прошло `checks`. */
  error: endingCount,
  check: endingCount,
  /** Socket.IO: отказ во входе в пространство имён; сервер старого протокола. */
  connect_error: endingCount,
  unsupported_version: endingCount,
})
export type WebsocketEndings = typeof WebsocketEndings.Type

/** Имён ходов WebSocket/потоков в сводке (ws-named-moves / sse-two-channel): 16 на шаг, до 64 на документ. */
export const MOVES_MAX = 64
const moveName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,31}$/u))

/**
 * Ход с именем (ws-named-moves / sse-two-channel): шаг, отправлено с ожиданием ответа, ответов, без ответа в срок,
 * время ответа (мс) и его гистограмма (µs).
 */
export const MoveSummary = Schema.Struct({
  step: text(128),
  sent: intBetween(0, 1e15),
  replies: intBetween(0, 1e15),
  unanswered: intBetween(0, 1e15),
  reply_ms: Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite }),
  reply_hist: Schema.optionalKey(Histogram),
})
export type MoveSummary = typeof MoveSummary.Type
const SendQueue = Schema.Struct({
  max_bytes: intBetween(0, 1e12),
  avg_bytes: intBetween(0, 1e12),
  delayed: intBetween(0, 1e15),
})

/**
 * Стриминговые шаги (x-capacitylab-stream: sse/ndjson, LLM, two-channel SSE): время до первого события (первого токена),
 * события и токены, о которых сообщил сам стрим (`usage.completion_tokens`), плюс метрики двухканальных команд.
 */
const finishKey = Schema.String.check(Schema.isPattern(/^[a-z0-9_.-]{1,32}$/u))
const finishMap = Schema.Record(finishKey, intBetween(0, 1e15)).check(
  Schema.makeFilter((m) => Object.keys(m).length <= 16 || "at most 16 finish reasons"),
)

/** Сессии между шагами: открыто, оборвалось без ждущего шага, закрыто концом итерации, просмотр назад — найдено и вытеснено. */
const NamedSessions = Schema.Struct({
  opened: intBetween(0, 1e12),
  dropped_idle: intBetween(0, 1e12),
  forgotten: intBetween(0, 1e12),
  lookback_hits: intBetween(0, 1e15),
  lookback_evicted: intBetween(0, 1e15),
})

const TokenLength = Schema.optionalKey(Schema.Struct({ med: Schema.Finite, p95: Schema.Finite }))
const FirstEvent = Schema.optionalKey(Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite }))
/** Кеш промпта и рассуждения. Чего провайдер не назвал, того поля нет; `cache_input` и `reasoning_output` — делители долей. */
const TokenUsage = Schema.Struct({
  cache_read: Schema.optionalKey(intBetween(0, 1e15)),
  cache_write: Schema.optionalKey(intBetween(0, 1e15)),
  cache_input: Schema.optionalKey(intBetween(0, 1e15)),
  cache_known: intBetween(0, 1e12),
  cache_hits: Schema.optionalKey(intBetween(0, 1e12)),
  reasoning: Schema.optionalKey(intBetween(0, 1e15)),
  reasoning_output: Schema.optionalKey(intBetween(0, 1e15)),
  reasoning_known: intBetween(0, 1e12),
  input_len: TokenLength,
  input_len_hist: Schema.optionalKey(Histogram),
  output_len: TokenLength,
  output_len_hist: Schema.optionalKey(Histogram),
  first_event_hit_ms: FirstEvent,
  first_event_hit_hist: Schema.optionalKey(Histogram),
  first_event_miss_ms: FirstEvent,
  first_event_miss_hist: Schema.optionalKey(Histogram),
})
export type TokenUsage = typeof TokenUsage.Type

const StreamSummary = Schema.Struct({
  requests: intBetween(0, 1e12),
  events: intBetween(0, 1e15),
  output_tokens: intBetween(0, 1e15),
  input_tokens: Schema.optionalKey(intBetween(0, 1e15)),
  tool_calls: Schema.optionalKey(intBetween(0, 1e15)),
  first_event_ms: Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite }),
  first_text_ms: Schema.optionalKey(Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite })),
  first_text_hist: Schema.optionalKey(Histogram),
  no_first_text: Schema.optionalKey(intBetween(0, 1e12)),
  first_tool_ms: Schema.optionalKey(Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite })),
  first_tool_hist: Schema.optionalKey(Histogram),
  no_first_tool: Schema.optionalKey(intBetween(0, 1e12)),
  /** Интервалы между соседними output delta events потоков (llm-inference-metrics). */
  itl_ms: Schema.optionalKey(Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite })),
  itl_gaps: Schema.optionalKey(intBetween(0, 1e15)),
  /** Время на выходной токен по потокам с provider usage; tpot_hist — на run/stage/stage step. */
  tpot_ms: Schema.optionalKey(Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite })),
  tpot_hist: Schema.optionalKey(Histogram),
  no_tpot: Schema.optionalKey(intBetween(0, 1e12)),
  finish: Schema.optionalKey(finishMap),
  /** Оценка стоимости токенов по объявленному в LOAD/ pricing, micro-USD (1e-6 USD). */
  cost_micros: Schema.optionalKey(intBetween(0, 1e15)),
  priced_streams: Schema.optionalKey(intBetween(0, 1e12)),
  no_cost: Schema.optionalKey(intBetween(0, 1e12)),
  usage: Schema.optionalKey(TokenUsage),
  /** Время до первого события с выводом, µs; пишется в summary.stream, stages[].stream, operations[].stream и stages[].steps[].stream. */
  first_event_hist: Schema.optionalKey(Histogram),
  /** Потоки без первого события с выводом; новый движок пишет поле всегда (включая 0) как маркер поддержки гистограммы. */
  no_first_event: Schema.optionalKey(intBetween(0, 1e12)),
  /** Длительность стрима целиком (генератор 25 и новее). */
  duration_ms: Schema.optionalKey(Schema.Struct({ avg: Schema.Finite, med: Schema.Finite, p95: Schema.Finite })),
  endings: Schema.optionalKey(StreamEndings),
  /** Входящих событий по условиям `tally` потокового шага, по именам (sse-events-and-outputs). */
  tally: Schema.optionalKey(Schema.Record(Schema.String.check(Schema.isMaxLength(64)), intBetween(0, 1e15))),
  /** Попытки переподключения GET SSE и неудачные попытки (sse-reconnect-and-transport). */
  reconnects: Schema.optionalKey(intBetween(0, 1e12)),
  reconnect_failed: Schema.optionalKey(intBetween(0, 1e12)),
  /** Протокол исходного ответа по не-aborted потокам. */
  http1_streams: Schema.optionalKey(intBetween(0, 1e12)),
  http2_streams: Schema.optionalKey(intBetween(0, 1e12)),
  buffered_streams: Schema.optionalKey(intBetween(0, 1e12)),
  /** Запрошенный режим транспорта (только http1 / h2-multiplex, опущено при auto). */
  requested_transport: Schema.optionalKey(Schema.Literals(["http1", "h2-multiplex"])),
  /** Заданный hold ленты, мс (для диагностики idle-таймаута даже при 0 held). */
  hold_ms: Schema.optionalKey(intBetween(1, 600_000)),
  /** Полоса длительностей оборванных (broken) потоков, мс (при endings.broken >= 5). */
  broken_duration_ms: Schema.optionalKey(Schema.Struct({ p10: Schema.Finite, med: Schema.Finite, p90: Schema.Finite })),
  /** Гистограмма длительностей оборванных потоков, µs (только на operations[].stream при endings.broken >= 1). */
  broken_duration_hist: Schema.optionalKey(Histogram),
  /** Двухканальный SSE (sse-two-channel): время ответа на commands[].send, мс и µs, и неотвеченные команды. */
  reply_ms: Schema.optionalKey(Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite })),
  reply_hist: Schema.optionalKey(Histogram),
  reply_unanswered: Schema.optionalKey(intBetween(0, 1e12)),
  named: Schema.optionalKey(NamedSessions),
  /** Именованные ходы команд (только на summary.stream и stages[].stream). */
  moves: Schema.optionalKey(
    Schema.Record(moveName, MoveSummary).check(
      Schema.makeFilter((m) => Object.keys(m).length <= MOVES_MAX || `at most ${MOVES_MAX} named moves`),
    ),
  ),
})
export type StreamSummary = typeof StreamSummary.Type

/** WebSocket-шаги: сессии, обрывы, входящие сообщения, рукопожатие, ответы на сообщения, длина сессии. */
const WebsocketSummary = Schema.Struct({
  named: Schema.optionalKey(NamedSessions),
  sessions: intBetween(0, 1e12),
  /** Время от ping до его pong и ping без ответа. */
  ping_ms: Schema.optionalKey(Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite })),
  ping_hist: Schema.optionalKey(Histogram),
  ping_lost: Schema.optionalKey(intBetween(0, 1e15)),
  /** Коды закрытия: `r1011` — прислал сервер, `s1000` — закрыли мы, `r1006` — обрыв без кадра, `r1005` — кадр без кода. */
  closed: Schema.optionalKey(Schema.Record(text(16), intBetween(0, 1e12)).check(Schema.isMaxProperties(16))),
  dropped: intBetween(0, 1e12),
  messages: intBetween(0, 1e15),
  connect_ms: Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite }),
  reply_ms: Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite }),
  session_ms: Schema.Struct({ avg: Schema.Finite, med: Schema.Finite, p95: Schema.Finite }),
  endings: Schema.optionalKey(WebsocketEndings),
  /** Двоичных среди `messages`. */
  binary: Schema.optionalKey(intBetween(0, 1e15)),
  /** Кадров, которые кодек protobuf не раскодировал. */
  undecoded: Schema.optionalKey(intBetween(0, 1e15)),
  repeats: Schema.optionalKey(RepeatsSummary),
  compression: Schema.optionalKey(CompressionSummary),
  socketio: Schema.optionalKey(SocketIoSummary),
  /** Переподключения: обрывов, попыток, восстановлено, сдалось; рукопожатия попыток и простои. */
  reconnect: Schema.optionalKey(
    Schema.Struct({
      drops: intBetween(0, 1e15),
      attempts: intBetween(0, 1e15),
      restored: intBetween(0, 1e15),
      gave_up: intBetween(0, 1e15),
      connect_ms: Schema.optionalKey(Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite })),
      downtime_ms: Schema.optionalKey(Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite })),
      downtime_hist: Schema.optionalKey(Histogram),
    }),
  ),
  /** Ответов `answer`, значение которых не вычислилось. */
  answer_skipped: Schema.optionalKey(intBetween(0, 1e15)),
  /** Очередь отправки сессий с `sendQueue`: `delayed` — сообщений, которые ждали сокет. */
  send_queue: Schema.optionalKey(SendQueue),
  /** Измеряемых ответов (`answer.reply`) без ответа сервера в срок. */
  answer_unanswered: Schema.optionalKey(intBetween(0, 1e15)),
  /** Входящих кадров по условиям `tally` шага, по именам. */
  tally: Schema.optionalKey(Schema.Record(Schema.String.check(Schema.isMaxLength(64)), intBetween(0, 1e15))),
  /** Ответы на сообщения ступени или прогона, µs: по ним и `answer_unanswered` вердикт судит `reply_pXX`. */
  reply_hist: Schema.optionalKey(Histogram),
  /** Ходы с именем (ws-named-moves): не больше 16 на шаг, по имени. */
  moves: Schema.optionalKey(
    Schema.Record(moveName, MoveSummary).check(
      Schema.makeFilter((moves) => Object.keys(moves).length <= MOVES_MAX || `at most ${MOVES_MAX} moves`),
    ),
  ),
})
export type WebsocketSummary = typeof WebsocketSummary.Type

/** Причины провала медиаучастника (livekit-media). */
export const MEDIA_FAILURES = ["token", "connect", "ice", "disconnected", "no_media"] as const

/**
 * Медиашаг (livekit-media), как `media` движка (internal/summary/media.go): участники, подключение и первый пакет
 * соседа (мс), доля потерянных входящих пакетов, p95 джиттера и RTT, средний битрейт участника, треки и провалы.
 */
export const MediaSummary = Schema.Struct({
  step: text(128),
  participants: intBetween(0, 1e12),
  cancelled: intBetween(0, 1e12),
  connect_ms: Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite }),
  first_ms: Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite }),
  /** Входящих пакетов от соседей: по ним склейка регионов взвешивает loss. */
  packets: intBetween(0, 1e15),
  loss: share,
  jitter_ms: Schema.Finite,
  rtt_ms: Schema.optionalKey(Schema.Finite),
  in_kbps: Schema.Finite,
  out_kbps: Schema.Finite,
  tracks: Schema.Struct({ expected: intBetween(0, 1e15), received: intBetween(0, 1e15) }),
  /** Видео соседей отдельно (packets, loss, jitter_ms выше — по аудио); in_kbps видео входит и в общий in_kbps. */
  video: Schema.optionalKey(Schema.Struct({ packets: intBetween(0, 1e15), loss: share, in_kbps: Schema.Finite })),
  /** Только встреченные причины (движок пишет map без нулей): Record по Literals требовал бы все пять ключей. */
  failed: Schema.optionalKey(
    Schema.Struct(
      Object.fromEntries(MEDIA_FAILURES.map((reason) => [reason, Schema.optionalKey(intBetween(0, 1e12))])) as {
        readonly [K in (typeof MEDIA_FAILURES)[number]]: Schema.optionalKey<ReturnType<typeof intBetween>>
      },
    ),
  ),
})
export type MediaSummary = typeof MediaSummary.Type

/** Голосовые ходы шага, ступени и прогона (voice-agents). */
export const VoiceSummary = Schema.Struct({
  /** Набор встроенных клипов: у другого набора другое время хода. */
  clip_set: Schema.optionalKey(intBetween(0, 1000)),
  turns: intBetween(0, 1e15),
  completed: intBetween(0, 1e15),
  no_audio: intBetween(0, 1e15),
  timeout: intBetween(0, 1e15),
  turn_ms: Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite }),
  turn_hist: Schema.optionalKey(Histogram),
  agent_speech_ms: Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite }),
  failed: Schema.optionalKey(Schema.Record(text(32), intBetween(0, 1e12))),
})
export type VoiceSummary = typeof VoiceSummary.Type

/** Проверок в рядах по времени и строк проверок в сводке движка: на прогон и на ступени. */
export const SERIES_CHECKS_MAX = 10
export const CHECK_ROWS_MAX = 500
export const CHECK_STAGE_ROWS_MAX = 200
const checkFields = {
  name: text(128),
  severity: Schema.optionalKey(Schema.Literal("warn")),
  passed: intBetween(0, 1e12),
  failed: intBetween(0, 1e12),
  skipped: Schema.optionalKey(intBetween(0, 1e12)),
  /** Ответа не было или он — бизнес-отказ. */
  not_run: Schema.optionalKey(intBetween(0, 1e12)),
  /** Сколько провалов запроса отнесено к этой проверке. */
  blamed: Schema.optionalKey(intBetween(0, 1e12)),
}
/** Итог именованной проверки операции (check.named-results). */
export const CheckRow = Schema.Struct(checkFields)
export type CheckRow = typeof CheckRow.Type
/** То же в одной ступени: только проверки с провалом. */
export const StageCheckRow = Schema.Struct({ operation: text(120), ...checkFields })
export type StageCheckRow = typeof StageCheckRow.Type

/** Счёт, по которому судят пределы на проверки: без операции — все запросы, без имени — все проверки. */
export const JudgedChecks = Schema.Struct({
  operation: Schema.optionalKey(text(120)),
  name: Schema.optionalKey(text(128)),
  passed: intBetween(0, 1e12),
  failed: intBetween(0, 1e12),
})
export type JudgedChecks = typeof JudgedChecks.Type
/** Условий 8 по 8 пределов, у каждого — строка на прогон и на операцию плана. */
const JUDGED_CHECKS_MAX = 64 * 257
const judgedChecks = Schema.optionalKey(Schema.Array(JudgedChecks).check(Schema.isMaxLength(JUDGED_CHECKS_MAX)))

const stageFields = {
  id: text(64),
  duration_s: Schema.Finite,
  start_rps: Schema.Finite,
  target_rps: Schema.Finite,
  requests: intBetween(0, 1e12),
  business_operations: intBetween(0, 1e12),
  failed_rate: share,
  latency_ms: Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite }),
  /** Доля плана, которую покрывают числа ступени, если не вся (ставит Worker при склейке регионов). */
  share: Schema.optionalKey(share),
  stream: Schema.optionalKey(StreamSummary),
  websocket: Schema.optionalKey(WebsocketSummary),
  media: Schema.optionalKey(MediaSummary),
  voice: Schema.optionalKey(VoiceSummary),
  checks: Schema.optionalKey(Schema.Array(StageCheckRow).check(Schema.isMaxLength(CHECK_STAGE_ROWS_MAX))),
  judged_checks: judgedChecks,
}
/** Счёт шага не по HTTP: сообщения, байты, соединения и коды протокола (`WRONGTYPE`, SQLSTATE), остальные — `other`. */
const WireSummary = Schema.Struct({
  sent: intBetween(0, 1e15),
  received: intBetween(0, 1e15),
  bytes_out: intBetween(0, 1e15),
  bytes_in: intBetween(0, 1e15),
  opened: intBetween(0, 1e15),
  codes: Schema.optionalKey(Schema.Record(text(128), intBetween(0, 1e15)).check(Schema.isMaxProperties(17))),
  /** Счётчики протокола: `lost`, `late`… */
  counts: Schema.optionalKey(Schema.Record(text(32), intBetween(0, 1e15)).check(Schema.isMaxProperties(16))),
  /** Время команд конвейера от начала шага, до 16 имён и `other`. */
  commands: Schema.optionalKey(
    Schema.Record(text(64), Schema.Struct({ med: Schema.Finite, p95: Schema.Finite })).check(
      Schema.isMaxProperties(17),
    ),
  ),
})
export type WireSummary = typeof WireSummary.Type
const count = intBetween(0, 1e12)

/** Пределы рядов транзакций и операций (`live-series`). */
export const SERIES_WORKFLOWS_MAX = 8
export const SERIES_OPERATIONS_MAX = 16
/** Ходов с именем в рядах игры (`game-series`, `GameMovesMax` движка). */
export const SERIES_MOVES_MAX = 8
export const SERIES_METRICS_MAX = 8
const SERIES_POINT_FIELDS = [
  "tx_total",
  "tx",
  "op_sent",
  "op_failed",
  "op_p95_ms",
  "rooms",
  "players",
  "moves_sent",
  "messages",
  "reply_p95_ms",
  "move_p95_ms",
  "check_failed",
  "metric_n",
  "metric_sum",
] as const

/** Одно поле нескольких точек: нет ни у одной — undefined. */
function joinField(
  values: ReadonlyArray<number | undefined>,
  join: (a: number, b: number) => number,
): number | undefined {
  const present = values.filter((value): value is number => value !== undefined)
  return present.length === 0 ? undefined : present.reduce((a, b) => join(a, b))
}

/** Массивы одного заголовка поэлементно; нет массива у точки — она в этом поле не участвует. */
function joinArrays(
  arrays: ReadonlyArray<ReadonlyArray<number> | undefined>,
  join: (a: number, b: number) => number,
): number[] | undefined {
  const present = arrays.filter((array): array is ReadonlyArray<number> => array !== undefined)
  if (present.length === 0) return undefined
  return Array.from({ length: Math.max(...present.map((array) => array.length)) }, (_, i) =>
    present.reduce((acc, array) => join(acc, array[i] ?? 0), 0),
  )
}

/**
 * Ряды нескольких точек одного заголовка в одну: счёты складываются, p95 — наибольший (верхняя оценка). Так
 * сливаются и соседние точки одной машины, и точки разных частей в одной секунде.
 */
export function joinSeries(points: ReadonlyArray<SeriesFields>): SeriesFields {
  const totals = points.map((point) => point.tx_total).filter((total): total is number => total !== undefined)
  const tx = joinArrays(
    points.map((point) => point.tx),
    (a, b) => a + b,
  )
  const sent = joinArrays(
    points.map((point) => point.op_sent),
    (a, b) => a + b,
  )
  const failed = joinArrays(
    points.map((point) => point.op_failed),
    (a, b) => a + b,
  )
  const p95 = joinArrays(
    points.map((point) => point.op_p95_ms),
    Math.max,
  )
  const add = (a: number, b: number) => a + b
  const checkFailed = joinArrays(
    points.map((point) => point.check_failed),
    add,
  )
  const own = {
    metric_n: joinArrays(
      points.map((point) => point.metric_n),
      add,
    ),
    metric_sum: joinArrays(
      points.map((point) => point.metric_sum),
      add,
    ),
  }
  const game = {
    ...own,
    rooms: joinField(
      points.map((point) => point.rooms),
      Math.max,
    ),
    players: joinField(
      points.map((point) => point.players),
      Math.max,
    ),
    moves_sent: joinField(
      points.map((point) => point.moves_sent),
      add,
    ),
    messages: joinField(
      points.map((point) => point.messages),
      add,
    ),
    reply_p95_ms: joinField(
      points.map((point) => point.reply_p95_ms),
      Math.max,
    ),
    move_p95_ms: joinArrays(
      points.map((point) => point.move_p95_ms),
      Math.max,
    ),
  }
  return {
    ...(totals.length === 0 ? {} : { tx_total: totals.reduce((a, b) => a + b, 0) }),
    ...(tx === undefined ? {} : { tx }),
    ...(sent === undefined ? {} : { op_sent: sent }),
    ...(checkFailed === undefined ? {} : { check_failed: checkFailed }),
    ...(failed === undefined ? {} : { op_failed: failed }),
    ...(p95 === undefined ? {} : { op_p95_ms: p95 }),
    ...Object.fromEntries(Object.entries(game).filter(([, value]) => value !== undefined)),
  }
}

const ms = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * Сбои сети за причинами `no_response` и `timeout`: что случилось, на каком этапе и по чьей вине. Коды — строка, а не
 * закрытый список: движок и сервис обновляются не вместе; подписи — `TRANSPORT_HINTS_EN`.
 */
const transportFields = {
  code: text(32),
  /** dns, connect, tls, send, wait, receive. */
  phase: text(16),
  side: Schema.Literals(["target", "generator"]),
  count: intBetween(0, 1e12),
}
const TransportFailure = Schema.Struct({
  ...transportFields,
  /** Первый случай: адрес и текст ОС. */
  sample: Schema.optionalKey(text(200)),
  /** Чем не подошёл сертификат цели; имена — чужие данные. */
  certificate: Schema.optionalKey(
    Schema.Struct({ code: text(32), subject: text(256), issuer: text(256), not_after: text(32) }),
  ),
})
export type TransportFailure = typeof TransportFailure.Type
export const MAX_TRANSPORT_ROWS = 32

/** Шаг внутри ступени (свой генератор): время ответа, intended — от запланированного момента. */
const byteCount = intBetween(0, 1e15)
/** Потоки gRPC шага: сообщения, их времена и чем кончились. */
const triple = Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite })
const GrpcStreamSummary = Schema.Struct({
  sent: byteCount,
  received: byteCount,
  undecoded: Schema.optionalKey(byteCount),
  repeats: Schema.optionalKey(RepeatsSummary),
  answer_skipped: Schema.optionalKey(byteCount),
  answer_unanswered: Schema.optionalKey(byteCount),
  first_message_ms: Schema.optionalKey(triple),
  first_message_hist: Schema.optionalKey(Histogram),
  message_ms: Schema.optionalKey(triple),
  message_hist: Schema.optionalKey(Histogram),
  gap_ms: Schema.optionalKey(triple),
  gap_hist: Schema.optionalKey(Histogram),
  stream_ms: triple,
  stream_hist: Schema.optionalKey(Histogram),
  reply_ms: Schema.optionalKey(triple),
  reply_hist: Schema.optionalKey(Histogram),
  endings: Schema.optionalKey(Schema.Record(Schema.String.check(Schema.isMaxLength(32)), count)),
  tally: Schema.optionalKey(Schema.Record(Schema.String.check(Schema.isMaxLength(64)), byteCount)),
  moves: Schema.optionalKey(
    Schema.Record(moveName, MoveSummary).check(
      Schema.makeFilter((moves) => Object.keys(moves).length <= MOVES_MAX || `at most ${MOVES_MAX} moves`),
    ),
  ),
  send_queue: Schema.optionalKey(SendQueue),
})
/** Адрес, на который ходил шаг; сверх предела — строка `other`. */
const OperationAddress = Schema.Struct({ address: text(64), requests: count, failed: count, p95_ms: ms })
export type OperationAddress = typeof OperationAddress.Type
/** Соединения шага: «версия шифр группа» → запросов, и счёт по адресам. */
const OperationConnection = Schema.Struct({
  tls: Schema.optionalKey(Schema.Record(text(96), count).check(Schema.isMaxProperties(MAX_CONNECTION_ROWS))),
  addresses: Schema.Array(OperationAddress).check(Schema.isMaxLength(MAX_CONNECTION_ROWS)),
})
/** Вызовы gRPC шага: по кодам, чей срок истёк и `ErrorInfo.reason` из подробностей. */
const GrpcSummary = Schema.Struct({
  codes: Schema.optionalKey(Schema.Record(Schema.Literals(GRPC_CODES), Schema.optionalKey(count))),
  /** Байт сообщений: наших и ответов — как в кадрах, ответов — распакованных. */
  bytes: Schema.Struct({ sent: byteCount, received: byteCount, received_unpacked: byteCount }),
  deadline_client: Schema.optionalKey(count),
  deadline_server: Schema.optionalKey(count),
  reasons: Schema.optionalKey(Schema.Record(Schema.String, count).check(Schema.isMaxProperties(17))),
  stream: Schema.optionalKey(GrpcStreamSummary),
})
const StageStep = Schema.Struct({
  operation: text(120),
  requests: count,
  failed: count,
  transport: Schema.optionalKey(
    Schema.Array(Schema.Struct(transportFields)).check(Schema.isMaxLength(MAX_TRANSPORT_ROWS)),
  ),
  latency_ms: Schema.Struct({ med: Schema.Finite, p95: Schema.Finite }),
  latency_hist: Schema.optionalKey(Histogram),
  intended_hist: Schema.optionalKey(Histogram),
  /** Прочитано байт тел ответов шага в этой ступени. */
  traffic: Schema.optionalKey(Traffic),
  bytes_in: Schema.optionalKey(intBetween(0, 1e15)),
  stream: Schema.optionalKey(StreamSummary),
  grpc: Schema.optionalKey(GrpcSummary),
  /** Ответы на сообщения WebSocket шага: по ним вердикт судит `reply_pXX` с `operations`. */
  websocket: Schema.optionalKey(
    Schema.Struct({
      reply_hist: Schema.optionalKey(Histogram),
      answer_unanswered: Schema.optionalKey(intBetween(0, 1e15)),
    }),
  ),
  voice: Schema.optionalKey(VoiceSummary),
})

/** Чем кончились начатые итерации; у комнат — по участникам. Сумма четырёх — все начатые. */
export const Outcomes = Schema.Struct({
  /** Все шаги прошли. */
  completed: count,
  /** Остановлена провалом шага или проверки. */
  failed: count,
  /** Остановлена объявленным отказом. */
  refused: count,
  /** Оборвана концом прогона или ступени либо потерей комнаты. */
  interrupted: count,
  /** Не начата: у таблицы без повторов кончились строки. В число начатых не входит. */
  skipped: Schema.optionalKey(count),
  /** Сорвана помощником: ошибка не цели. */
  helper_failed: Schema.optionalKey(count),
})
export type Outcomes = typeof Outcomes.Type

/** Группа шагов: проходы и время только успешных из них; `response_ms` — без пауз и ожиданий. */
const GroupRow = Schema.Struct({
  workflow: text(120),
  path: text(600),
  /** Все проходы: успешные, `failed`, `refused` и `cut` (оборваны остановкой). */
  runs: count,
  failed: Schema.optionalKey(count),
  refused: Schema.optionalKey(count),
  cut: Schema.optionalKey(count),
  duration_ms: Schema.optionalKey(triple),
  response_ms: Schema.optionalKey(triple),
  failed_duration_ms: Schema.optionalKey(triple),
  duration_hist: Schema.optionalKey(Histogram),
  response_hist: Schema.optionalKey(Histogram),
})
export type GroupRow = typeof GroupRow.Type

/**
 * Итоги одной ступени. `planned = sent + unsent_dispatch + unsent_slot` (свой генератор): тик, которому не хватило
 * генератора при свободном слоте, — `unsent_dispatch`; тик, так и не дождавшийся слота, — `unsent_slot`.
 */
/**
 * Чего не хватило генератору на ступени: секунд и худшее значение. `dispatch`, `cpu_quota` — мс; `cpu`, `thread`,
 * `memory` — % занятости; `files`, `ports` — % плана, который не ушёл; `below_plan` — % начатого; `network` — % повторов TCP.
 */
const StageCause = Schema.Struct({ code: text(32), seconds: count, worst: ms })
export type StageCause = typeof StageCause.Type

/** Замер предела условия: `n` вместе с `missed`; у счётчиков `sum` — их значение, `so_far` — с начала прогона. */
const LimitRow = Schema.Struct({
  metric: text(48),
  stat: text(8),
  n: count,
  sum: Schema.optionalKey(Schema.Finite),
  min: Schema.optionalKey(Schema.Finite),
  max: Schema.optionalKey(Schema.Finite),
  last: Schema.optionalKey(Schema.Finite),
  last_at_s: Schema.optionalKey(Schema.Finite),
  so_far: Schema.optionalKey(Schema.Finite),
  /** Неответы: в гистограмме их нет. */
  missed: Schema.optionalKey(count),
  /** Неуспешные итерации: в замер не вошли. */
  left_out: Schema.optionalKey(count),
  value_hist: Schema.optionalKey(Histogram),
})
export type LimitRow = typeof LimitRow.Type

/** Строка условия: названное в нём сочетание и замеры его пределов, сперва `bounds`, затем `limits`. */
const ScopeRow = Schema.Struct({
  condition: text(400),
  workflow: Schema.optionalKey(text(128)),
  operation: Schema.optionalKey(text(128)),
  group: Schema.optionalKey(text(128)),
  labels: Schema.optionalKey(Schema.Record(Schema.String, text(64))),
  requests: count,
  failed: count,
  unsent_slot: Schema.optionalKey(count),
  limits: Schema.optionalKey(Schema.Array(LimitRow).check(Schema.isMaxLength(16))),
})
export type ScopeRow = typeof ScopeRow.Type

/** Условие с `during`: сколько целых отрезков полки в норме; `few` — мало ответов, `excluded` — по вине генератора. */
const TimeShareRow = Schema.Struct({
  condition: text(400),
  slice_s: count,
  slices: count,
  good: count,
  few: count,
  excluded: count,
  /** Начало худшего отрезка от начала ступени и его значение: мс, у условия на одни ошибки — проценты. */
  worst: Schema.optionalKey(Schema.Struct({ t_s: count, value: Schema.Finite })),
  /** У части прогона — сами отрезки: `[номер, хороших, всего, …, значение]`. Склейка их складывает и убирает. */
  part: Schema.optionalKey(
    Schema.Struct({
      targets: Schema.Array(Schema.Finite).check(Schema.isMaxLength(16)),
      cells: Schema.Array(Schema.Array(Schema.Finite).check(Schema.isMaxLength(34))).check(
        Schema.isMaxLength(TIME_SLICES_MAX),
      ),
      excluded: Schema.Array(count).check(Schema.isMaxLength(TIME_SLICES_MAX)),
    }),
  ),
})
export type TimeShareRow = typeof TimeShareRow.Type

const StageSummary = Schema.Struct({
  ...stageFields,
  latency_hist: Schema.optionalKey(Histogram),
  /** Время ответа только неуспешных запросов (та же шкала, что latency_hist); нет при failed == 0. */
  err_latency_hist: Schema.optionalKey(Histogram),
  timing_ms: Schema.optionalKey(TimingMs),
  timing_hist: Schema.optionalKey(TimingHist),
  new_conns: Schema.optionalKey(intBetween(0, 1e15)),
  traffic: Schema.optionalKey(Traffic),
  connections: Schema.optionalKey(Connections),
  bytes_in: Schema.optionalKey(intBetween(0, 1e15)),
  planned: Schema.optionalKey(count),
  unsent_dispatch: Schema.optionalKey(count),
  /** Старты закрытой модели, которым время назначил потолок частоты, а не цель. */
  rate_capped: Schema.optionalKey(count),
  outcomes: Schema.optionalKey(Outcomes),
  /** `false` — ступень не входит в `measured`. */
  measure: Schema.optionalKey(Schema.Boolean),
  /** Отрезок готовой формы расписания: в отчёте все они — одна ступень (`foldShapes`). */
  shape: Schema.optionalKey(text(32)),
  /** Наибольшая частота формы; есть только у ступени, сложенной из отрезков, а не в сводке движка. */
  peak_rps: Schema.optionalKey(Schema.Finite),
  /** Население закрытой модели: по плану в начале и в конце ступени и среднее настоящее. */
  users_start: Schema.optionalKey(count),
  users_end: Schema.optionalKey(count),
  users_avg: Schema.optionalKey(Schema.Finite),
  /** Сценарий со своим расписанием и начало ступени: такие ступени идут рядом с остальными, а не после них. */
  workflow: Schema.optionalKey(text(120)),
  start_s: Schema.optionalKey(Schema.Finite),
  /** Ступень создала команда на ходу. */
  manual: Schema.optionalKey(Schema.Boolean),
  /** Залпы: `spread_ms` — от первого до последнего настоящего старта, наихудший залп. */
  burst: Schema.optionalKey(Schema.Struct({ size: count, count, spread_ms: Schema.Finite, unsent_slot: count })),
  unsent_slot: Schema.optionalKey(count),
  /** Итерации ступени, оборванные через `drain` после расписания. */
  iterations_cut: Schema.optionalKey(count),
  /** Доля плана потерянной машины после потери (`onPartLost: continue`): ставит склейка. */
  unsent_part_lost: Schema.optionalKey(count),
  /** p99 задержки отправки (генератор не успел при свободном слоте) и ожидания слота. */
  dispatch_delay_p99_ms: Schema.optionalKey(ms),
  slot_wait_p99_ms: Schema.optionalKey(ms),
  steps: Schema.optionalKey(Schema.Array(StageStep).check(Schema.isMaxLength(PLAN_OPERATIONS_MAX))),
  groups: Schema.optionalKey(Schema.Array(GroupRow).check(Schema.isMaxLength(64))),
  /** Замеры условий на сценарий, группу, метку и с пределами. */
  scopes: Schema.optionalKey(Schema.Array(ScopeRow).check(Schema.isMaxLength(SCOPE_ROWS_MAX))),
  time_share: Schema.optionalKey(Schema.Array(TimeShareRow).check(Schema.isMaxLength(8))),
  /** Опоздание самого генератора: наибольший p99 планировщика или задержки отправки среди недостоверных секунд ступени. */
  lateness_ms: Schema.optionalKey(ms),
  /** Секунд ступени, из них недостоверных, и итог движка о ступени. */
  seconds: Schema.optionalKey(count),
  invalid_seconds: Schema.optionalKey(count),
  unreliable: Schema.optionalKey(Schema.Boolean),
  causes: Schema.optionalKey(Schema.Array(StageCause).check(Schema.isMaxLength(8))),
  /**
   * Ступень нужной длины (`--adaptive-hold`): как закрылась полка, `duration_s` — её фактическая длина. `pass` — стабильный
   * pass с `min_s`, `fail` — сразу, `unstable` — pass без стабильности к `max_s` («не определено»), `hold_max` — дошла
   * до верхней границы с другим вердиктом, `stopped` — прогон остановлен раньше.
   */
  adaptive_hold: Schema.optionalKey(
    Schema.Struct({
      end: Schema.Literals(["pass", "fail", "not_delivered", "unstable", "hold_max", "stopped"]),
      min_s: Schema.Finite,
      max_s: Schema.Finite,
      /** Почему полка закрылась досрочно как unstable. */
      unstable_reason: Schema.optionalKey(Schema.Literals(["queue_runaway", "live_thrashing"])),
    }),
  ),
})
export type StageSummary = typeof StageSummary.Type

/** Четверть длинного soak-прогона (q1..q4) для обнаружения дрейфа задержки со временем. */
const quarterFields = {
  quarter: Schema.Literals(["q1", "q2", "q3", "q4"]),
  requests: intBetween(0, 1e12),
  failed_rate: share,
  latency_ms: Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite }),
}
const SoakQuarter = Schema.Struct({ ...quarterFields, latency_hist: Schema.optionalKey(Histogram) })
export type SoakQuarter = typeof SoakQuarter.Type

/** p95 по шагам или сценариям: id → мс (или доля разброса). */
const p95Map = Schema.Record(text(120), Schema.Finite).check(Schema.isMaxProperties(PLAN_OPERATIONS_MAX))

/** Повторы `client.retry`: все запросы таких шагов; шаги, которые повторялись, прошли с повтора, исчерпали попытки. */
export const ClientRetry = Schema.Struct({ attempts: count, retried: count, recovered: count, exhausted: count })
export type ClientRetry = typeof ClientRetry.Type

/** Шагов в `failed_at`; остальные — `other`. */
export const FAILED_AT_MAX = 16

/** Время ответа одного шага (операции). */
const operationFields = {
  operation: text(120),
  method: text(16),
  path: text(300),
  requests: intBetween(0, 1e12),
  latency_ms: triple,
}
export const OperationLatency = Schema.Struct({
  ...operationFields,
  latency_hist: Schema.optionalKey(Histogram),
  intended_hist: Schema.optionalKey(Histogram),
  err_latency_hist: Schema.optionalKey(Histogram),
  timing_ms: Schema.optionalKey(TimingMs),
  timing_hist: Schema.optionalKey(TimingHist),
  resent: Schema.optionalKey(Resent),
  /** Запросов, ответ которых пришёл после переходов, и всего переходов. */
  redirects: Schema.optionalKey(Schema.Struct({ responses: count, hops: count })),
  /** Ответов GraphQL с `errors`; `partial` — из них с данными. */
  graphql: Schema.optionalKey(Schema.Struct({ errors: count, partial: count })),
  /** Шаг MCP: исходы вызовов, ошибки JSON-RPC по коду, ответы телом JSON и потоком, сессии старых версий протокола. */
  mcp: Schema.optionalKey(
    Schema.Struct({
      results: count,
      tool_errors: Schema.optionalKey(count),
      errors: Schema.optionalKey(Schema.Record(Schema.String, count)),
      first_notification_ms: Schema.optionalKey(Schema.Struct({ med: Schema.Finite, p95: Schema.Finite })),
      notifications: Schema.optionalKey(count),
      json: Schema.optionalKey(count),
      sse: Schema.optionalKey(count),
      sessions: Schema.optionalKey(count),
      sessions_lost: Schema.optionalKey(count),
      resumed: Schema.optionalKey(count),
    }),
  ),
  /** Обмен шага не по HTTP: сообщения, байты, соединения, коды ответов, счётчики протокола и время команд. */
  wire: Schema.optionalKey(WireSummary),
  grpc: Schema.optionalKey(GrpcSummary),
  /** Байт, вышедших из сжатых ответов; `bytes_in` — сколько их пришло по сети. */
  bytes_decoded: Schema.optionalKey(intBetween(0, 1e15)),
  /** Сжатые ответы по `Content-Encoding`. */
  encodings: Schema.optionalKey(Schema.Record(Schema.String, count)),
  /** Ответы по версии HTTP: `1.1` и `2`. */
  http_versions: Schema.optionalKey(Schema.Record(Schema.String, count)),
  /** Медленные сети: ожидание, которое они добавили (в `latency_ms` его нет), и ответы по именам сетей. */
  network: Schema.optionalKey(
    Schema.Struct({
      delay_ms: Schema.Struct({ med: Schema.Finite, p95: Schema.Finite }),
      profiles: Schema.Record(Schema.String, count),
    }),
  ),
  /** Запросы, которые сценарий оборвал сам (`abort`): они в `requests`, но не во времени и не в ошибках. */
  aborted: Schema.optionalKey(count),
  /** Ответы, которые распаковались не до конца и прощены (`compression.lenient`). */
  decode_partial: Schema.optionalKey(count),
  connection: Schema.optionalKey(OperationConnection),
  // type-shape: bytes of the largest output; present when the workflow sets output limits of its own.
  outputs_max_bytes: Schema.optionalKey(count),
  new_conns: Schema.optionalKey(intBetween(0, 1e15)),
  traffic: Schema.optionalKey(Traffic),
  bytes_in: Schema.optionalKey(intBetween(0, 1e15)),
  stream: Schema.optionalKey(StreamSummary),
  voice: Schema.optionalKey(VoiceSummary),
  client_retry: Schema.optionalKey(ClientRetry),
  checks: Schema.optionalKey(Schema.Array(CheckRow).check(Schema.isMaxLength(CHECK_ROWS_MAX))),
  /** `basic` — без своих гистограмм: перцентили готовыми числами. */
  measure: Schema.optionalKey(Schema.Literals(["full", "basic"])),
})
export type OperationLatency = typeof OperationLatency.Type

/** `code` — причина, если провалился не запрос: `loop_limit`, `condition_failed` и другие. */
const FailedAt = Schema.Array(Schema.Struct({ step: text(128), count, code: Schema.optionalKey(text(32)) })).check(
  Schema.isMaxLength(FAILED_AT_MAX + 1),
)
/** Длительность итераций одного сценария (workflow). */
const WorkflowLatency = Schema.Struct({
  workflow: text(120),
  iterations: intBetween(0, 1e12),
  duration_ms: triple,
  duration_hist: Schema.optionalKey(Histogram),
  outcomes: Schema.optionalKey(Outcomes),
  /** На каком шаге обрывались проваленные итерации: частые первыми, `other` последним. */
  failed_at: Schema.optionalKey(FailedAt),
  /** Длительность только тех итераций, что прошли все шаги. */
  completed_ms: Schema.optionalKey(triple),
  completed_hist: Schema.optionalKey(Histogram),
  /** Пользователи закрытой модели, которые ушли и не вернулись. */
  users_lost: Schema.optionalKey(intBetween(0, 1e6)),
  /** Итерации дольше темпа (`pace`): следующая началась сразу. */
  pace_missed: Schema.optionalKey(count),
  /** Сценарий с `after`: когда начался или почему нет. */
  started_at_s: Schema.optionalKey(Schema.Finite),
  not_started: Schema.optionalKey(Schema.Literals(["after_timeout", "after_dropped", "stopped"])),
  /** Память пользователей: `started` — итерации новых посетителей, `returned` — продолженных. */
  users: Schema.optionalKey(
    Schema.Struct({
      mode: Schema.Literals(["new", "persistent"]),
      keep: Schema.Array(text(32)).check(Schema.isMaxLength(3)),
      started: count,
      returned: count,
      state_bytes_max: count,
    }),
  ),
  /** Подготовка пользователей: её запросов нет ни в ступенях, ни в SLO. `all_lost` — выбыли все, прогон остановлен. */
  user_setup: Schema.optionalKey(
    Schema.Struct({
      runs: count,
      failed: count,
      users_lost: count,
      all_lost: Schema.optionalKey(Schema.Boolean),
      renewed: count,
      duration_ms: triple,
      duration_hist: Schema.optionalKey(Histogram),
      requests: count,
      failed_requests: count,
      failed_at: Schema.optionalKey(FailedAt),
    }),
  ),
  /** `missed` — с кем не успели проститься до конца прогона. */
  user_teardown: Schema.optionalKey(Schema.Struct({ runs: count, failed: count, missed: count })),
})
export type WorkflowLatency = typeof WorkflowLatency.Type

/**
 * Итог без ступеней с `measure: false` (разогрев); есть, только когда такие ступени были. Остальные поля сводки считают
 * весь прогон. Запрос принадлежит ступени, в которой по плану началась его итерация.
 */
const Measured = Schema.Struct({
  seconds: Schema.Finite,
  requests: count,
  failed_rate: share,
  rps_actual: Schema.Finite,
  latency_ms: latency,
  latency_hist: Schema.optionalKey(Histogram),
  operations: Schema.optionalKey(Schema.Array(OperationLatency).check(Schema.isMaxLength(PLAN_OPERATIONS_MAX))),
  workflows: Schema.optionalKey(Schema.Array(WorkflowLatency).check(Schema.isMaxLength(64))),
  excluded: Schema.Struct({
    stages: Schema.Array(text(64)).check(Schema.isMaxLength(64)),
    seconds: Schema.Finite,
    requests: count,
  }),
})
export type Measured = typeof Measured.Type

/** Шаги с `measure: off`: в итогах прогона их нет, ошибки видны здесь. */
export const UNMEASURED_STEPS_MAX = 64
const UnmeasuredStep = Schema.Struct({
  step: text(128),
  workflow: text(120),
  requests: count,
  failed: count,
  reasons: Schema.optionalKey(Schema.Record(text(64), count).check(Schema.isMaxProperties(4))),
})
export type UnmeasuredStep = typeof UnmeasuredStep.Type

/** Время метрики заголовка Server-Timing у ответов шага; до восьми имён на шаг. */
const ServerTiming = Schema.Struct({
  step: text(120),
  name: text(32),
  n: count,
  med_ms: ms,
  p95_ms: ms,
  p99_ms: ms,
  hist: Schema.optionalKey(Histogram),
})
export type ServerTiming = typeof ServerTiming.Type
/** Ответ номер `hop` цепочки переходов; `kind: auth` — вызов входа, после которого запрос повторён. */
const HopRow = Schema.Struct({
  step: text(120),
  hop: count,
  kind: Schema.optionalKey(text(16)),
  requests: count,
  statuses: Schema.optionalKey(Schema.Record(text(16), count).check(Schema.isMaxProperties(600))),
  med_ms: ms,
  p95_ms: ms,
  p99_ms: ms,
  hist: Schema.optionalKey(Histogram),
})
export type HopRow = typeof HopRow.Type
/** Строк `server_timing` и `hops` в сводке, у каждого списка свой предел. */
export const EXTRA_ROWS_MAX = 64

/** Что движок убрал, чтобы сводка поместилась в предел: `level` — что осталось (scale гистограммы или число строк). */
const Reduced = Schema.Struct({ what: text(32), level: Schema.Int, was: Schema.optionalKey(count) })
export type Reduced = typeof Reduced.Type

/** Прогон прошёл, но чего-то не проверил; вердикт и код выхода предупреждения не меняют. Порядок — порядок строк. */
export const RUN_WARNING_CODES = [
  "no_iterations",
  "step_never_ran",
  "requests_identical",
  "check_never_passed",
  "certificate_expires",
  "through_proxy",
  "clock_skew",
  "header_ignored",
  "charset_unknown",
  "answers_abandoned",
  "labels_folded",
  "helper_busy",
  "helper_failed",
  "machines_shared",
] as const
export const RUN_WARNINGS_MAX = 32
const RunWarning = Schema.Struct({
  code: Schema.Literals(RUN_WARNING_CODES),
  workflow: Schema.optionalKey(text(128)),
  step: Schema.optionalKey(text(128)),
  count: Schema.optionalKey(count),
})
export type RunWarning = typeof RunWarning.Type

/**
 * Разброс p95 между сравнимыми прошлыми прогонами (тот же ключ, адрес, LOAD/ и расписание, без
 * обрыва и остановки по SLO): (max − min) / медиана, в целом, по шагам и по сценариям. Ставит Worker,
 * когда таких прогонов хотя бы три; гейт CLI расширяет на него допустимое ухудшение.
 */
const Noise = Schema.Struct({
  runs: intBetween(3, 100),
  p95: Schema.Finite,
  operations: p95Map,
  workflows: p95Map,
  /** Разброс остальных показателей ворот, по имени `latency.p99:checkout` (shared/analysis/regression.ts). */
  items: Schema.optionalKey(
    Schema.Record(text(160), Schema.Finite).check(Schema.isMaxProperties(2 * PLAN_OPERATIONS_MAX + 8)),
  ),
  /** Разброс p95 первого текста, TPOT, ответа WebSocket и паузы хода (run-comparison). */
  first_text: Schema.optionalKey(Schema.Finite),
  tpot: Schema.optionalKey(Schema.Finite),
  reply: Schema.optionalKey(Schema.Finite),
  turn: Schema.optionalKey(Schema.Finite),
})

/** Output шага больше предела (`stepOutputMaxBytes` движка), в байтах UTF-8 его JSON: шаг из-за него провалился. */
const OutputLimit = Schema.Struct({
  step: text(128),
  output: text(64),
  bytes: intBetween(0, 1e12),
  limit: intBetween(0, 1e12),
})
export type OutputLimit = typeof OutputLimit.Type

/** Текст ошибки сервера или проваленной проверки: без секретов, числа и номера заменены на `*`. */
export const ERROR_TEXTS_MAX = 5
export const FailureText = Schema.Struct({
  reason: text(32),
  text: text(200),
  count: intBetween(1, 1e12),
})
export type FailureText = typeof FailureText.Type

/** Неуспешные запросы одного шага (операции) по причинам: точный код, check, timeout, no_response. */
const StepFailures = Schema.Struct({
  operation: text(120),
  method: text(16),
  path: text(300),
  requests: intBetween(0, 1e12),
  failed: intBetween(0, 1e12),
  // Самые длинные — коды GraphQL и SOAP: `graphql:PERSISTED_QUERY_NOT_FOUND`.
  reasons: Schema.Record(text(64), intBetween(0, 1e12)).check(Schema.isMaxProperties(32)),
  /** Строк больше предела — остальные видны как разность с `failed`. */
  transport: Schema.optionalKey(Schema.Array(TransportFailure).check(Schema.isMaxLength(MAX_TRANSPORT_ROWS))),
  /** Самый большой output шага, не влезший в предел. */
  output_limit: Schema.optionalKey(OutputLimit),
  /** Самые частые тексты ошибок (`errorText`); `texts_other` — ответы с остальными текстами. */
  texts: Schema.optionalKey(Schema.Array(FailureText).check(Schema.isMaxLength(ERROR_TEXTS_MAX))),
  texts_other: Schema.optionalKey(intBetween(0, 1e12)),
})
export type StepFailures = typeof StepFailures.Type

/**
 * Ответы шага, которые отдал кеш, по источнику: cloudflare, vercel, cache_status, x_cache, age. `hits: 0` — признаки
 * кеша в ответах были, попаданий нет; у шага без признаков кеша строки нет.
 */
const StepCacheHits = Schema.Struct({
  operation: text(120),
  method: text(16),
  path: text(300),
  requests: intBetween(0, 1e12),
  hits: intBetween(0, 1e12),
  sources: Schema.Record(text(16), intBetween(0, 1e12)).check(Schema.isMaxProperties(8)),
})
export type StepCacheHits = typeof StepCacheHits.Type

/** Обрыв прогона на генераторе: код выхода генератора и его последняя ошибка (ставит Worker). */
const GeneratorAbort = Schema.Struct({
  exit_code: intBetween(1, 255),
  reason: Schema.optionalKey(text(300)),
})

/**
 * Прогон сам остановился по SLO: ступень и что нарушено (генератор). Строка нарушения — метка
 * условия клиента (до 400 символов) с пояснением генератора, поэтому предел 600.
 */
const SloStop = Schema.Struct({
  stage_id: Schema.optionalKey(text(64)),
  breached: Schema.Array(text(600)).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
})

/**
 * Прогон сам остановился, потому что измерять было нечего (генератор): `no_response` — VU десять
 * раз подряд не получил HTTP-ответа; `certificate` — цель предъявила не свой сертификат или её имя
 * разрешилось в частный адрес. На деньги не влияет: прогон платит минуты машины.
 */
/** Прогон остановил или пометил (`mark`) сам сценарий действием `stop`; `count` — сколько раз оно сработало. */
const ScenarioStop = Schema.Struct({
  workflow: text(128),
  step: text(128),
  action: text(128),
  mode: Schema.Literals(["graceful", "now", "mark"]),
  verdict: Schema.Literals(["fail", "inconclusive"]),
  reason: text(400),
  count: intBetween(0, 1e12),
  at_s: Schema.Finite,
})
const TargetStop = Schema.Struct({
  reason: Schema.Literals(["no_response", "certificate", "not_ready"]),
  /** `not_ready`: какая служба не поднялась и что ответила. */
  detail: Schema.optionalKey(text(1024)),
})
/**
 * Прогон остановил сам генератор: `generator_overloaded` — не хватило своих ресурсов (`cause` — код из `causes` ступени),
 * `proxy` — не отвечал прокси, через который он ходит к цели (`cause` — код из `transport`, например `proxy_unreachable`).
 * `from_s` и `seconds` — с какой секунды и сколько подряд.
 */
const GeneratorStop = Schema.Struct({
  reason: Schema.Literals(["generator_overloaded", "proxy"]),
  cause: text(32),
  from_s: count,
  seconds: count,
})

/** Устойчивая кросс-региональная атрибуция деградации (online-run-diagnostics). */
const Attribution = Schema.Struct({
  scope: Schema.Literals(["origin", "region"]),
  region: Schema.optionalKey(text(64)),
  delta_p95_ms: Schema.Finite,
})

/** Снимок прогона, с которым сравнивается этот («было → стало»); ставит Worker. */
export const PreviousRun = Schema.Struct({
  run_id: text(64),
  created_at: text(40),
  explicit: Schema.Boolean,
  /** Сравнение с закреплённой базой ключа на этот адрес (`POST /runs/:id/baseline`). */
  pinned: Schema.optionalKey(Schema.Boolean),
  same_scenario: Schema.Boolean,
  /** Сборка движка базы («blood 0.4.0»); нет — сводка из времени до паспорта прогона. */
  engine: Schema.optionalKey(text(128)),
  /** Числа базы — без разогрева (`measured`). */
  measured: Schema.optionalKey(Schema.Boolean),
  same_schedule: Schema.Boolean,
  /** База шла из другого региона генератора (её выбрал клиент): задержку сравнивать нельзя. */
  other_region: Schema.optionalKey(text(64)),
  /** Паузы базы были изменены (`--pauses`). */
  pause_factor: Schema.optionalKey(Schema.Finite),
  /** Значения `$vars` прогона. */
  variables: Schema.optionalKey(Schema.Record(text(40), text(1024)).check(Schema.isMaxProperties(64))),
  environment: Schema.optionalKey(text(40)),
  /** Пробные возможности, на которые согласился автор. */
  preview: Schema.optionalKey(Schema.Array(text(80)).check(Schema.isMaxLength(20))),
  rps_actual: Schema.Finite,
  failed_rate: share,
  latency_ms: Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite }),
  held_rps: Schema.optionalKey(Schema.Finite),
  /** held_rps базы — нижняя граница поиска (ни одна ступень не провалилась): в процентах не сравнивается. */
  held_lower_bound: Schema.optionalKey(Schema.Boolean),
  /** p95 базы по шагам и по сценариям, для сравнения каждого из них. */
  operations_p95: Schema.optionalKey(p95Map),
  workflows_p95: Schema.optionalKey(p95Map),
  groups_p95: Schema.optionalKey(Schema.Record(text(800), Schema.Finite).check(Schema.isMaxProperties(64))),
  /** p99 базы там же и её итераций в секунду — для правил `gate.regression`. */
  operations_p99: Schema.optionalKey(p95Map),
  workflows_p99: Schema.optionalKey(p95Map),
  iterations_rate: Schema.optionalKey(Schema.Finite),
  /** Гистограмма времени ответа базы, ужатая до scale 4. */
  latency_hist: Schema.optionalKey(Histogram),
  /** Средний размер ответа базы по операциям, байт. */
  operations_avg_bytes: Schema.optionalKey(
    Schema.Record(text(120), Schema.Finite).check(Schema.isMaxProperties(PLAN_OPERATIONS_MAX)),
  ),
  // Дальше — данные базы для выводов между прогонами (run-comparison, shared/analysis/views/diff.ts).
  /** Почему база не сравнима (`comparableReason`): у явной и закреплённой базы предикат обходится, причины — здесь. */
  reasons: Schema.optionalKey(Schema.Array(text(32)).check(Schema.isMaxLength(16))),
  /** Правило выбора адреса у базы; нет — у цели был один адрес или движок правила не сообщал. */
  dns_select: Schema.optionalKey(text(16)),
  /** Ответов базы всего и по операциям: правила задержки молчат при меньше 73 ответах. */
  requests: Schema.optionalKey(intBetween(0, 1e12)),
  operations_requests: Schema.optionalKey(
    Schema.Record(text(120), intBetween(0, 1e12)).check(Schema.isMaxProperties(PLAN_OPERATIONS_MAX)),
  ),
  /** Неуспешных запросов базы по операциям (только с ошибками). */
  operations_failed: Schema.optionalKey(
    Schema.Record(text(120), intBetween(0, 1e12)).check(Schema.isMaxProperties(PLAN_OPERATIONS_MAX)),
  ),
  /** Причины ошибок базы по операциям — все, как в `failures` (до 32): обрезанная причина стала бы «новой». */
  failure_reasons: Schema.optionalKey(
    Schema.Record(text(120), Schema.Record(text(32), intBetween(0, 1e12)).check(Schema.isMaxProperties(32))).check(
      Schema.isMaxProperties(PLAN_OPERATIONS_MAX),
    ),
  ),
  /** Доля ответов кэша базы по операциям. */
  cache_share: Schema.optionalKey(Schema.Record(text(120), share).check(Schema.isMaxProperties(PLAN_OPERATIONS_MAX))),
  /** Версия смысла фаз у базы; нет — `wait` начинался до отправки тела. */
  timing_version: Schema.optionalKey(intBetween(1, 100)),
  /** p95 фаз запроса базы, мс. */
  timing_p95: Schema.optionalKey(
    Schema.Struct({ dial: Schema.optionalKey(Schema.Finite), wait: Schema.Finite, receive: Schema.Finite }),
  ),
  /** Выдержанные удержания базы (здоровые ступени с постоянной частотой), до 20: частота, ответы, p95, гистограмма (scale 3). */
  stages: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        rate: Schema.Finite,
        requests: intBetween(0, 1e12),
        p95: Schema.Finite,
        latency_hist: Schema.optionalKey(Histogram),
      }),
    ).check(Schema.isMaxLength(20)),
  ),
  /** База — лестница или поиск: её числа целиком включают ступени перегрузки. */
  stepped: Schema.optionalKey(Schema.Literal(true)),
  /** Итераций базы по сценариям: минимум выборки для сравнения их p95. */
  workflows_iterations: Schema.optionalKey(
    Schema.Record(text(120), intBetween(0, 1e12)).check(Schema.isMaxProperties(PLAN_OPERATIONS_MAX)),
  ),
  /** Первая частота, на которой база сорвалась (`search.first_fail`, ступень лестницы или остановки по SLO): верх интервала предела. */
  limit_fail_rps: Schema.optionalKey(Schema.Finite),
  /** Точность поиска базы (доля). */
  search_precision: Schema.optionalKey(share),
  /** Потоки базы: первый текст (или событие), TPOT, `finish`. */
  stream: Schema.optionalKey(
    Schema.Struct({
      requests: intBetween(0, 1e12),
      first_text_ms: triple,
      /** У базы не было первого текста, взято первое событие: с первым текстом прогона это разные метрики. */
      first_event: Schema.optionalKey(Schema.Literal(true)),
      /** Первое событие базы, у которой был и первый текст. */
      first_event_ms: Schema.optionalKey(triple),
      first_text_hist: Schema.optionalKey(Histogram),
      tpot_ms: Schema.optionalKey(triple),
      tpot_streams: Schema.optionalKey(intBetween(0, 1e12)),
      tpot_hist: Schema.optionalKey(Histogram),
      finish: Schema.optionalKey(Schema.Record(text(32), intBetween(0, 1e15)).check(Schema.isMaxProperties(16))),
    }),
  ),
  /** Ответы WebSocket базы. */
  websocket: Schema.optionalKey(Schema.Struct({ messages: intBetween(0, 1e15), reply_ms: triple })),
  /** Голосовые ходы базы. */
  voice: Schema.optionalKey(
    Schema.Struct({
      turns: intBetween(0, 1e15),
      no_audio: intBetween(0, 1e15),
      timeout: intBetween(0, 1e15),
      turn_ms: triple,
      turn_hist: Schema.optionalKey(Histogram),
    }),
  ),
  /** Чем база отличалась по спеке: теги (`key=value` парами, остальные — разницей множеств), часы между стартами. */
  differs: Schema.optionalKey(
    Schema.Struct({
      tags: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({ key: text(64), base: Schema.optionalKey(text(64)), run: Schema.optionalKey(text(64)) }),
        ).check(Schema.isMaxLength(10)),
      ),
      hours_apart: Schema.optionalKey(Schema.Finite),
    }),
  ),
})

/**
 * Строка таблицы регионов прогона из нескольких генераторов (ставит Worker при склейке сводок):
 * вес и доля региона в плане и собственные показатели его машины. `lost` — машина результата не
 * прислала, её показателей в общей сводке нет.
 */
const RegionResult = Schema.Struct({
  region: text(16),
  weight: intBetween(1, 100),
  share: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  requests: Schema.optionalKey(intBetween(0, 1e12)),
  failed_rate: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  rps_actual: Schema.optionalKey(Schema.Finite),
  latency_ms: Schema.optionalKey(Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite })),
  lost: Schema.optionalKey(Schema.Literal(true)),
  /** Что потерянная машина успела прислать кадрами хода до `until_s`; в общий итог и в SLO не входит. */
  partial: Schema.optionalKey(
    Schema.Struct({
      until_s: Schema.Finite,
      requests: count,
      failed: count,
      latency_ms: triple,
      stages: Schema.Array(Schema.Struct({ id: text(128), requests: count, failed: count })).check(
        Schema.isMaxLength(64),
      ),
    }),
  ),
})
export type RegionResult = typeof RegionResult.Type

/** Узлы сценария с нулями не пишутся; больше строк движок не шлёт. */
export const MAX_FLOW_NODES = 256
/** Что было с циклом или блоком программы: имена — `workflowId` и `stepId` документа. */
/** Точка сбора: партии, набранные целиком и отпущенные по сроку или в конце, их размер, ожидание и разброс худшей. */
const GatherPoint = Schema.Struct({
  workflow: text(128),
  step: text(260),
  full: count,
  partial: count,
  size_min: count,
  size_max: count,
  wait_ms: triple,
  spread_ms: Schema.Finite,
})
const FlowNode = Schema.Struct({
  workflow: text(128),
  step: text(128),
  /** Узел пропущен: его `when` ложно. */
  skipped: Schema.optionalKey(intBetween(0, 1e12)),
  /** Повторов блока и блоков, которым повтор помог. */
  retried: Schema.optionalKey(intBetween(0, 1e12)),
  recovered: Schema.optionalKey(intBetween(0, 1e12)),
  /** Начато проходов цикла. */
  passes: Schema.optionalKey(intBetween(0, 1e12)),
  /** Циклы, которые кончил предел (`maxTimes`, `maxDuration`), а не условие. */
  limit: Schema.optionalKey(intBetween(0, 1e12)),
  /** Проходы, которые не успели к своему `pace`. */
  pace_missed: Schema.optionalKey(intBetween(0, 1e12)),
  /** Проходы спутника, чей срок пришёлся на прошлый проход. */
  missed: Schema.optionalKey(intBetween(0, 1e12)),
  /** Проходов узла с `maxTotal` и сколько их разрешено. */
  executed: Schema.optionalKey(intBetween(0, 1e12)),
  allowed: Schema.optionalKey(intBetween(0, 1e12)),
  /** Заходов шага с `simulate` и сколько из них провалено. */
  simulated: Schema.optionalKey(intBetween(0, 1e12)),
  simulated_failed: Schema.optionalKey(intBetween(0, 1e12)),
})

/** Меток на ряд и разрезаемых шагов и метрик на прогон. */
export const LABEL_NAMES_MAX = 4
export const LABEL_SETS_MAX = 128
export const LABEL_ROWS_MAX = 64
/** Значение — до 64 байт; у замены управляющих знаков длина та же. */
const LABEL_VALUE_CHARS = 64

const MetricCell = Schema.Struct({
  count,
  /** Значения не того вида: не число, у `rate` — не `true`/`false`. */
  invalid: Schema.optionalKey(count),
  sum: Schema.optionalKey(Schema.Finite),
  min: Schema.optionalKey(Schema.Finite),
  max: Schema.optionalKey(Schema.Finite),
  last: Schema.optionalKey(Schema.Finite),
  last_at_s: Schema.optionalKey(ms),
  true: Schema.optionalKey(count),
  p50: Schema.optionalKey(Schema.Finite),
  p95: Schema.optionalKey(Schema.Finite),
  p99: Schema.optionalKey(Schema.Finite),
  /** Тысячные доли значения: корзины те же, что у времени. */
  hist: Schema.optionalKey(Histogram),
})
export type MetricCell = typeof MetricCell.Type

const labelTotals = {
  requests: count,
  failed: count,
  p50_ms: ms,
  p95_ms: ms,
  p99_ms: ms,
  max_ms: ms,
  hist: Schema.optionalKey(Histogram),
  /** Строка своей метрики: `requests` — записи, времени нет. */
  value: Schema.optionalKey(MetricCell),
}
const labelValues = Schema.Array(text(LABEL_VALUE_CHARS)).check(Schema.isMaxLength(LABEL_NAMES_MAX))
/** `pinned` — все значения объявлены в `labelValues`: хеш остальных сочетаний строку не вытесняет. */
const LabelRow = Schema.Struct({ v: labelValues, pinned: Schema.optionalKey(Schema.Literal(true)), ...labelTotals })

/** Своя метрика прогона (`metrics.custom`): поля — по виду. */
const CustomMetric = Schema.Struct({
  name: text(32),
  kind: metricKindSchema,
  unit: Schema.optionalKey(text(16)),
  value: MetricCell,
  stages: Schema.optionalKey(
    Schema.Array(Schema.Struct({ stage: text(64), value: MetricCell })).check(Schema.isMaxLength(STAGES_MAX)),
  ),
})
export type CustomMetric = typeof CustomMetric.Type

/** Запросы шага по сочетаниям меток. `folded.values` — оценка (±13 %), `cut` и `marks` нужны для склейки частей. */
export const LabelSet = Schema.Struct({
  of: text(128),
  kind: Schema.Literals(["step", "metric"]),
  names: Schema.Array(text(32)).check(Schema.isMaxLength(LABEL_NAMES_MAX)),
  limit: intBetween(0, LABEL_ROWS_MAX),
  rows: Schema.Array(LabelRow).check(Schema.isMaxLength(LABEL_ROWS_MAX)),
  other: Schema.optionalKey(Schema.Struct(labelTotals)),
  folded: Schema.optionalKey(
    Schema.Struct({
      values: count,
      examples: Schema.optionalKey(Schema.Array(labelValues).check(Schema.isMaxLength(3))),
      cut: Schema.optionalKey(text(16)),
      marks: text(64),
    }),
  ),
})
export type LabelSet = typeof LabelSet.Type

const RoleResult = {
  ok: Schema.Boolean,
  step: Schema.optionalKey(text(128)),
  status: Schema.optionalKey(intBetween(0, 999)),
  output_limit: Schema.optionalKey(OutputLimit),
}
/** `required: false` — провал снял только её сценарии. */
const RoleResults = Schema.Array(
  Schema.Struct({
    ...RoleResult,
    workflow: text(128),
    outcome: Schema.Literals(["ok", "failed", "skipped", "timeout"]),
    duration_ms: Schema.optionalKey(Schema.Finite),
    required: Schema.optionalKey(Schema.Boolean),
  }),
).check(Schema.isMaxLength(16))

/** `complete` — в файле есть всё до конца прогона. */
const detailFile = {
  path: Schema.optionalKey(text(4096)),
  bytes: count,
  sha256: Schema.optionalKey(text(64)),
  rows: count,
  complete: Schema.Boolean,
}

/** Поля, общие для прежней сводки и `summary/2`. */
const summaryFields = {
  /** Рядом на той же машине шёл другой прогон (`--allow-parallel`): цифры могли испортить друг друга. */
  parallel_run: Schema.optionalKey(Schema.Boolean),
  /** Прогон на своих машинах с каналом без шифрования (`--plaintext`). */
  channel: Schema.optionalKey(Schema.Literal("plaintext")),
  /** Во сколько раз изменены паузы сценария (`--pauses`); нет поля — как написаны. */
  pause_factor: Schema.optionalKey(Schema.Finite),
  /** Значения `$vars` прогона. */
  variables: Schema.optionalKey(Schema.Record(text(40), text(1024)).check(Schema.isMaxProperties(64))),
  environment: Schema.optionalKey(text(40)),
  /** Пробные возможности, на которые согласился автор. */
  preview: Schema.optionalKey(Schema.Array(text(80)).check(Schema.isMaxLength(20))),
  requests: intBetween(0, 1e12),
  failed_rate: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  rps_actual: Schema.Finite,
  duration_s: Schema.Finite,
  latency_ms: latency,
  /** Версия смысла фаз: со второй `wait` начинается после последнего байта запроса. */
  timing_version: Schema.optionalKey(intBetween(1, 100)),
  timing_ms: Schema.optionalKey(TimingMs),
  timing_hist: Schema.optionalKey(TimingHist),
  resent: Schema.optionalKey(Resent),
  new_conns: Schema.optionalKey(intBetween(0, 1e15)),
  /** Есть, только если у имени цели больше одного адреса: куда ушла нагрузка и по какому правилу (`dns.select`). */
  addresses: Schema.optionalKey(Schema.Array(AddressLoad).check(Schema.isMaxLength(MAX_ADDRESS_ROWS))),
  dns_select: Schema.optionalKey(text(16)),
  /** Соединения по семьям адресов; есть у прогона с `dns.family` или с IPv6. */
  families: Schema.optionalKey(Schema.Struct({ v4: intBetween(0, 1e15), v6: intBetween(0, 1e15) })),
  /** Вопросы CORS: `sent` — их строки в `auxiliary`, `cached` — разрешение ещё действовало, `refused` — отказы. */
  preflights: Schema.optionalKey(
    Schema.Struct({ sent: intBetween(0, 1e12), cached: intBetween(0, 1e12), refused: intBetween(0, 1e12) }),
  ),
  /** Кеш браузера: ответы без сети (не запросы), ответы `304`, сохранённые и вытесненные пределом. */
  browser_cache: Schema.optionalKey(
    Schema.Struct({
      hits: intBetween(0, 1e12),
      revalidated: intBetween(0, 1e12),
      stored: intBetween(0, 1e12),
      evicted: intBetween(0, 1e12),
    }),
  ),
  /** Ресурсы страниц: загружены удачно и пропущены (чужой хост, фильтр шага, предел страницы). */
  resources: Schema.optionalKey(
    Schema.Struct({
      loaded: intBetween(0, 1e12),
      skipped: Schema.Struct({
        foreign: intBetween(0, 1e12),
        filtered: intBetween(0, 1e12),
        over_limit: intBetween(0, 1e12),
      }),
    }),
  ),
  /** Подмены адреса из плана (`hosts`, `--resolve`). */
  overrides: Schema.optionalKey(Schema.Array(AddressOverride).check(Schema.isMaxLength(32))),
  /** Есть у прогона с `dns.ttl` или `dns.warmup`. */
  dns: Schema.optionalKey(Schema.Array(NameLookups).check(Schema.isMaxLength(16))),
  /** Порты машины генератора, когда соединения открываются без конца: занято самое большее разом и сколько их есть. */
  ports: Schema.optionalKey(Schema.Struct({ in_use_max: intBetween(0, 1e9), limit: intBetween(1, 1e9) })),
  /** Память под тела ответов, байт: предел и занятое самое большее; сколько чтение ждало места и сколько ответов ждало. */
  response_memory: Schema.optionalKey(
    Schema.Struct({
      limit: intBetween(1, 1e15),
      peak: intBetween(0, 1e15),
      paused_ms: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      paused_reads: count,
    }),
  ),
  tls_connections: Schema.optionalKey(Schema.Array(TlsConnections).check(Schema.isMaxLength(MAX_TLS_ROWS))),
  tls_handshakes: Schema.optionalKey(TlsHandshakes),
  certificates: Schema.optionalKey(Schema.Array(Certificate).check(Schema.isMaxLength(MAX_CERTIFICATES))),
  generator_errors: Schema.optionalKey(Schema.Array(GeneratorError).check(Schema.isMaxLength(8))),
  /** Прокси перед целями: первые по числу запросов, остальные — строкой `other`. */
  proxies: Schema.optionalKey(
    Schema.Array(Schema.Struct({ proxy: text(300), requests: count, failed: count })).check(Schema.isMaxLength(17)),
  ),
  traffic: Schema.optionalKey(Traffic),
  connections: Schema.optionalKey(Connections),
  pools: Schema.optionalKey(Schema.Array(PoolRow).check(Schema.isMaxLength(64))),
  bytes_in: Schema.optionalKey(intBetween(0, 1e15)),
  statuses: Schema.Record(text(16), intBetween(0, 1e12)).check(Schema.isMaxProperties(16)),
  business_operations: Schema.optionalKey(intBetween(0, 1e12)),
  response_check_passed: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  target_stop: Schema.optionalKey(TargetStop),
  generator_stop: Schema.optionalKey(GeneratorStop),
  scenario_stop: Schema.optionalKey(ScenarioStop),
  /** Только у прогона из нескольких генераторов; из тела генератора не берётся. */
  regions: Schema.optionalKey(Schema.Array(RegionResult).check(Schema.isMaxLength(MAX_REGIONS))),
  stream: Schema.optionalKey(StreamSummary),
  websocket: Schema.optionalKey(WebsocketSummary),
  media: Schema.optionalKey(MediaSummary),
  voice: Schema.optionalKey(VoiceSummary),
  failures: Schema.optionalKey(Schema.Array(StepFailures).check(Schema.isMaxLength(PLAN_OPERATIONS_MAX))),
  cache_hits: Schema.optionalKey(Schema.Array(StepCacheHits).check(Schema.isMaxLength(64))),
  workflows: Schema.optionalKey(Schema.Array(WorkflowLatency).check(Schema.isMaxLength(64))),
  noise: Schema.optionalKey(Noise),
  generator_abort: Schema.optionalKey(GeneratorAbort),
  slo_stop: Schema.optionalKey(SloStop),
  /** Нарушения условий `severity: warn` в окнах, по первому на условие. */
  slo_warned: Schema.optionalKey(Schema.Array(text(600)).check(Schema.isMaxLength(8))),
  /** Отрезки времени, где у условия было меньше `minSamples` запросов: они прогон не судили. */
  slo_skipped_windows: Schema.optionalKey(count),
  /** Итерации, которых не дождались после расписания (`drain`). */
  iterations_cut: Schema.optionalKey(count),
  previous: Schema.optionalKey(PreviousRun),
  /** Итог setup и teardown (без outputs) и фоновые workflow: их запросы не входят в показатели нагрузки. */
  setup: Schema.optionalKey(Schema.Struct(RoleResult)),
  /** Несколько подготовок и уборок, в порядке плана. */
  setups: Schema.optionalKey(RoleResults),
  teardowns: Schema.optionalKey(RoleResults),
  /** Команды, которые меняли нагрузку на ходу: пороги такого прогона не судят, и базой он не бывает. */
  control: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        at_s: Schema.Finite,
        command: Schema.Literals(CONTROL_COMMANDS),
        /** Итераций в секунду; у закрытой модели — людей. */
        rate: Schema.optionalKey(Schema.Finite),
      }),
    ).check(Schema.isMaxLength(CONTROLS_MAX)),
  ),
  /** Сценарии, которых не было: не прошла их необязательная подготовка. */
  workflows_dropped: Schema.optionalKey(
    Schema.Array(Schema.Struct({ workflow: text(128), reason: text(600) })).check(Schema.isMaxLength(64)),
  ),
  /** `--no-setup`: данные нагрузки приготовил другой прогон. */
  setup_reused: Schema.optionalKey(Schema.Boolean),
  teardown: Schema.optionalKey(Schema.Struct(RoleResult)),
  /** Все итерации фоновых workflow. */
  background_iterations: Schema.optionalKey(intBetween(0, 1e12)),
  /** Наибольшее число участников комнат в полёте (load-rooms). */
  room_members_max: Schema.optionalKey(intBetween(0, 1e9)),
  background: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        workflow: text(128),
        iterations: intBetween(0, 1e12),
        requests: intBetween(0, 1e12),
        failed_rate: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
        latency_ms: Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite }),
      }),
    ).check(Schema.isMaxLength(8)),
  ),
}

/** Точка таймлайна: интервал `seconds` с секунды `t_s` от начала нагрузки (до 300 точек на прогон). */
const TimelinePoint = Schema.Struct({
  t_s: ms,
  seconds: ms,
  sent: count,
  failed: count,
  rps: ms,
  med_ms: ms,
  p99_ms: ms,
  in_flight: count,
  /** Среднее по времени число нагрузочных итераций в полёте за интервал (без background). */
  in_flight_avg: Schema.optionalKey(ms),
  /** Наибольшее число открытых соединений. */
  open_conns: Schema.optionalKey(count),
  more: Schema.optionalKey(TimelineMore),
  dispatch_delay_p99_ms: Schema.optionalKey(ms),
  slot_wait_p99_ms: Schema.optionalKey(ms),
  invalid_seconds: Schema.optionalKey(count),
  /** Открытых соединений MQTT, наибольшее в точке. */
  mqtt_open: Schema.optionalKey(count),
  /** Компактная гистограмма времени ответа интервала (µs): склейка таймлайна считает med/p99 из суммы. */
  latency_hist: Schema.optionalKey(Histogram),
  /** Ряды (`live-series`): итерации всех не фоновых workflow и по `timeline_series` — итерации, запросы, ошибки, p95. */
  tx_total: Schema.optionalKey(count),
  tx: Schema.optionalKey(Schema.Array(count).check(Schema.isMaxLength(SERIES_WORKFLOWS_MAX))),
  op_sent: Schema.optionalKey(Schema.Array(count).check(Schema.isMaxLength(SERIES_OPERATIONS_MAX))),
  op_failed: Schema.optionalKey(Schema.Array(count).check(Schema.isMaxLength(SERIES_OPERATIONS_MAX))),
  op_p95_ms: Schema.optionalKey(Schema.Array(ms).check(Schema.isMaxLength(SERIES_OPERATIONS_MAX))),
  /** Ряды игры (`game-series`): комнаты и участники в игре, ходы, сообщения, p95 ответа на ход — общий и по `moves`. */
  rooms: Schema.optionalKey(count),
  players: Schema.optionalKey(count),
  moves_sent: Schema.optionalKey(count),
  messages: Schema.optionalKey(count),
  reply_p95_ms: Schema.optionalKey(ms),
  move_p95_ms: Schema.optionalKey(Schema.Array(ms).check(Schema.isMaxLength(SERIES_MOVES_MAX))),
  /** Провалы проверок из `timeline_series.checks`. */
  check_failed: Schema.optionalKey(Schema.Array(count).check(Schema.isMaxLength(SERIES_CHECKS_MAX))),
  /** Записи и их сумма у метрик `timeline_series.metrics`; у `rate` сумма — число `true`, у `gauge` среднее — `sum/n`. */
  metric_n: Schema.optionalKey(Schema.Array(count).check(Schema.isMaxLength(SERIES_METRICS_MAX))),
  metric_sum: Schema.optionalKey(Schema.Array(Schema.Finite).check(Schema.isMaxLength(SERIES_METRICS_MAX))),
})
export type TimelinePoint = typeof TimelinePoint.Type

/** Имена рядов точек `timeline`: массивы точки выровнены по этим спискам. */
const TimelineSeries = Schema.Struct({
  workflows: Schema.Array(text(128)).check(Schema.isMaxLength(SERIES_WORKFLOWS_MAX)),
  operations: Schema.Array(text(120)).check(Schema.isMaxLength(SERIES_OPERATIONS_MAX)),
  /** Ходы с именем рядов игры: `move_p95_ms` точки выровнены по ним. */
  moves: Schema.optionalKey(Schema.Array(text(120)).check(Schema.isMaxLength(SERIES_MOVES_MAX))),
  /** Проверки с наибольшим числом провалов: `check_failed` точки выровнен по ним. */
  checks: Schema.optionalKey(
    Schema.Array(Schema.Struct({ operation: text(120), name: text(128) })).check(Schema.isMaxLength(SERIES_CHECKS_MAX)),
  ),
  metrics: Schema.optionalKey(Schema.Array(text(32)).check(Schema.isMaxLength(SERIES_METRICS_MAX))),
})

/** Поля рядов точки хода и `timeline` (`live-series`, `game-series`): массивы выровнены по заголовку (`series` хода, `timeline_series` сводки). */
const TimelineSeriesFields = TimelinePoint.mapFields(Struct.pick(SERIES_POINT_FIELDS))
export type SeriesFields = typeof TimelineSeriesFields.Type

/** Массивы рядов точки той же длины, что списки заголовка; без заголовка — массивов нет. */
const alignedWith =
  (header: typeof TimelineSeries.Type | undefined) =>
  (point: SeriesFields): boolean => {
    const fits = (values: ReadonlyArray<number> | undefined, names: ReadonlyArray<unknown> | undefined) =>
      values === undefined || values.length === names?.length
    return (
      fits(point.tx, header?.workflows) &&
      fits(point.op_sent, header?.operations) &&
      fits(point.op_failed, header?.operations) &&
      fits(point.op_p95_ms, header?.operations) &&
      fits(point.move_p95_ms, header === undefined ? undefined : (header.moves ?? [])) &&
      fits(point.check_failed, header === undefined ? undefined : (header.checks ?? [])) &&
      fits(point.metric_n, header === undefined ? undefined : (header.metrics ?? [])) &&
      fits(point.metric_sum, header === undefined ? undefined : (header.metrics ?? []))
    )
  }

/** Ряды сводки: заголовок и поля рядов точек — по схемам `TimelineSeries` и `TimelinePoint`, массивы — по заголовку. */
const SummarySeries = Schema.Struct({
  timeline: Schema.optionalKey(Schema.Array(TimelineSeriesFields)),
  // `null` здесь не испорченный ряд, а испорченная сводка: её отвергнет Summary.
  timeline_series: Schema.optionalKey(Schema.NullOr(TimelineSeries)),
}).check(
  Schema.makeFilter(
    ({ timeline, timeline_series }) =>
      (timeline ?? []).every(alignedWith(timeline_series ?? undefined)) ||
      "timeline series arrays must match timeline_series.",
  ),
)
const seriesValid = Schema.is(SummarySeries)

/**
 * Сводка генератора до разбора по схеме: ряды `timeline_series` и массивы точек целы — как есть, иначе без
 * рядов. Испорченный ряд не должен стоить сводки: 400 движок не повторяет, и прогон остался бы без итога.
 */
export function seriesChecked(raw: unknown): unknown {
  if (!Predicate.isObject(raw) || seriesValid(raw)) return raw
  const { timeline_series: _series, ...rest } = raw
  if (!Array.isArray(raw.timeline)) return rest
  return {
    ...rest,
    timeline: raw.timeline.map((point: unknown) =>
      Predicate.isObject(point) ? Struct.omit(point, SERIES_POINT_FIELDS) : point,
    ),
  }
}

/** Самоконтроль генератора за прогон. */
const GeneratorHealth = Schema.Struct({
  lag_p99_ms: ms,
  sched_p99_max_ms: ms,
  cpu_pct_max: ms,
  /** Самый занятый поток движка, % одного ядра. */
  thread_pct_max: Schema.optionalKey(ms),
  rss_max_mb: ms,
  invalid_seconds: count,
  /** Ядра и память, доступные движку: меньшее из машины и предела контейнера. */
  cpus: Schema.optionalKey(ms),
  memory_mb: Schema.optionalKey(ms),
  /** Сколько процесс держали по квоте контейнера: худшая секунда, мс, и число таких секунд. */
  throttled_ms_max: Schema.optionalKey(ms),
  throttled_seconds: Schema.optionalKey(count),
})

/** Что провалило запрос: проверка, критерий (`name` — его текст) или выход (`output:<имя>`); значения — как JSON, после маскировки. */
export const CheckDetail = Schema.Struct({
  name: text(256),
  selector: Schema.optionalKey(text(512)),
  condition: text(32),
  expected: Schema.optionalKey(text(256)),
  actual: Schema.optionalKey(text(256)),
  /** Место тела у расхождения. */
  near: Schema.optionalKey(text(256)),
  why: Schema.Literals([
    "not_equal",
    "not_found",
    "unparsable",
    "unread",
    "expression_failed",
    "extract_context",
    "extract_transform",
    "extract_limit",
    "xml_doctype",
    "xml_broken",
    "body_truncated",
    "not_a_hash",
    "decode_malformed",
    "decode_limit",
    "decode_not_string",
    "decode_not_text",
  ]),
  actual_type: Schema.optionalKey(text(16)),
})
export type CheckDetail = typeof CheckDetail.Type

/** Сколько раз необязательного выхода шага не было в ответе. */
const OutputMisses = Schema.Struct({ operation: text(120), output: text(128), defaulted: count, absent: count })
/** Провалы выражений `$fn` одного места: функция или знак и вид, без значений. */
const ExpressionFailures = Schema.Struct({ step: text(120), place: text(200), fn: text(40), kind: text(20), count })
/** Сообщения шага (`log`): печатались первые, посчитаны все. */
const StepLogs = Schema.Struct({ step: text(120), count })

/**
 * Пример запроса: самые медленные и первые ошибки по шагу и ступени. `trace_id` клиент ищет в своей трассировке;
 * `sampled` — ушёл ли флаг sampled в `traceparent`.
 */
/** Фазы одного запроса; нулевых нет. */
const PhaseTimes = Schema.Struct({
  blocked: Schema.optionalKey(ms),
  dns: Schema.optionalKey(ms),
  connect: Schema.optionalKey(ms),
  tls: Schema.optionalKey(ms),
  wait: Schema.optionalKey(ms),
  send: Schema.optionalKey(ms),
  receive: Schema.optionalKey(ms),
})

/** Итерация на оси времени: времена отрезков — от её начала. */
const IterationRow = Schema.Struct({
  workflow: text(120),
  stage: text(64),
  at_ms: ms,
  duration_ms: ms,
  outcome: text(64),
  trace_id: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
  sampled: Schema.Boolean,
  spans: Schema.Array(
    Schema.Struct({
      step: text(256),
      kind: Schema.Literals(["request", "pause", "wait", "retry"]),
      /** Параллельная ветка; у основной её нет. */
      branch: Schema.optionalKey(count),
      start_ms: ms,
      duration_ms: ms,
      status: Schema.optionalKey(intBetween(0, 999)),
      reason: Schema.optionalKey(text(200)),
      /** Нет — фаз не мерили. */
      phases: Schema.optionalKey(PhaseTimes),
    }),
  ).check(Schema.isMaxLength(64)),
  truncated: Schema.optionalKey(Schema.Literal(true)),
})

const Exemplar = Schema.Struct({
  kind: Schema.Literals(["slow", "error"]),
  operation: text(120),
  stage_id: Schema.optionalKey(text(64)),
  at_s: ms,
  status: intBetween(0, 999),
  ms,
  trace_id: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
  sampled: Schema.Boolean,
  /** `false` — шаг с `trace: off` или чужой хост: трассы на сервере нет. */
  trace_sent: Schema.optionalKey(Schema.Boolean),
  check: Schema.optionalKey(CheckDetail),
  timing_ms: Schema.optionalKey(PhaseTimes),
  /** «ip:порт» сервера; в публичном отчёте скрыт. */
  remote: Schema.optionalKey(text(64)),
  /** Сбой сети: код и этап из `failures[].transport`. */
  error: Schema.optionalKey(Schema.Struct({ code: text(32), phase: text(16) })),
  /** Лишние отправки этого запроса. */
  resent: Schema.optionalKey(intBetween(1, 100)),
  /** Метаданные шага (`metrics.metadata`) и чей это запрос. */
  metadata: Schema.optionalKey(Schema.Record(text(32), text(256)).check(Schema.isMaxProperties(METADATA_MAX))),
  iteration: Schema.optionalKey(count),
  user: Schema.optionalKey(count),
  /** Запрос целиком — в образцах провалов. */
  captured: Schema.optionalKey(Schema.Boolean),
  /** Номер машины прогона из нескольких: ставит склейка. */
  part: Schema.optionalKey(count),
})

/** Образцы провалов шагов с `capture`: записано запросов, не поместилось, байт записанного. */
const Captured = Schema.Struct({ requests: count, dropped: count, bytes: count })

/**
 * Выборка ступени поиска комнат (room-search), по которой её судил движок: ответы на ходы после рассадки (µs) и
 * неотвеченные ходы, выборка errors (ответы HTTP и сессии участников), сыгранные и павшие после рассадки комнаты,
 * рассадка от начала ступени (нет — не рассажена). `roomStageVerdict` в shared/analysis/verdict.ts повторяет исход.
 */
export const RoomStage = Schema.Struct({
  reply_hist: Schema.optionalKey(Histogram),
  unanswered: count,
  requests: count,
  failed: count,
  rooms_played: count,
  rooms_failed: count,
  seated_s: Schema.optionalKey(ms),
})
export type RoomStage = typeof RoomStage.Type

/**
 * Ступень поиска ёмкости: начало от старта нагрузки (между ступенями бывают паузы), частота, исход и следующая частота.
 * У поиска комнат — `level` и `next_level` (комнат в игре) вместо `rps` и `next_rps` и выборка `judged`.
 */
const SearchDecision = Schema.Struct({
  stage: text(16),
  start_s: ms,
  rps: Schema.optionalKey(Schema.Finite),
  outcome: Schema.Literals(["pass", "fail", "inconclusive", "too_few", "not_delivered", "target_stop", "stopped"]),
  next_rps: Schema.optionalKey(Schema.Finite),
  pause_s: Schema.optionalKey(ms),
  /** Пауза восстановления упёрлась в PauseMax, очередь не отдренировалась. */
  recovery_timeout: Schema.optionalKey(Schema.Literal(true)),
  level: Schema.optionalKey(intBetween(1, 1e6)),
  next_level: Schema.optionalKey(intBetween(1, 1e6)),
  judged: Schema.optionalKey(RoomStage),
})

/**
 * Поиск ёмкости (движок, `search` плана): диапазон и точность, граница `last_pass … first_fail` (it/s; нет — такой
 * ступени не было), почему поиск кончился и решение после каждой ступени. «Не определено» для деления — провал.
 */

export const SearchSummary = Schema.Struct({
  from: Schema.Finite,
  to: Schema.Finite,
  precision: share,
  last_pass: Schema.optionalKey(Schema.Finite),
  first_fail: Schema.optionalKey(Schema.Finite),
  end: Schema.Literals([
    "precision",
    "inconclusive_zone",
    "holds_to",
    "below_from",
    "not_delivered",
    "too_few",
    "target_stop",
    "stopped",
  ]),
  decisions: Schema.Array(SearchDecision).check(Schema.isMaxLength(64)),
  /** `rooms` — поиск комнат: from, to, last_pass, first_fail и уровни решений — комнаты в игре; нет — it/s. */
  unit: Schema.optionalKey(Schema.Literal("rooms")),
  /** Как сценарий называет комнату (`x-capacitylab-load.units`): «holds 6 games at once»; нет — room/rooms. */
  unit_names: Schema.optionalKey(UnitNames),
})
export type SearchSummary = typeof SearchSummary.Type

/**
 * Живой экспорт OTLP клиенту (движок, `telemetry` плана): точки метрик и span, ушедшие и отброшенные, последняя ошибка.
 * `seconds` — непустые секунды метрик, ушедшие или потерянные целиком (нет у сводок до него).
 */
const OtlpCounts = Schema.Struct({ points: count, spans: count, seconds: Schema.optionalKey(count) })
export const OtlpSummary = Schema.Struct({
  /** Имя приёмника в `otlp_by_receiver`. */
  name: Schema.optionalKey(text(32)),
  exported: OtlpCounts,
  dropped: OtlpCounts,
  /** Ответ приёмника на пустую отправку до нагрузки: `ok` или причина; у сигнала, который не шлют, поля нет. */
  check: Schema.optionalKey(
    Schema.Struct({
      metrics: Schema.optionalKey(Schema.String),
      traces: Schema.optionalKey(Schema.String),
      /** События прогона: журнал приёмника или Grafana. */
      logs: Schema.optionalKey(Schema.String),
    }),
  ),
  /** Итераций, ушедших целиком из-за порога или ошибки, и span, которым не хватило места ждать конца итерации. */
  kept_traces: Schema.optionalKey(count),
  trace_buffer_dropped: Schema.optionalKey(count),
  /** Секунда нагрузки, на которой приёмник отказал ключу и отправка кончилась; 0 — до неё. */
  disabled_at_s: Schema.optionalKey(Schema.Finite),
  last_error: Schema.optionalKey(text(300)),
  /** Ряды — суммы с начала прогона; нет поля — приращения. */
  temporality: Schema.optionalKey(Schema.Literal("cumulative")),
  /** Запросов вне накопительных рядов: рядов больше предела. */
  series_dropped: Schema.optionalKey(count),
})
export type OtlpSummary = typeof OtlpSummary.Type

export const SUMMARY_SCHEMA = "capacitylab.summary/2"

/** Предел тела сводки генератора, байт (строка D1 — до 2 MB). Худший случай держит test/summary-v2.test.ts. */
export const SUMMARY_MAX_BYTES = 524_288

/** Строк в таблице машин: столько машин бывает в прогоне на своих машинах. */
export const MACHINE_ROWS_MAX = 64

/** Машина прогона: `lost_at_s` — секунда нагрузки, на которой она пропала. Цифры потерянной в итог не входят. */
export const RunMachine = Schema.Struct({
  part: count,
  name: text(64),
  share: Schema.Finite,
  requests: Schema.optionalKey(count),
  failed_rate: Schema.optionalKey(Schema.Finite),
  latency_ms: Schema.optionalKey(Schema.Struct({ med: Schema.Finite, p95: Schema.Finite, p99: Schema.Finite })),
  lost_at_s: Schema.optionalKey(Schema.Finite),
  /** Облачный прогон: регион машины. */
  region: Schema.optionalKey(text(16)),
  cpu_peak_pct: Schema.optionalKey(Schema.Finite),
  /** Чем машина хуже медианы остальных: подсказка, вердикта не меняет. */
  outlier: Schema.optionalKey(Schema.Array(Schema.Literals(["latency", "errors"])).check(Schema.isMaxLength(2))),
})
export type RunMachine = typeof RunMachine.Type

/**
 * `capacitylab.summary/2`. `precision: "coarse"` — сводка переведена из прежней (задача 22a): гистограммы
 * scale 3 из 60 корзин с шагом 21%, а не scale 7. Не начатые итерации: `unsent_dispatch` — генератор не успел при свободном слоте,
 * `unsent_slot` — слот так и не освободился (цель медленная или упёрлись в ограничение in-flight).
 */
export const Summary = Schema.Struct({
  schema: Schema.Literal(SUMMARY_SCHEMA),
  precision: Schema.Literals(["exact", "coarse"]),
  ...summaryFields,
  /** Прогон на число итераций: `not_started` не начаты до срока, `cut` оборваны. */
  iteration_budget: Schema.optionalKey(
    Schema.Struct({ planned: count, started: count, finished: count, cut: count, not_started: count }),
  ),
  /** Нагрузка в запросах: `target` просили в секунду, `actual` ушло первых попыток, `retries` повторов сверх них. */
  request_rate: Schema.optionalKey(Schema.Struct({ target: Schema.Finite, actual: Schema.Finite, retries: count })),
  /**
   * Остановка по просьбе: сигнал генератору, команда или сервис. Нагрузка кончилась, а начатым итерациям дали
   * `grace_ms`: `finished` доработали, `cut` оборваны — это не ошибки цели.
   */
  stop: Schema.optionalKey(
    Schema.Struct({
      by: Schema.Literals(["signal", "command", "service"]),
      grace_ms: count,
      finished: count,
      cut: count,
    }),
  ),
  planned: Schema.optionalKey(count),
  unsent_dispatch: count,
  unsent_slot: count,
  latency_hist: Schema.optionalKey(Histogram),
  /** Гистограмма времени ответа только неуспешных запросов (при failed > 0). */
  err_latency_hist: Schema.optionalKey(Histogram),
  stages: Schema.optionalKey(Schema.Array(StageSummary).check(Schema.isMaxLength(STAGES_MAX))),
  auxiliary: Schema.optionalKey(Schema.Array(AuxiliaryRequests).check(Schema.isMaxLength(MAX_AUXILIARY_ROWS))),
  judged_checks: judgedChecks,
  groups: Schema.optionalKey(Schema.Array(GroupRow).check(Schema.isMaxLength(64))),
  /** Очереди и карты сценариев: у очереди `put` + `seeded` = `taken` + `dropped` + `left`; `waited_out` — ушли ни с чем. */
  stores: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: text(64),
        kind: Schema.Literals(["queue", "map"]),
        put: count,
        seeded: count,
        taken: count,
        returned: count,
        dropped: count,
        left: count,
        max: count,
        hits: Schema.optionalKey(count),
        misses: Schema.optionalKey(count),
        waited_out: count,
        waiting: count,
        wait_ms: Schema.optionalKey(triple),
        wait_hist: Schema.optionalKey(Histogram),
      }),
    ).check(Schema.isMaxLength(16)),
  ),
  /** Сквозные доставки: `late` остаются в `lost`; `foreign` есть только у прогона на одной машине. */
  deliveries: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: text(32),
        sent: count,
        delivered: count,
        lost: count,
        late: count,
        duplicates: count,
        foreign: Schema.optionalKey(count),
        evicted: count,
        /** Отправки с ключом, который ещё в пути: в `sent` их нет. */
        duplicate_keys: Schema.optionalKey(count),
        /** Прогон оборван раньше срока. */
        pending: Schema.optionalKey(count),
        latency_ms: Schema.optionalKey(triple),
        latency_hist: Schema.optionalKey(Histogram),
      }),
    ).check(Schema.isMaxLength(8)),
  ),
  /** Помощники сценария, вне прочих итогов: `wait_*` — очередь к местам, `busy_share` — занятая доля мест. */
  helpers: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: text(128),
        requests: count,
        failed: count,
        latency_ms: Schema.optionalKey(triple),
        latency_hist: Schema.optionalKey(Histogram),
        wait_ms: Schema.optionalKey(triple),
        wait_hist: Schema.optionalKey(Histogram),
        busy_share: share,
      }),
    ).check(Schema.isMaxLength(4)),
  ),
  /** Файлы из полученных значений: `dropped` — строки сверх предела, `error` — файл не дошёл до места. */
  captures: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: text(64),
        format: Schema.Literals(["jsonl", "csv"]),
        rows: count,
        bytes: count,
        dropped: count,
        error: Schema.optionalKey(text(500)),
      }),
    ).check(Schema.isMaxLength(8)),
  ),
  /** Файл подробностей `capacitylab.detail/1`; `parts` — у прогона из частей, каждая пишет свой. */
  detail: Schema.optionalKey(
    Schema.Struct({
      ...detailFile,
      skipped: Schema.optionalKey(count),
      parts: Schema.optionalKey(Schema.Array(Schema.Struct(detailFile)).check(Schema.isMaxLength(64))),
    }),
  ),
  /** Файлы сырых запросов `capacitylab.samples/1`; `stopped` — почему запись кончилась раньше прогона. */
  samples: Schema.optionalKey(
    Schema.Struct({
      written: count,
      dropped: count,
      share: Schema.Finite,
      stopped: Schema.optionalKey(text(32)),
      files: Schema.Array(
        Schema.Struct({ path: Schema.optionalKey(text(4096)), bytes: count, sha256: text(64), rows: count }),
      ).check(Schema.isMaxLength(1000)),
    }),
  ),
  /** Расход таблиц LOAD/data: `rounds` — выдано строк на таблицу. */
  data: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        workflow: text(120),
        input: text(128),
        rows: count,
        used: count,
        left: count,
        rounds: Schema.Finite,
        skipped: count,
        exhausted_at_s: Schema.optionalKey(Schema.Finite),
      }),
    ).check(Schema.isMaxLength(64)),
  ),
  /** Таблицы, строки которых выпадают неравно: доля десяти самых частых. */
  data_skew: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ workflow: text(120), input: text(128), rows: count, top10_share: Schema.Finite }),
    ).check(Schema.isMaxLength(8)),
  ),
  /** Неудобные строки по номеру набора, с которыми запросы падали. */
  naughty: Schema.optionalKey(
    Schema.Array(Schema.Struct({ step: text(120), input: text(128), string: count, failed: count })).check(
      Schema.isMaxLength(50),
    ),
  ),
  /** Адреса целей, у которых их несколько: итерации, которые к адресу ходили, их запросы и время ответа. */
  target_addresses: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        target: text(120),
        url: text(2048),
        iterations: count,
        requests: count,
        failed: count,
        latency_ms: triple,
      }),
    ).check(Schema.isMaxLength(128)),
  ),
  /** Потолки запросов: сколько ждало своей очереди и сколько не ушло, потому что она полна. */
  throttle: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ scope: text(270), waited: count, throttled: count, wait_ms: triple, queue_max: count }),
    ).check(Schema.isMaxLength(16)),
  ),
  gathers: Schema.optionalKey(Schema.Array(GatherPoint).check(Schema.isMaxLength(8))),
  flow_nodes: Schema.optionalKey(Schema.Array(FlowNode).check(Schema.isMaxLength(MAX_FLOW_NODES))),
  soak_quarters: Schema.optionalKey(Schema.Array(SoakQuarter).check(Schema.isMaxLength(4))),
  operations: Schema.optionalKey(Schema.Array(OperationLatency).check(Schema.isMaxLength(PLAN_OPERATIONS_MAX))),
  timeline: Schema.optionalKey(Schema.Array(TimelinePoint).check(Schema.isMaxLength(300))),
  timeline_series: Schema.optionalKey(TimelineSeries),
  generator: Schema.optionalKey(GeneratorHealth),
  /** Необязательные выходы, которых в ответе не было: взято `default` (`defaulted`) или выход пропущен (`absent`). */
  output_misses: Schema.optionalKey(Schema.Array(OutputMisses).check(Schema.isMaxLength(100))),
  expression_failures: Schema.optionalKey(Schema.Array(ExpressionFailures).check(Schema.isMaxLength(20))),
  step_logs: Schema.optionalKey(Schema.Array(StepLogs).check(Schema.isMaxLength(100))),
  /** По 3 самые долгие и первые неудачные итерации workflow, важные выше. */
  iterations: Schema.optionalKey(Schema.Array(IterationRow).check(Schema.isMaxLength(20))),
  exemplars: Schema.optionalKey(Schema.Array(Exemplar).check(Schema.isMaxLength(600))),
  captured: Schema.optionalKey(Captured),
  /** Необязательные возможности плана, которые прогон задействовал (счётчик использования, design.md правило 6). */
  capabilities_used: Schema.optionalKey(Schema.Array(text(64)).check(Schema.isMaxLength(64))),
  search: Schema.optionalKey(SearchSummary),
  attribution: Schema.optionalKey(Attribution),
  otlp: Schema.optionalKey(OtlpSummary),
  /** По приёмникам, когда их несколько; `otlp` — первый. */
  otlp_by_receiver: Schema.optionalKey(Schema.Array(OtlpSummary).check(Schema.isMaxLength(3))),
  client_retry: Schema.optionalKey(ClientRetry),
  measured: Schema.optionalKey(Measured),
  unmeasured_steps: Schema.optionalKey(Schema.Array(UnmeasuredStep).check(Schema.isMaxLength(UNMEASURED_STEPS_MAX))),
  labels: Schema.optionalKey(Schema.Array(LabelSet).check(Schema.isMaxLength(LABEL_SETS_MAX))),
  custom: Schema.optionalKey(Schema.Array(CustomMetric).check(Schema.isMaxLength(METRICS_MAX))),
  server_timing: Schema.optionalKey(Schema.Array(ServerTiming).check(Schema.isMaxLength(EXTRA_ROWS_MAX))),
  /** Метрик Server-Timing с кривым `dur`. */
  server_timing_invalid: Schema.optionalKey(count),
  hops: Schema.optionalKey(Schema.Array(HopRow).check(Schema.isMaxLength(EXTRA_ROWS_MAX))),
  warnings: Schema.optionalKey(Schema.Array(RunWarning).check(Schema.isMaxLength(RUN_WARNINGS_MAX))),
  reduced: Schema.optionalKey(Schema.Array(Reduced).check(Schema.isMaxLength(32))),
  /** Чем и когда измерено: сборка движка, начало и конец нагрузки в UTC (RFC 3339). */
  engine: Schema.optionalKey(
    Schema.Struct({ name: Schema.Literals(["go", "blood"]), version: text(64), commit: Schema.optionalKey(text(64)) }),
  ),
  started_at: Schema.optionalKey(text(40)),
  ended_at: Schema.optionalKey(text(40)),
  /** Зерно случайности прогона (`--seed`, без него — id прогона). */
  seed: Schema.optionalKey(text(128)),
  /** Чья это доля прогона: ставит движок у части, по ней `merge` узнаёт сводки одного прогона. */
  part: Schema.optionalKey(
    Schema.Struct({
      segment: text(64),
      sequence: text(4096),
      plan_digest: text(128),
      run_id: text(128),
      name: Schema.optionalKey(text(64)),
    }),
  ),
  /** Машины прогона из нескольких; у облачного рядом `regions`. */
  parts: Schema.optionalKey(Schema.Array(RunMachine).check(Schema.isMaxLength(MACHINE_ROWS_MAX))),
})
export type Summary = typeof Summary.Type

/**
 * Сохранённая сводка (D1, файл офлайн-раннера, ответ API): объект `capacitylab.summary/2`. Поля не проверяются: новые
 * необязательные поля не должны ломать разбор ответа в уже установленном CLI. Прежние сводки D1 переведены разово
 * (задача 22a), поэтому другой формат — испорченная запись: ошибка с её схемой, а не тихий перевод.
 */
export const StoredSummary = Schema.declare((value: unknown): value is Summary => Predicate.isObject(value), {
  expected: `a ${SUMMARY_SCHEMA} object`,
}).check(
  Schema.makeFilter(
    (summary) =>
      summary.schema === SUMMARY_SCHEMA ||
      `The run summary is not ${SUMMARY_SCHEMA} (schema: ${JSON.stringify(summary.schema ?? null)}).`,
  ),
)
