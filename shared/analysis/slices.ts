// Свёртка строк с метками: остаются `limit` сочетаний с наименьшим местом (устойчивым хешем), остальные — в `other`.
// Правило не зависит от порядка, поэтому части, ужатые по-разному, складываются точно. Тот же алгоритм в движке —
// src/summary/slices.blood, общие примеры — oracle/summary/slices.json (копия в test/fixtures).
import { addHistograms, histogramQuantile, type Histogram } from "./histogram"
import {
  type CustomMetric,
  EXTRA_ROWS_MAX,
  type HopRow,
  type LabelSet,
  type MetricCell,
  type ServerTiming,
} from "./summary"

type LabelRow = LabelSet["rows"][number]
type LabelTotals = NonNullable<LabelSet["other"]>

const EXAMPLES = 3
const DIGITS = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
const MARKS = 64
const FREE = 1n << 63n
const u64 = (value: bigint): bigint => BigInt.asUintN(64, value)
const encoder = new TextEncoder()

/** FNV-1a 64 с версией правила впереди и перемешиванием в конце: `slice_hash` движка. */
export function hashPlace(names: readonly string[], v: readonly string[]): bigint {
  const bytes = [1, ...v.flatMap((value, i) => [...encoder.encode(`${names[i] ?? ""}\x1f${value}\x1e`)])]
  let h = bytes.reduce((hash, byte) => u64((hash ^ BigInt(byte)) * 0x100000001b3n), 0xcbf29ce484222325n)
  h = u64((h ^ (h >> 30n)) * 0xbf58476d1ce4e5b9n)
  h = u64((h ^ (h >> 27n)) * 0x94d049bb133111ebn)
  return h ^ (h >> 31n)
}

function markOf(hash: bigint): readonly [slot: number, rank: number] {
  const first = hash.toString(2).padStart(64, "0").indexOf("1", 6)
  return [Number(hash >> 58n), first === -1 ? 59 : first - 5]
}

/** Сколько разных сочетаний встретилось (HyperLogLog на 64 счётчиках). */
function estimate(marks: readonly number[]): number {
  const empty = marks.filter((mark) => mark === 0).length
  const raw = (0.709 * MARKS * MARKS) / marks.reduce((sum, mark) => sum + 2 ** -mark, 0)
  return Math.round(raw <= 2.5 * MARKS && empty > 0 ? MARKS * Math.log(MARKS / empty) : raw)
}

const present = <A>(values: ReadonlyArray<A | undefined>): A[] => values.filter((value) => value !== undefined)
/** Как `fine` движка: миллионные доли. */
const fine = (value: number) => (Math.abs(value) < 1e9 ? Math.round(value * 1e6) / 1e6 : value)

/** Клетки своей метрики вместе; `last` — самая поздняя запись, без гистограммы перцентиль — худший из известных. */
export function sumCells(cells: ReadonlyArray<MetricCell>): MetricCell {
  const join = (key: keyof Omit<MetricCell, "hist">, of: (values: number[]) => number) => {
    const values = present(cells.map((cell) => cell[key]))
    return values.length === 0 ? {} : { [key]: of(values) }
  }
  const add = (values: number[]) => values.reduce((a, b) => a + b, 0)
  const late = present(cells.map((cell) => (cell.last === undefined ? undefined : cell))).reduce<
    MetricCell | undefined
  >((best, cell) => (best === undefined || (cell.last_at_s ?? 0) > (best.last_at_s ?? 0) ? cell : best), undefined)
  const filled = cells.filter((cell) => cell.p50 !== undefined)
  const hists = present(filled.map((cell) => cell.hist))
  const hist = filled.length > 0 && hists.length === filled.length ? addHistograms(hists) : undefined
  const low = Math.min(...present(cells.map((cell) => cell.min)))
  const high = Math.max(...present(cells.map((cell) => cell.max)))
  const at = (key: "p50" | "p95" | "p99", q: number) => {
    const read = filled.length > 1 && hist !== undefined ? histogramQuantile(hist, q) : undefined
    return read === undefined
      ? join(key, (values) => Math.max(...values))
      : { [key]: fine(Math.min(Math.max(read, low), high)) }
  }
  return {
    count: add(cells.map((cell) => cell.count)),
    ...join("invalid", add),
    ...join("sum", (values) => values.reduce((a, b) => fine(a + b), 0)),
    ...join("min", (values) => Math.min(...values)),
    ...join("max", (values) => Math.max(...values)),
    ...(late?.last === undefined ? {} : { last: late.last }),
    ...(late?.last_at_s === undefined ? {} : { last_at_s: late.last_at_s }),
    ...join("true", add),
    ...at("p50", 0.5),
    ...at("p95", 0.95),
    ...at("p99", 0.99),
    ...(hist === undefined ? {} : { hist }),
  }
}

