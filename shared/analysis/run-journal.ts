// Лента событий прогона (`capacitylab.run-events/1`) и журнал движка: склейка пакетов машины, слияние машин, текст и
// раздел отчёта. Лента в сводку не входит: у той свой предел.
import { Schema } from "effect"
import { escapeHtml } from "./note.js"

export const RUN_EVENTS_SCHEMA = "capacitylab.run-events/1"
/** Пакет машины, байт. */
export const LOG_PACKET_MAX_BYTES = 64 * 1024
const EVENT_TEXT_MAX_BYTES = 300
/** Событий на прогон; при переполнении остаются первые и последние. */
const EVENTS_MAX = 500
const EVENTS_HEAD = 100
/** Журнал всех машин вместе, символов; делится между ними поровну. */
const LOG_MAX_CHARS = 1024 * 1024
/** Столько последних строк машины остаётся, сколько бы машин ни было. */
const LINES_KEPT = 200
const LINE_MAX = 2100

const { Array: List, Int, String: Str, Struct, optionalKey } = Schema
const Count = Int.check(Schema.isGreaterThanOrEqualTo(0))
const EVENT_TYPES = [
  "run_started",
  "stage_started",
  "stage_finished",
  "slo_breached",
  "run_finished",
  "preflight",
  "search_decision",
  "invalid_seconds",
  "part_lost",
  "export_failed",
  "stop_requested",
  "coordination",
] as const

const eventFields = {
  type: Schema.Literals(EVENT_TYPES),
  at_ms: Count,
  text: Str.check(Schema.isMaxLength(EVENT_TEXT_MAX_BYTES)),
  count: optionalKey(Count),
  last_ms: optionalKey(Count),
}
/** Машина не решает, какая она часть: это говорит её токен. */
export const LogPacket = Struct({
  part: Count,
  seq: Count,
  events: List(Struct(eventFields)),
  lines: List(Str.check(Schema.isMaxLength(LINE_MAX))),
  lost: optionalKey(Count),
})
export type LogPacket = typeof LogPacket.Type

/** Что хранится о машине. */
export const PartJournal = Struct({
  seq: Count,
  events: List(Struct(eventFields)),
  skipped: Count,
  lines: List(Str),
  /** Строк и событий, которых здесь уже нет. */
  dropped: Count,
})
export type PartJournal = typeof PartJournal.Type
export const NO_JOURNAL: PartJournal = { seq: 0, events: [], skipped: 0, lines: [], dropped: 0 }

const machine = { part: Count, region: Str }
export const RunEvent = Struct({ ...eventFields, part: optionalKey(Count), region: optionalKey(Str) })
export type RunEvent = typeof RunEvent.Type
export const RunJournal = Struct({
  schema: Schema.Literal(RUN_EVENTS_SCHEMA),
  run_id: Str,
  /** Начало нагрузки; от него отсчитывается время ленты. */
  started_ms: optionalKey(Count),
  events: List(RunEvent),
  /** Событий между первыми и последними, которых в ленте нет. */
  skipped: Count,
  machines: List(Struct({ ...machine, lines: Count, dropped: Count })),
})
export type RunJournal = typeof RunJournal.Type

const folds = (type: string) => type === "invalid_seconds" || type === "export_failed"

function shorten<E>(events: ReadonlyArray<E>): { events: ReadonlyArray<E>; skipped: number } {
  if (events.length <= EVENTS_MAX) return { events, skipped: 0 }
  const tail = EVENTS_MAX - EVENTS_HEAD
  return {
    events: [...events.slice(0, EVENTS_HEAD), ...events.slice(-tail)],
    skipped: events.length - EVENTS_MAX,
  }
}

/** Пакет к тому, что уже хранится; повтор пакета ничего не добавляет. `machines` — сколько их у прогона. */
export function withPacket(stored: PartJournal, packet: LogPacket, machines: number): PartJournal {
  if (packet.seq <= stored.seq) return stored
  const events = [...stored.events]
  for (const event of packet.events) {
    const last = events.at(-1)
    if (last !== undefined && last.type === event.type && folds(event.type))
      events[events.length - 1] = {
        ...last,
        count: (last.count ?? 1) + (event.count ?? 1),
        last_ms: event.last_ms ?? event.at_ms,
      }
    else events.push(event)
  }
  const kept = shorten(events)
  const lines = [...stored.lines, ...packet.lines]
  const room = Math.floor(LOG_MAX_CHARS / Math.max(1, machines))
  let size = 0
  let from = lines.length
  while (from > 0 && size + lines[from - 1]!.length <= room) size += lines[--from]!.length + 1
  from = Math.min(from, Math.max(0, lines.length - LINES_KEPT))
  return {
    seq: packet.seq,
    events: kept.events,
    skipped: stored.skipped + kept.skipped,
    lines: lines.slice(from),
    dropped: stored.dropped + from + (packet.lost ?? 0),
  }
}

export type Machine = Readonly<{ part: number; region: string; journal: PartJournal }>

