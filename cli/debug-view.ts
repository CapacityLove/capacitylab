// The short view of a debug journal (`capacitylab.debug-journal/1`): each iteration's requests in order, what a failed
// one sent and got, and what the steps kept. The journal's reader skips types and fields it does not know.
import { Option, Schema } from "effect"
import { CheckDetail } from "../shared/analysis/summary.js"
import { detailText } from "../shared/analysis/checks.js"

const { String: Str, Finite: Num, Struct, optionalKey, Literal } = Schema
const Body = Struct({
  bytes: Num,
  text: optionalKey(Str),
  truncated: optionalKey(Schema.Boolean),
  omitted: optionalKey(Str),
})
const Side = Struct({ body: optionalKey(Body) })
const Request = Struct({
  type: Literal("request"),
  iter: Num,
  step: Str,
  operation: optionalKey(Str),
  call: optionalKey(Num),
  method: Str,
  url: Str,
  attempt: optionalKey(Num),
  status: optionalKey(Num),
  timing: Struct({ total: Num }),
  outcome: Str,
  reason: optionalKey(Str),
  error: optionalKey(Struct({ kind: Str, detail: Str })),
  checks: optionalKey(
    Schema.Array(
      Struct({
        name: Str,
        outcome: Schema.Literals(["passed", "failed", "skipped", "not_run"]),
        severity: optionalKey(Literal("warn")),
        failure: optionalKey(CheckDetail),
      }),
    ),
  ),
  sent: optionalKey(Side),
  received: optionalKey(Side),
})
/** A message of a socket, an event stream or a gRPC stream. */
const Letter = Struct({
  type: Literal("message"),
  t_ms: Num,
  iter: Num,
  step: Str,
  dir: optionalKey(Str),
  kind: Str,
  bytes: optionalKey(Num),
  count: optionalKey(Num),
  name: optionalKey(Str),
  text: optionalKey(Str),
  hex: optionalKey(Str),
  value: optionalKey(Schema.Json),
  matched: optionalKey(Str),
  missed: optionalKey(Struct({ waits: Str, test: Str, found: optionalKey(Schema.Json) })),
})
const Entry = Schema.Union([
  Letter,
  Struct({ type: Literal("iteration_start"), iter: Num, workflow: Str, role: optionalKey(Str) }),
  Request,
  Struct({
    type: Literal("step_end"),
    iter: Num,
    step: Str,
    outcome: Str,
    reason: optionalKey(Str),
    failure: optionalKey(CheckDetail),
    outputs: optionalKey(Schema.Record(Str, Schema.Json)),
    action: optionalKey(Struct({ type: Str, target: optionalKey(Str) })),
  }),
  Struct({ type: Literal("log"), iter: Num, step: Str, text: Str }),
  Struct({
    type: Literal("vars"),
    iter: Num,
    step: optionalKey(Str),
    set: Schema.Array(Struct({ name: Str, value: Schema.Json, row: optionalKey(Num) })),
  }),
  Struct({
    type: Literal("iteration_end"),
    iter: Num,
    outcome: Str,
    failed_step: optionalKey(Str),
    reason: optionalKey(Str),
  }),
  Struct({
    type: Literal("resources"),
    iter: Num,
    step: Str,
    requests: Num,
    failed: Num,
    bytes: Num,
    filtered: Num,
    over_limit: Num,
    foreign: Schema.Array(Str),
  }),
  Struct({ type: Literal("end"), records: Num, dropped: Num, truncated: optionalKey(Schema.Boolean) }),
])
type Entry = typeof Entry.Type
export type JournalEntry = Entry
const decodeEntry = Schema.decodeUnknownOption(Schema.fromJsonString(Entry))

/** Characters of a body, an output and a URL the view shows; the journal has the rest. */
const BODY_CHARS = 1000
const VALUE_CHARS = 80
const URL_CHARS = 200
/** Messages of one request the view shows. */
const MAX_LETTERS = 50
/** Lines about requests: a loop of thousands belongs in the file. */
const MAX_ROWS = 200

/** Text of the target on one line of a terminal: no control characters, cut to `max`. */
function shown(text: string, max: number): string {
  // oxlint-disable-next-line no-control-regex
  const line = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, " ").trim()
  return line.length > max ? `${line.slice(0, max)}…` : line
}

