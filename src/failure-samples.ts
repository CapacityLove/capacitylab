// Образцы провалов (`capacitylab.failure-samples/1`) нескольких машин прогона — одним файлом, по правилу движка: у
// каждой причины остаются самые ранние `per_step` запросов, на прогон — не больше 200 запросов и 4 МиБ.
import { Option, Schema } from "effect"
import type { Summary } from "../shared/analysis/summary"

const MAX_REQUESTS = 200
/** 4 МиБ движка без места, которое он откладывает под первую и последнюю записи. */
const MAX_BYTES = 4 * 1024 * 1024 - 64 * 1024

const { String: Str, Finite: Num, optionalKey, Literal } = Schema
const cause = { workflow: Str, step: Str, reason: optionalKey(Str), check: optionalKey(Str) }
const Cause = Schema.Struct({ ...cause, count: Num, captured: Num, per_step: Num })
type Cause = typeof Cause.Type
const Request = Schema.Struct({ type: Literal("request"), t_ms: Num, ...cause })
/** Сообщение сессии: стоит перед своим запросом и живёт вместе с ним. */
const Letter = Schema.Struct({ type: Literal("message"), t_ms: Num })
const Entry = Schema.Union([
  Letter,
  Schema.Struct({ type: Literal("journal"), started_at: Str }),
  Request,
  Schema.Struct({ type: Literal("end"), outcome: optionalKey(Str), failures: Schema.Array(Cause) }),
])
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Str, Schema.Json)))
const decodeEntry = Schema.decodeUnknownOption(Entry)

type Fields = Readonly<Record<string, Schema.Json>>
type Kept = {
  readonly at: number
  readonly key: string
  readonly size: number
  readonly fields: Fields
  readonly letters: ReadonlyArray<{ readonly at: number; readonly size: number; readonly fields: Fields }>
}
export type FailureSamples = {
  readonly header: Fields | undefined
  /** Начало прогона: самая ранняя из машин. */
  readonly startedAt: number
  readonly end: Fields
  readonly causes: ReadonlyMap<string, Cause>
  readonly kept: readonly Kept[]
}
export const NO_SAMPLES: FailureSamples = {
  header: undefined,
  startedAt: Infinity,
  end: {},
  causes: new Map(),
  kept: [],
}

const keyOf = (row: Pick<Cause, "workflow" | "step" | "reason" | "check">) =>
  JSON.stringify([row.workflow, row.step, row.reason ?? "", row.check ?? ""])

/** Самые ранние запросы в пределах причин и прогона; за первым, что не поместился, не берётся ничего. */
function earliest(all: readonly Kept[], causes: ReadonlyMap<string, Cause>): Kept[] {
  const taken = new Map<string, number>()
  const out: Kept[] = []
  let bytes = 0
  for (const item of all.toSorted((a, b) => a.at - b.at)) {
    const n = taken.get(item.key) ?? 0
    if (n >= (causes.get(item.key)?.per_step ?? 1)) continue
    bytes += item.size
    if (out.length === MAX_REQUESTS || bytes > MAX_BYTES) break
    taken.set(item.key, n + 1)
    out.push(item)
  }
  return out
}

/** Вливает присланное одной машиной: один или несколько файлов подряд (setup, нагрузка, teardown). */
export function addSamples(before: FailureSamples, text: string): FailureSamples {
  const causes = new Map(before.causes)
  const all = [...before.kept]
  let { header, startedAt, end } = before
  let base = 0
  let letters: Kept["letters"] = []
  for (const line of text.split("\n")) {
    const fields = Option.getOrUndefined(decodeLine(line))
    const entry = fields === undefined ? undefined : Option.getOrUndefined(decodeEntry(fields))
    if (fields === undefined || entry === undefined) continue
    if (entry.type === "journal") {
      base = Date.parse(entry.started_at) || 0
      header ??= fields
      startedAt = Math.min(startedAt, base)
    } else if (entry.type === "message") {
      letters = [...letters, { at: base + entry.t_ms, size: line.length, fields }]
    } else if (entry.type === "request") {
      const size = letters.reduce((sum, letter) => sum + letter.size, line.length)
      all.push({ at: base + entry.t_ms, key: keyOf(entry), size, fields, letters })
      letters = []
    } else {
      end = fields
      for (const row of entry.failures) {
        const known = causes.get(keyOf(row))
        causes.set(keyOf(row), known === undefined ? row : { ...known, count: known.count + row.count })
      }
    }
  }
  return { header, startedAt, end, causes, kept: earliest(all, causes) }
}

/** `captured` сводки. */
export function samplesTotals({ causes, kept }: FailureSamples): NonNullable<Summary["captured"]> {
  const wanted = [...causes.values()].reduce((sum, row) => sum + Math.min(row.count, row.per_step), 0)
  return {
    requests: kept.length,
    dropped: Math.max(0, wanted - kept.length),
    bytes: kept.reduce((sum, item) => sum + item.size, 0),
  }
}

export function renderSamples(samples: FailureSamples): string {
  const { header, startedAt, end, causes, kept } = samples
  if (header === undefined) return ""
  const counts = Map.groupBy(kept, (item) => item.key)
  const { dropped } = samplesTotals(samples)
  const rows: Fields[] = [
    { ...header, started_at: new Date(startedAt).toISOString() },
    ...kept.flatMap(({ at, fields, letters }) =>
      [...letters, { at, fields }].map((row) => ({
        ...row.fields,
        t_ms: Math.round((row.at - startedAt) * 1000) / 1000,
      })),
    ),
    {
      ...end,
      records: kept.reduce((sum, { letters }) => sum + letters.length + 1, 2),
      dropped,
      truncated: dropped > 0,
      failures: [...causes].map(([key, row]) => ({ ...row, captured: counts.get(key)?.length ?? 0 })),
    },
  ]
  return rows.map((row, seq) => `${JSON.stringify({ ...row, seq })}\n`).join("")
}