/** Лента всего прогона: события машин и `own` — события самого сервиса. */
export function runJournal(
  run: Readonly<{ id: string; startedMs?: number | undefined }>,
  machines: ReadonlyArray<Machine>,
  own: ReadonlyArray<RunEvent>,
): RunJournal {
  const told = machines.flatMap(({ part, region, journal }) =>
    journal.events.map((event): RunEvent => ({ ...event, part, region })),
  )
  const has = (type: string) => told.some((event) => event.type === type)
  // Прежний движок ленты не шлёт: начало и конец прогона о нём знает сервис.
  const added = own.filter(({ type }) => (type !== "run_started" && type !== "run_finished") || !has(type))
  const all = [...told, ...added].sort((a, b) => a.at_ms - b.at_ms)
  const kept = shorten(all)
  const started = told.filter(({ type }) => type === "run_started").map(({ at_ms }) => at_ms)
  const startedMs = started.length > 0 ? Math.min(...started) : run.startedMs
  return {
    schema: RUN_EVENTS_SCHEMA,
    run_id: run.id,
    ...(startedMs === undefined ? {} : { started_ms: startedMs }),
    events: kept.events,
    skipped: kept.skipped + machines.reduce((sum, { journal }) => sum + journal.skipped, 0),
    machines: machines.map(({ part, region, journal }) => ({
      part,
      region,
      lines: journal.lines.length,
      dropped: journal.dropped,
    })),
  }
}

const two = (value: number) => String(value).padStart(2, "0")
/** `+06:58` от начала нагрузки; раньше начала — с минусом. */
const offset = (ms: number, started: number | undefined): string => {
  if (started === undefined) return "      "
  const seconds = Math.floor(Math.abs(ms - started) / 1000)
  return `${ms < started && seconds > 0 ? "-" : "+"}${two(Math.floor(seconds / 60))}:${two(seconds % 60)}`
}
const instant = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19)
const LABELS: Readonly<Record<RunEvent["type"], string>> = {
  run_started: "load started",
  stage_started: "stage started",
  stage_finished: "stage finished",
  slo_breached: "SLO breached",
  run_finished: "run finished",
  preflight: "machine check",
  search_decision: "search decision",
  invalid_seconds: "unreliable seconds",
  part_lost: "machine lost",
  export_failed: "metric export failed",
  stop_requested: "stop requested",
  coordination: "machines together",
}
const machineOf = ({ part, region }: Readonly<{ part?: number; region?: string }>) =>
  part === undefined ? "-" : `${region} #${part + 1}`

/** «×37, last at 08:40»: сколько повторов в записи. */
const repeats = (event: RunEvent, started: number | undefined) =>
  event.count === undefined || event.count < 2
    ? ""
    : ` ×${event.count}, last at ${offset(event.last_ms ?? event.at_ms, started).trim()}`

/** Перевод строки в тексте цели не выдаёт себя за новую запись, а управляющие знаки не доходят до терминала. */
const clean = (text: string) => text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ")

export const eventLine = (event: RunEvent, started: number | undefined): string =>
  `${offset(event.at_ms, started)}  ${instant(event.at_ms)}Z  ${machineOf(event).padEnd(6)}  ${LABELS[event.type]}${event.text === "" ? "" : `: ${clean(event.text)}`}${repeats(event, started)}`

/** Лента и строки движков одним текстом по времени (`status --log`). */
export function journalText(journal: RunJournal, machines: ReadonlyArray<Machine>): string {
  const started = journal.started_ms
  const events = journal.events.map((event) => ({ at: event.at_ms, text: eventLine(event, started) }))
  const lines = machines.flatMap((one) => {
    let at = 0
    return one.journal.lines.map((line) => {
      const space = line.indexOf(" ")
      const time = Date.parse(line.slice(0, space))
      at = Number.isNaN(time) ? at : time
      const text = clean(Number.isNaN(time) ? line : line.slice(space + 1))
      return { at, text: `${offset(at, started)}  ${instant(at)}Z  ${machineOf(one).padEnd(6)}  ${text}` }
    })
  })
  // Время строк — до секунды: событие той же секунды идёт первым.
  const all = [...events, ...lines].sort((a, b) => Math.floor(a.at / 1000) - Math.floor(b.at / 1000))
  const notes = [
    ...(journal.skipped > 0 ? [`(${journal.skipped} events between the first and the last ones are left out)`] : []),
    ...journal.machines
      .filter(({ dropped }) => dropped > 0)
      .map((one) => `(${machineOf(one)}: ${one.dropped} earlier lines are left out)`),
  ]
  return [...notes, ...all.map(({ text }) => text)].map((line) => `${line}\n`).join("")
}

/** Раздел отчёта: только лента, строк движка в нём нет. */
export function renderTape(journal: RunJournal | undefined): string {
  if (journal === undefined || journal.events.length === 0) return ""
  const started = journal.started_ms
  const rows = journal.events.map((event, index) => {
    const at = started === undefined ? undefined : Math.max(0, (event.at_ms - started) / 1000)
    const gap =
      journal.skipped > 0 && index === EVENTS_HEAD
        ? `<tr><td colspan="4" class="muted">${journal.skipped} events are left out</td></tr>`
        : ""
    return `${gap}<tr><td${at === undefined ? "" : ` data-at="${at}"`}>${escapeHtml(offset(event.at_ms, started).trim())}</td><td>${escapeHtml(machineOf(event))}</td><td>${LABELS[event.type]}</td><td>${escapeHtml(`${clean(event.text)}${repeats(event, started)}`)}</td></tr>`
  })
  return `<h2>What happened</h2><div class="table-scroll"><table><tr><th>Time</th><th>Machine</th><th>Event</th><th>Details</th></tr>${rows.join("")}</table></div>`
}