const bodyLine = (label: string, side: typeof Side.Type | undefined): string[] => {
  const body = side?.body
  if (body === undefined || body.bytes === 0) return []
  const what =
    body.text !== undefined
      ? `${shown(body.text, BODY_CHARS)}${body.truncated === true ? ` (the first part of ${body.bytes} bytes)` : ""}`
      : body.omitted === "mode"
        ? `${body.bytes} bytes, not kept`
        : `${body.bytes} bytes, ${body.omitted ?? "not kept"}`
  return [`${label} ${what}`]
}

/** What the page of a step brought with it, and the addresses that were left alone. */
export const resourcesText = (page: Extract<Entry, { type: "resources" }>): string =>
  `page resources: ${page.requests} requests, ${page.failed} failed, ${page.bytes} bytes${
    page.filtered + page.over_limit === 0 ? "" : `; ${page.filtered} excluded, ${page.over_limit} over the limit`
  }${page.foreign.length === 0 ? "" : `; not requested, no target: ${page.foreign.join(" ")}`}`

/** The journal's records this CLI knows. */
export const journalEntries = (journal: string): readonly Entry[] =>
  journal.split("\n").flatMap((line) => Option.toArray(decodeEntry(line)))
/** Text of the target on one line of a terminal. */
export const journalText = (text: string): string => shown(text, BODY_CHARS)

type Row = {
  readonly step: string
  readonly text: string
  readonly request: typeof Request.Type | undefined
  /** What the step said and the inputs it was the first to read. */
  readonly notes: string[]
  end: Extract<Entry, { type: "step_end" }> | undefined
}
type Iteration = {
  readonly title: string
  readonly notes: string[]
  readonly rows: Row[]
  /** Messages come before the record of their request. */
  readonly letters: Map<string, (typeof Letter.Type)[]>
  end: string | undefined
}

const outputsOf = (row: Row): string => {
  const outputs = Object.entries(row.end?.outputs ?? {})
  if (outputs.length === 0) return ""
  const list = outputs.map(
    ([name, value]) =>
      `${shown(name, VALUE_CHARS)}=${shown(typeof value === "string" ? value : JSON.stringify(value), VALUE_CHARS)}`,
  )
  return `  outputs: ${list.join(", ")}`
}

/** The inputs a step chose (a row of data by its number) and its message; outputs are already on the step's line. */
const notesOf = (entry: Extract<Entry, { type: "log" | "vars" }>): string[] =>
  entry.type === "log"
    ? [`log      ${shown(entry.text, BODY_CHARS)}`]
    : entry.set
        .filter(({ name }) => name.startsWith("$inputs."))
        .map(
          ({ name, value, row }) =>
            `${shown(name, VALUE_CHARS)} = ${shown(typeof value === "string" ? value : JSON.stringify(value), VALUE_CHARS)}${row === undefined ? "" : ` (row ${row})`}`,
        )

/** `+0.051  ←  61 B  {"type":"welcome"}  reply: /type equals "joined", got "welcome"`. */
function letterText({
  t_ms,
  dir,
  kind,
  bytes,
  count = 0,
  name,
  text,
  hex,
  value,
  matched,
  missed,
}: typeof Letter.Type) {
  const at = `+${(t_ms / 1000).toFixed(3)}`
  const why =
    missed === undefined
      ? ""
      : `${missed.waits}: ${shown(missed.test, URL_CHARS)}${missed.found === undefined ? "" : `, got ${shown(JSON.stringify(missed.found), VALUE_CHARS)}`}`
  if (kind === "beats") return `${at}  ${count} ping, pong and keepalive`
  if (kind === "omitted") return `${at}  ${count} more messages are not kept`
  if (kind === "timeout") return `${at}  time is up  ${why === "" ? "" : `${why}; `}${count} received`
  const said =
    text ?? (hex === undefined ? undefined : `hex ${hex}`) ?? (value === undefined ? undefined : JSON.stringify(value))
  return [
    at,
    dir === "out" ? "→" : "←",
    kind === "close" || kind === "status" ? kind : `${bytes ?? 0} B`,
    ...(name === undefined ? [] : [shown(name, URL_CHARS)]),
    ...(said === undefined ? [] : [shown(said, URL_CHARS)]),
    ...(matched === undefined ? [] : [`(${matched})`]),
    ...(why === "" ? [] : [why]),
  ].join("  ")
}
const lettersOf = (letters: readonly (typeof Letter.Type)[]): string[] => [
  ...letters.slice(0, MAX_LETTERS).map(letterText),
  ...(letters.length > MAX_LETTERS ? [`… ${letters.length - MAX_LETTERS} more messages in the file`] : []),
]

