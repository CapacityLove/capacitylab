// Сумма замеров полок всех машин за секунду: ведущей части приходит она, а не замеры каждой. Поля и порядок — как у
// движка (`src/hold/evidence.blood`, `Evidence.add` и `to_val`): те же случаи считает координатор на своих машинах, и
// `oracle/dist/check.py coordinator_like_worker` сверяет ответы. Складываются счётчики и гистограммы, не процентили.

type Json = Readonly<Record<string, unknown>>
type Out = Record<string, unknown>

/** Шагов со своей строкой; номер больше складывается в общую. */
const STEPS_MAX = 4096
/** Строка шагов, которые поодиночке никто не судит. */
const REST = "-1"
/** Дальше этого корзин у движка не бывает: у него 128 на удвоение. */
const OFFSET_MAX = 20_000

const isJson = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)
const field = (row: Json, key: string): Json => {
  const value = row[key]
  return isJson(value) ? value : {}
}
const list = (row: Json, key: string): ReadonlyArray<unknown> => {
  const value = row[key]
  return Array.isArray(value) ? value : []
}
const real = (row: Json, key: string): number => {
  const value = row[key]
  return typeof value === "number" ? value : 0
}
const whole = (value: unknown): number => (typeof value === "number" && value > 0 ? Math.trunc(value) : 0)
const count = (row: Json, key: string): number => whole(row[key])
const flag = (row: Json, key: string): boolean => row[key] === true

/** Пустое не пишется: так меньше кадр и так пишет движок. */
const put = (out: Out, key: string, value: unknown): void => {
  if (value !== undefined && value !== 0 && value !== false) out[key] = value
}
const longest = (a: ReadonlyArray<unknown>, b: ReadonlyArray<unknown>) =>
  Array.from({ length: Math.max(a.length, b.length) }, (_, i) => i)
const rowAt = (rows: ReadonlyArray<unknown>, i: number): Json => (isJson(rows[i]) ? (rows[i] as Json) : {})

function hist(a: Json, b: Json): Out | undefined {
  const rows = [a, b].filter((row) => count(row, "n") > 0)
  if (rows.length === 0) return undefined
  const total = (key: string) => rows.reduce((sum, row) => sum + count(row, key), 0)
  const spans = rows
    .map((row) => ({ from: Math.trunc(real(row, "o")), cells: list(row, "b") }))
    .filter(({ from, cells }) => cells.length > 0 && Math.abs(from) <= OFFSET_MAX)
  const from = spans.length === 0 ? 0 : Math.min(...spans.map((span) => span.from))
  const cells: number[] = Array(Math.max(0, ...spans.map((span) => span.from - from + span.cells.length))).fill(0)
  for (const span of spans) for (const [i, n] of span.cells.entries()) cells[span.from - from + i]! += whole(n)
  const out: Out = {}
  put(out, "n", total("n"))
  put(out, "z", total("z"))
  put(
    out,
    "s",
    rows.reduce((sum, row) => sum + real(row, "s"), 0),
  )
  put(out, "lo", Math.min(...rows.map((row) => real(row, "lo"))))
  put(out, "hi", Math.max(...rows.map((row) => real(row, "hi"))))
  put(out, "o", from)
  if (cells.length > 0) out.b = cells
  return out
}

/** `h` и `m`: гистограмма и сколько ответов не дождались. */
function sample(a: Json, b: Json): Out {
  const out: Out = {}
  put(out, "h", hist(field(a, "h"), field(b, "h")))
  put(out, "m", count(a, "m") + count(b, "m"))
  return out
}

const sampled = (row: Json) => count(field(row, "h"), "n") + count(row, "m") > 0
const stepEmpty = (row: Json) =>
  count(row, "r") === 0 &&
  !sampled(field(row, "w")) &&
  count(field(row, "fw"), "n") === 0 &&
  count(field(row, "rw"), "n") === 0 &&
  !list(row, "s").some((one) => isJson(one) && sampled(one))

const adding = (a: Json, b: Json, out: Out, ...keys: ReadonlyArray<string>) => {
  for (const key of keys) put(out, key, count(a, key) + count(b, key))
}
const highest = (a: Json, b: Json, out: Out, ...keys: ReadonlyArray<string>) => {
  for (const key of keys) put(out, key, Math.max(real(a, key), real(b, key)))
}
const either = (a: Json, b: Json, out: Out, ...keys: ReadonlyArray<string>) => {
  for (const key of keys) put(out, key, flag(a, key) || flag(b, key))
}

function step(a: Json, b: Json): Out {
  const out: Out = {}
  adding(a, b, out, "r", "f")
  const [left, right] = [list(a, "s"), list(b, "s")]
  const samples = longest(left, right).map((i) => sample(rowAt(left, i), rowAt(right, i)))
  if (samples.some(sampled)) out.s = samples
  const reply = sample(field(a, "w"), field(b, "w"))
  if (sampled(reply)) out.w = reply
  put(out, "i", hist(field(a, "i"), field(b, "i")))
  adding(a, b, out, "t", "v")
  put(out, "fw", hist(field(a, "fw"), field(b, "fw")))
  put(out, "rw", hist(field(a, "rw"), field(b, "rw")))
  const [ran, more] = [list(a, "c"), list(b, "c")]
  if (ran.length + more.length > 0) out.c = longest(ran, more).map((i) => whole(ran[i]) + whole(more[i]))
  return out
}