export const mergeCustom = (rows: ReadonlyArray<CustomMetric>): CustomMetric[] =>
  [...Map.groupBy(rows, (row) => row.name).values()].map((group) => {
    const { name, kind, unit } = group[0]!
    const stages = [
      ...Map.groupBy(
        group.flatMap((row) => row.stages ?? []),
        (row) => row.stage,
      ),
    ].map(([stage, cells]) => ({ stage, value: sumCells(cells.map(({ value }) => value)) }))
    return {
      name,
      kind,
      ...(unit === undefined ? {} : { unit }),
      value: sumCells(group.map(({ value }) => value)),
      ...(stages.length === 0 ? {} : { stages }),
    }
  })

/** Сумма строк; гистограммы нет хоть у одной — её нет и у суммы, а перцентиль — худший из известных. */
function sumTotals(rows: ReadonlyArray<LabelTotals>): LabelTotals {
  const cells = present(rows.map((row) => row.value))
  const hists = rows.flatMap((row): Histogram[] => (row.hist === undefined ? [] : [row.hist]))
  const hist = hists.length === rows.length ? addHistograms(hists) : undefined
  const max_ms = Math.max(...rows.map((row) => row.max_ms))
  const at = (key: "p50_ms" | "p95_ms" | "p99_ms", q: number) => {
    const read = rows.length > 1 && hist !== undefined ? histogramQuantile(hist, q) : undefined
    return read === undefined ? Math.max(...rows.map((row) => row[key])) : Math.min(read, max_ms)
  }
  return {
    requests: rows.reduce((sum, row) => sum + row.requests, 0),
    failed: rows.reduce((sum, row) => sum + row.failed, 0),
    p50_ms: at("p50_ms", 0.5),
    p95_ms: at("p95_ms", 0.95),
    p99_ms: at("p99_ms", 0.99),
    max_ms,
    ...(hist === undefined ? {} : { hist }),
    ...(cells.length === 0 ? {} : { value: sumCells(cells) }),
  }
}

const byPlace = (a: { readonly place: bigint }, b: { readonly place: bigint }) =>
  a.place < b.place ? -1 : a.place > b.place ? 1 : 0

/** Один набор из наборов частей. */
export function mergeLabelSets(sets: ReadonlyArray<LabelSet>): LabelSet {
  const { of, kind, names } = sets[0]!
  const limit = Math.min(...sets.map((set) => set.limit))
  const cuts = sets.flatMap(({ folded }) => (folded?.cut === undefined ? [] : [BigInt(`0x${folded.cut}`)]))
  const marks = Array.from({ length: MARKS }, (_, i) =>
    Math.max(0, ...sets.map(({ folded }) => (folded === undefined ? 0 : DIGITS.indexOf(folded.marks[i] ?? "0")))),
  )
  const merged = [
    ...Map.groupBy(
      sets.flatMap((set) => set.rows),
      (row) => row.v.join("\x1f"),
    ).values(),
  ]
    .map((group) => {
      const { v, pinned } = group[0]!
      const hash = hashPlace(names, v)
      const [slot, rank] = markOf(hash)
      marks[slot] = Math.max(marks[slot]!, rank)
      const row: LabelRow = { v, ...(pinned === undefined ? {} : { pinned }), ...sumTotals(group) }
      return { row, hash: hash >> 1n, place: pinned === true ? hash >> 1n : (hash >> 1n) | FREE }
    })
    .sort(byPlace)
  const least = cuts.reduce<bigint | undefined>((min, cut) => (min === undefined || cut < min ? cut : min), undefined)
  const kept = merged.filter(({ place }, i) => i < limit && (least === undefined || place < least))
  const dropped = merged.slice(kept.length)
  const cut = dropped[0] !== undefined && (least === undefined || dropped[0].place < least) ? dropped[0].place : least
  const rest = [
    ...dropped.map(({ row: { v: _v, pinned: _pinned, ...row } }) => row),
    ...sets.flatMap(({ other }) => other ?? []),
  ]
  const examples = [
    ...new Map(
      [
        ...dropped.map(({ hash, row }) => ({ place: hash, v: row.v })),
        ...sets.flatMap(({ folded }) => (folded?.examples ?? []).map((v) => ({ place: hashPlace(names, v) >> 1n, v }))),
      ].map((example) => [example.place, example]),
    ).values(),
  ]
    .sort(byPlace)
    .slice(0, limit === 0 ? 0 : EXAMPLES)
    .map(({ v }) => v)
  return {
    of,
    kind,
    names,
    limit,
    rows: kept.toSorted((a, b) => b.row.requests - a.row.requests || byPlace(a, b)).map(({ row }) => row),
    ...(rest.length === 0
      ? {}
      : {
          other: sumTotals(rest),
          folded: {
            values: Math.max(estimate(marks) - kept.length, examples.length),
            ...(examples.length === 0 ? {} : { examples }),
            ...(cut === undefined ? {} : { cut: cut.toString(16).padStart(16, "0") }),
            marks: marks.map((mark) => DIGITS[mark]).join(""),
          },
        }),
  }
}