/** Why the request or its step failed: the check that said so, the network's error or the reason alone. */
function failureOf({ request, end }: Row): string {
  if (request?.error !== undefined) return `${request.error.kind}: ${request.error.detail}`
  if (end?.failure !== undefined) return detailText(end.failure)
  return request?.reason ?? end?.reason ?? ""
}

/** The journal's text as lines for a terminal; lines that are not its records are skipped. */
export function debugView(journal: string): readonly string[] {
  const iterations = new Map<number, Iteration>()
  let left = 0
  let rows = 0
  let dropped = 0
  for (const line of journal.split("\n")) {
    const entry = Option.getOrUndefined(decodeEntry(line))
    if (entry === undefined) continue
    if (entry.type === "end") {
      dropped = entry.dropped
      continue
    }
    if (entry.type === "iteration_start") {
      const role = entry.role === "setup" || entry.role === "teardown" ? ` (${entry.role})` : ""
      iterations.set(entry.iter, {
        title: `${shown(entry.workflow, VALUE_CHARS)} #${entry.iter}${role}`,
        notes: [],
        rows: [],
        letters: new Map(),
        end: undefined,
      })
      continue
    }
    const iteration = iterations.get(entry.iter)
    if (iteration === undefined) continue
    if (entry.type === "iteration_end") {
      if (entry.outcome !== "completed")
        iteration.end = `iteration ${entry.outcome}${entry.failed_step === undefined ? "" : ` at step ${shown(entry.failed_step, VALUE_CHARS)}`}`
      continue
    }
    if (entry.type === "resources") {
      const step = shown(entry.step, VALUE_CHARS)
      iteration.rows.findLast((row) => row.step === step)?.notes.push(shown(resourcesText(entry), BODY_CHARS))
      continue
    }
    if (entry.type === "log" || entry.type === "vars") {
      const notes = iteration.rows.findLast((row) => row.step === shown(entry.step ?? "", VALUE_CHARS))?.notes
      ;(notes ?? (entry.type === "vars" && entry.step === undefined ? iteration.notes : [])).push(...notesOf(entry))
      continue
    }
    const step = shown(entry.step, VALUE_CHARS)
    if (entry.type === "message") {
      const known = iteration.letters.get(step)
      if (known === undefined) iteration.letters.set(step, [entry])
      else known.push(entry)
      continue
    }
    if (entry.type === "step_end") {
      // A retried step ends once, after its last request.
      const own = iteration.rows.findLast(
        (row) => row.step === step && row.request !== undefined && row.end === undefined,
      )
      if (own !== undefined) {
        own.end = entry
        continue
      }
      if (entry.outcome === "ok" && entry.outputs === undefined) continue
    }
    if (rows === MAX_ROWS) {
      left++
      continue
    }
    rows++
    const letters = lettersOf(iteration.letters.get(step) ?? [])
    iteration.letters.delete(step)
    iteration.rows.push(
      entry.type === "step_end"
        ? { step, text: entry.outcome, request: undefined, notes: letters, end: entry }
        : {
            step,
            text: `${entry.method} ${shown(entry.url, URL_CHARS)}  ${entry.status ?? "no answer"}  ${Math.round(entry.timing.total)} ms`,
            request: entry,
            notes: letters,
            end: undefined,
          },
    )
  }
  const lines: string[] = []
  for (const { title, notes, rows: list, letters, end } of iterations.values()) {
    // Сессия, которую никто не закрыл, договаривает уже после своего шага.
    for (const [step, late] of letters) list.findLast((row) => row.step === step)?.notes.push(...lettersOf(late))
    lines.push(title, ...notes.map((note) => `  ${note}`))
    const width = Math.max(0, ...list.map((row) => row.step.length))
    for (const [index, row] of list.entries()) {
      const failed = (row.request?.outcome ?? row.end?.outcome) === "failed" || row.end?.outcome === "failed"
      const why = failed ? shown(failureOf(row), BODY_CHARS) : ""
      lines.push(
        `  ${index + 1} ${row.step.padEnd(width)}  ${row.text}${outputsOf(row)}${failed ? `  FAILED${why === "" ? "" : ` ${why}`}` : ""}`,
      )
      lines.push(...row.notes.map((note) => `      ${note}`))
      if (failed)
        lines.push(
          ...[...bodyLine("sent    ", row.request?.sent), ...bodyLine("received", row.request?.received)].map(
            (line) => `      ${line}`,
          ),
        )
    }
    if (end !== undefined) lines.push(`  ${end}`)
  }
  if (left > 0) lines.push(`… ${left} more in the journal`)
  if (dropped > 0) lines.push(`The journal is full (10 MiB): ${dropped} later records are not in it`)
  return lines
}