/** Шаги по номеру; чужие ключи и номера не по размеру — в общей строке. */
function steps(rows: ReadonlyArray<Json>): Out | undefined {
  const out: Record<string, Json> = {}
  for (const row of rows)
    for (const [name, value] of Object.entries(row)) {
      if (!isJson(value)) continue
      const key = /^\d+$/u.test(name) && Number(name) < STEPS_MAX ? String(Number(name)) : REST
      out[key] = step(out[key] ?? {}, value)
    }
  const kept = Object.entries(out).filter(([, row]) => !stepEmpty(row))
  return kept.length === 0 ? undefined : Object.fromEntries(kept)
}

/** Замер одного предела: `l` — значение, пришедшее последним. */
function mark(a: Json, b: Json): Out {
  const rows = [a, b].filter((row) => count(row, "n") > 0)
  const out: Out = {}
  const [first, second] = rows
  if (first !== undefined) {
    const last = second !== undefined && count(second, "at") > count(first, "at") ? second : first
    out.n = rows.reduce((sum, row) => sum + count(row, "n"), 0)
    out.s = rows.reduce((sum, row) => sum + real(row, "s"), 0)
    out.lo = Math.min(...rows.map((row) => real(row, "lo")))
    out.hi = Math.max(...rows.map((row) => real(row, "hi")))
    out.l = real(last, "l")
    out.at = count(last, "at")
    put(out, "h", hist(field(first, "h"), second === undefined ? {} : field(second, "h")))
  }
  adding(a, b, out, "m", "x")
  return out
}

function cell(a: Json, b: Json): Out {
  const out: Out = {}
  adding(a, b, out, "r", "f", "u")
  const [left, right] = [list(a, "k"), list(b, "k")]
  if (left.length + right.length > 0) out.k = longest(left, right).map((i) => mark(rowAt(left, i), rowAt(right, i)))
  return out
}

function stage(a: Json | undefined, b: Json): Out {
  const x = a ?? {}
  const out: Out = {}
  put(out, "begin_ms", a === undefined ? count(b, "begin_ms") : Math.min(count(a, "begin_ms"), count(b, "begin_ms")))
  put(out, "steps", steps([field(x, "steps"), field(b, "steps")]))
  adding(x, b, out, "planned", "unsent_dispatch", "unsent_slot", "started", "lost")
  put(out, "win", hist(field(x, "win"), field(b, "win")))
  either(x, b, out, "post")
  adding(x, b, out, "sent", "answered")
  // Секунда недостоверна, если опоздала хоть одна машина.
  either(x, b, out, "any_answer", "invalid", "behind")
  highest(x, b, out, "lateness_ms", "cpu", "thread", "quota_ms", "memory", "retrans")
  adding(x, b, out, "files", "ports", "buffers")
  const [left, right] = [list(x, "scopes"), list(b, "scopes")]
  if (left.length + right.length > 0)
    out.scopes = longest(left, right).map((i) => cell(rowAt(left, i), rowAt(right, i)))
  return out
}

/** Прибавляет к сумме `sum` секунды замеры ещё одной машины. */
export function addEvidence(sum: unknown, part: unknown): Json {
  const a = isJson(sum) ? sum : {}
  const b = isJson(part) ? part : {}
  const out: Out = { k: isJson(sum) ? count(a, "k") : count(b, "k") }
  adding(a, b, out, "in_flight")
  put(out, "in_flight_avg", real(a, "in_flight_avg") + real(b, "in_flight_avg"))
  adding(a, b, out, "busy")
  const silent = [a.silent, b.silent].find((id) => typeof id === "string" && id !== "")
  put(out, "silent", silent)
  // О нехватке судят по той машине, которой не хватает дольше всех.
  const [mine, theirs] = [field(a, "strain"), field(b, "strain")]
  const strain = count(theirs, "n") > count(mine, "n") || !isJson(a.strain) ? theirs : mine
  if (typeof strain.cause === "string") out.strain = { n: count(strain, "n"), cause: strain.cause }
  const [left, right] = [list(a, "totals"), list(b, "totals")]
  const number = (value: unknown) => (typeof value === "number" ? value : 0)
  if (left.length + right.length > 0) out.totals = longest(left, right).map((i) => number(left[i]) + number(right[i]))
  const stages: Record<string, unknown> = { ...field(a, "stages") }
  for (const [id, row] of Object.entries(field(b, "stages"))) {
    const known = stages[id]
    if (isJson(row)) stages[id] = stage(isJson(known) ? known : undefined, row)
  }
  if (Object.keys(stages).length > 0) out.stages = stages
  return out
}

/** Та же сумма, когда скольких-то машин в ней нет: ведущая не закрывает ступень по такой секунде. */
export const withMissing = (sum: Json, missing: number): Json => {
  if (missing === 0) return sum
  const { k, ...rest } = sum
  return { k, missing, ...rest }
}