// Server-Timing и переходы: строки шага с пределом на список, src/summary/extra.blood движка.

const SERVER_NAMES = 8
type Times = Readonly<{ med_ms: number; p95_ms: number; p99_ms: number; hist?: Histogram }>
const timesOf = (rows: ReadonlyArray<Times & { readonly count: number }>): Times => {
  const { p50_ms, p95_ms, p99_ms, hist } = sumTotals(
    rows.map(({ med_ms, p95_ms, p99_ms, hist, count }) => ({
      ...{ p50_ms: med_ms, p95_ms, p99_ms, max_ms: Infinity, requests: count, failed: 0 },
      ...(hist === undefined ? {} : { hist }),
    })),
  )
  return { med_ms: p50_ms, p95_ms, p99_ms, ...(hist === undefined ? {} : { hist }) }
}

/** Строк на шаг, чтобы все шаги поместились в общий предел. */
const rowsPerStep = (rows: ReadonlyArray<{ readonly step: string }>, most: number): number =>
  rows.length <= EXTRA_ROWS_MAX
    ? most
    : Math.min(most, Math.max(1, Math.floor(EXTRA_ROWS_MAX / new Set(rows.map((row) => row.step)).size)))
const byStep = <Row extends { readonly step: string }>(rows: ReadonlyArray<Row>): Row[][] => [
  ...Map.groupBy(rows, (row) => row.step).values(),
]

export function mergeServerTiming(rows: ReadonlyArray<ServerTiming>): ServerTiming[] {
  const all = [...Map.groupBy(rows, (row) => `${row.step}\n${row.name}`).values()].map(
    (group): ServerTiming => ({
      step: group[0]!.step,
      name: group[0]!.name,
      n: group.reduce((sum, row) => sum + row.n, 0),
      ...timesOf(group.map((row) => ({ ...row, count: row.n }))),
    }),
  )
  const place = (row: ServerTiming) => hashPlace(["name"], [row.name])
  const kept = byStep(all).flatMap((group) =>
    group.toSorted((a, b) => (place(a) < place(b) ? -1 : 1)).slice(0, SERVER_NAMES),
  )
  const each = rowsPerStep(kept, SERVER_NAMES)
  return byStep(kept)
    .flatMap((group) => group.slice(0, each).toSorted((a, b) => (a.name < b.name ? -1 : 1)))
    .slice(0, EXTRA_ROWS_MAX)
}

function sumHops(rows: ReadonlyArray<HopRow>): HopRow {
  const statuses: Record<string, number> = {}
  for (const row of rows)
    for (const [code, n] of Object.entries(row.statuses ?? {})) statuses[code] = (statuses[code] ?? 0) + n
  const { step, hop, kind } = rows[0]!
  return {
    step,
    hop,
    ...(kind === undefined ? {} : { kind }),
    requests: rows.reduce((sum, row) => sum + row.requests, 0),
    ...(Object.keys(statuses).length === 0 ? {} : { statuses }),
    ...timesOf(rows.map((row) => ({ ...row, count: row.requests }))),
  }
}

/** Не поместившиеся переходы вливаются в последнюю оставшуюся строку своего шага. */
export function mergeHops(rows: ReadonlyArray<HopRow>): HopRow[] {
  const all = [...Map.groupBy(rows, (row) => `${row.step}\n${row.hop}\n${row.kind ?? ""}`).values()].map(sumHops)
  const each = rowsPerStep(all, EXTRA_ROWS_MAX)
  return byStep(all)
    .flatMap((group) => {
      const sorted = group.toSorted((a, b) => a.hop - b.hop || ((a.kind ?? "") < (b.kind ?? "") ? -1 : 1))
      return sorted.length <= each ? sorted : [...sorted.slice(0, each - 1), sumHops(sorted.slice(each - 1))]
    })
    .slice(0, EXTRA_ROWS_MAX)
}