const Cause = Struct({
  workflow: Str,
  step: Str,
  reason: optionalKey(Str),
  check: optionalKey(Str),
  count: Num,
  captured: Num,
})
type Cause = typeof Cause.Type
const Sample = Schema.Union([
  Letter,
  Struct({ ...Request.fields, t_ms: Num, workflow: Str, stage: optionalKey(Str), check: optionalKey(Str) }),
  Struct({ type: Literal("end"), dropped: Num, failures: Schema.Array(Cause) }),
])
const decodeSample = Schema.decodeUnknownOption(Schema.fromJsonString(Sample))
const samplesOf = (text: string) => text.split("\n").flatMap((line) => Option.toArray(decodeSample(line)))

const causeKey = (row: Pick<Cause, "workflow" | "step" | "reason" | "check">) =>
  JSON.stringify([row.workflow, row.step, row.reason ?? "", row.check ?? ""])
const causeLine = ({ workflow, step, reason = "", check, count, captured }: Cause) =>
  `${shown(`${workflow} / ${step}: ${reason}${check === undefined ? "" : ` ${check}`}`, URL_CHARS)} — ${count} failed, ${captured} captured`

/** One line a cause: how often it failed and how many of its requests the file has. */
export const failureCauses = (samples: string): readonly string[] =>
  samplesOf(samples).flatMap((entry) => (entry.type === "end" ? entry.failures.map(causeLine) : []))

/** The captured failures (`capacitylab.failure-samples/1`) as lines for a terminal; `step` leaves one step. */
export function failuresView(samples: string, step?: string): readonly string[] {
  const entries = samplesOf(samples)
  const requests = Map.groupBy(
    entries.filter((entry) => entry.type === "request"),
    causeKey,
  )
  // Сообщения стоят в файле перед своим запросом.
  const letters = new Map<(typeof entries)[number], (typeof Letter.Type)[]>()
  let before: (typeof Letter.Type)[] = []
  for (const entry of entries) {
    if (entry.type === "message") before.push(entry)
    else {
      letters.set(entry, before)
      before = []
    }
  }
  const lines: string[] = []
  for (const end of entries) {
    if (end.type !== "end") continue
    for (const cause of end.failures) {
      if (step !== undefined && cause.step !== step) continue
      lines.push(causeLine(cause))
      for (const request of requests.get(causeKey(cause)) ?? []) {
        const why =
          request.error === undefined ? "" : `  ${shown(`${request.error.kind}: ${request.error.detail}`, BODY_CHARS)}`
        lines.push(
          `  +${(request.t_ms / 1000).toFixed(1)} s${request.stage === undefined ? "" : `  ${shown(request.stage, VALUE_CHARS)}`}  ${request.method} ${shown(request.url, URL_CHARS)}  ${request.status ?? "no answer"}  ${Math.round(request.timing.total)} ms${why}`,
          ...[
            ...lettersOf(letters.get(request) ?? []),
            ...bodyLine("sent    ", request.sent),
            ...bodyLine("received", request.received),
          ].map((line) => `      ${line}`),
        )
      }
    }
    if (end.dropped > 0) lines.push(`${end.dropped} more did not fit: a run keeps 200 requests and 4 MiB`)
  }
  return lines
}

/** `Journal: pay.jsonl (12 records, 9 KB)`. */
export function journalLine(path: string, journal: string): string {
  const records = journal.split("\n").filter((line) => line !== "").length
  return `Journal: ${path} (${records} record${records === 1 ? "" : "s"}, ${Math.max(1, Math.round(Buffer.byteLength(journal) / 1024))} KB)`
}
