// Одна запись длительности для всех полей LOAD/ и флагов: `500ms`, `30s`, `1m30s`, `1.5h`, `2h`, `1d`.
import { Result } from "effect"

const UNITS = ["d", "h", "m", "s", "ms"] as const
const UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000, ms: 1 } as const
const TEXT = /^(?:\d+(?:\.\d+)?(?:ms|d|h|m|s))+$/u
const PART = /(\d+(?:\.\d+)?)(ms|d|h|m|s)/gu

/** Голое число секунд: старые поля принимают его с предупреждением. */
const BARE = /^\d+$/u
export const isBareDuration = (raw: string | number) => BARE.test(String(raw).trim())

/** Миллисекунды; `undefined` — не длительность: чужая единица, повтор, единицы не по убыванию, доля миллисекунды. */
export function durationMs(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined
  const text = raw.trim()
  if (!TEXT.test(text)) return undefined
  let last = -1
  let total = 0
  for (const [, amount, unit] of text.matchAll(PART)) {
    const rank = UNITS.indexOf(unit as (typeof UNITS)[number])
    if (rank <= last) return undefined
    last = rank
    total += Number(amount) * UNIT_MS[unit as keyof typeof UNIT_MS]
  }
  // 1.1s — это 1100.0000000000002 мс.
  const whole = Math.round(total)
  return Number.isSafeInteger(whole) && Math.abs(total - whole) < 1e-6 ? whole : undefined
}

/** `2s` или диапазон `1s-5s`, мс. */
export function durationRangeMs(raw: unknown): readonly [min: number, max: number] | undefined {
  if (typeof raw !== "string") return undefined
  const parts = raw.trim().split("-")
  if (parts.length > 2) return undefined
  const min = durationMs(parts[0])
  const max = parts.length === 1 ? min : durationMs(parts[1])
  return min === undefined || max === undefined ? undefined : [min, max]
}

/** Целые секунды, не меньше 1; голое число — секунды. */
export function parseDurationSeconds(raw: string | number): Result.Result<number, string> {
  const ms = isBareDuration(raw) ? Number(raw) * 1000 : durationMs(raw)
  if (ms === undefined) return Result.fail(`Invalid duration "${raw}" (use e.g. 30s, 1m30s, 1.5h or 1d)`)
  if (ms % 1000 !== 0)
    return Result.fail(`Duration "${raw}" is not a whole number of seconds: use e.g. ${Math.ceil(ms / 1000)}s`)
  const seconds = ms / 1000
  if (!Number.isSafeInteger(seconds) || seconds < 1) return Result.fail(`Duration must be at least 1s, got "${raw}"`)
  return Result.succeed(seconds)
}

/** То же для новых полей: без единицы — ошибка. */
export const parseUnitSeconds = (raw: string | number): Result.Result<number, string> =>
  isBareDuration(raw) ? Result.fail(`"${raw}" has no unit: write ${raw}s`) : parseDurationSeconds(raw)
