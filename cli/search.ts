/**
 * Capacity search (`--search`, a profile's `search`): the range, precision and hold, the SLO the engine judges each
 * stage by (`--slo`), and what `check` refuses before any run. Pure parsing and validation only; the engine decides
 * the next rate (openspec/changes/archive/2026-12-13-own-generator, «Возможности движка: поиск ёмкости»).
 */
import { Result } from "effect"
import {
  ADAPTIVE_HOLD_SHORTEST_SECONDS,
  ADAPTIVE_HOLD_TRANSITION_SECONDS,
  SEARCH_PRECISION,
  searchBoundSeconds,
  searchStageCount,
} from "../shared/load-plan.js"
import { searchFromRefusalText } from "../shared/analysis/search-answer.js"
import { MAX_NOMINAL_RATE } from "./contracts/index.js"
import { parseDurationSeconds } from "./duration.js"
import { parseBounds, type StopBounds, type StopConditions } from "./stop.js"

export type SearchSpec = Readonly<{
  /** The first stage and the ceiling, iterations/s across workflows. */
  fromRps: number
  toRps: number
  /** The search stops once `(firstFail − lastPass) / lastPass` is at most this share. */
  precision: number
  /** A stage passes no earlier than hold.min and runs at most hold.max, in seconds. */
  holdMinSeconds: number
  holdMaxSeconds: number
  /** hold came from the defaults, not from --hold or the profile: a search of rooms then holds 2m..5m. */
  holdDefaulted?: boolean
  /** `rooms`: the scenario has rooms, and from..to count rooms in play at once (room-search). */
  unit?: "rooms"
}>

export const DEFAULT_SEARCH_PRECISION = 0.1
export const DEFAULT_SEARCH_HOLD = { minSeconds: 20, maxSeconds: 120 } as const
/** Three stability windows of 30 s (room-search): a shorter hold.max never passes a stage judged by reply_pXX. */
export const ROOM_SEARCH_SHORTEST_HOLD_SECONDS = 90
/** A search of rooms: games last minutes, and a stage is judged from the moment its rooms are seated. */
export const DEFAULT_ROOM_SEARCH_HOLD = { minSeconds: 120, maxSeconds: 300 } as const

/** `10..2000`: the first stage and the ceiling in iterations/s. */
export function parseSearchRange(raw: string): Result.Result<Readonly<{ fromRps: number; toRps: number }>, string> {
  const match = /^\s*(\d+(?:\.\d+)?)\s*\.\.\s*(\d+(?:\.\d+)?)\s*$/u.exec(raw)
  const fromRps = match ? Number(match[1]) : Number.NaN
  const toRps = match ? Number(match[2]) : Number.NaN
  if (!(fromRps >= 0.001) || !(toRps >= fromRps) || toRps > MAX_NOMINAL_RATE)
    return Result.fail(`from..to in iterations/s with 0.001 <= from <= to <= ${MAX_NOMINAL_RATE}, e.g. 10..2000`)
  return Result.succeed({ fromRps, toRps })
}

/** `10%` or a share such as 0.1, from 1 % to 50 %. */
export function parseSearchPrecision(raw: unknown): Result.Result<number, string> {
  const text = String(raw).trim()
  const percent = /^(\d+(?:\.\d+)?)\s*%$/u.exec(text)
  const share = percent ? Number(percent[1]) / 100 : /^\d*\.\d+$/u.test(text) ? Number(text) : Number.NaN
  return share >= SEARCH_PRECISION.min && share <= SEARCH_PRECISION.max
    ? Result.succeed(share)
    : Result.fail(`a share from ${SEARCH_PRECISION.min * 100}% to ${SEARCH_PRECISION.max * 100}%, e.g. 10% or 0.1`)
}

/** hold.min and hold.max: hold.min at least the 5 s transition, hold.max at least 20 s and hold.min. */
export function checkSearchHold(
  minSeconds: number,
  maxSeconds: number,
): Result.Result<Readonly<{ holdMinSeconds: number; holdMaxSeconds: number }>, string> {
  if (minSeconds < ADAPTIVE_HOLD_TRANSITION_SECONDS)
    return Result.fail(
      `hold.min must be at least ${ADAPTIVE_HOLD_TRANSITION_SECONDS}s (the transition after a rate change)`,
    )
  if (maxSeconds < Math.max(ADAPTIVE_HOLD_SHORTEST_SECONDS, minSeconds))
    return Result.fail(
      `hold.max must be at least ${ADAPTIVE_HOLD_SHORTEST_SECONDS}s (the transition and three stability windows) and at least hold.min`,
    )
  return Result.succeed({ holdMinSeconds: minSeconds, holdMaxSeconds: maxSeconds })
}

/** `20s..120s`: hold.min and hold.max. */
export function parseSearchHold(
  raw: string,
): Result.Result<Readonly<{ holdMinSeconds: number; holdMaxSeconds: number }>, string> {
  const parts = raw.split("..")
  if (parts.length !== 2) return Result.fail("min..max, e.g. 20s..120s")
  const min = parseDurationSeconds(parts[0]!)
  const max = parseDurationSeconds(parts[1]!)
  if (Result.isFailure(min)) return Result.fail(min.failure)
  if (Result.isFailure(max)) return Result.fail(max.failure)
  return checkSearchHold(min.success, max.success)
}

/** What `--slo` sets: the bounds the engine judges every stage by, over all requests. */
export type Slo = StopBounds

/** `--slo "p95<800ms,errors<1%"`: the bounds of `--stop-when`, written as what a stage must keep (`<`). */
export const parseSlo = (input: string): Result.Result<Slo, string> =>
  parseBounds(input, {
    flag: "--slo",
    sign: "<",
    example: "p95<800ms,errors<1%, first_event_p95<2s, tpot_p95<50ms or reply_p95<300ms",
  })

/**
 * Why the first stage could not be judged: `from × (hold.max − 5 s)` iterations are fewer than every SLO condition
 * needs (the latency percentile and the error share: 73 for p95, 381 for p99 or errors<1%) and 150 (three stability
 * windows of 50). The same rule refuses `POST /runs` (`searchFromRefusalText` in shared/analysis/search-answer.ts).
 */
export function searchFromRefusal(
  search: SearchSpec,
  stop: StopConditions,
  streamTimeoutSeconds?: number,
): string | undefined {
  const refused = searchFromRefusalText(search, stop.conditions, streamTimeoutSeconds)
  return refused === undefined ? undefined : `search: ${refused}`
}

/** The plan's `search` block: rates in thousandths of an iteration/s. */
export const planSearchOf = (search: SearchSpec) => ({
  fromMilli: Math.round(search.fromRps * 1000),
  toMilli: Math.round(search.toRps * 1000),
  precision: search.precision,
  ...(search.unit === "rooms" ? { unit: "rooms" as const } : {}),
})

/**
 * A search of a scenario with rooms counts rooms in play at once (room-search): whole numbers 1 <= from <= to, and,
 * unless --hold or the profile set it, a hold of 2m..5m.
 */
export function roomSearchOf(search: SearchSpec): Result.Result<SearchSpec, string> {
  if (!Number.isInteger(search.fromRps) || !Number.isInteger(search.toRps) || search.fromRps < 1)
    return Result.fail(
      `A search of rooms counts games in play at once: from and to are whole numbers with 1 <= from <= to, e.g. --search 2..16 (got ${search.fromRps}..${search.toRps})`,
    )
  const hold =
    search.holdDefaulted === true
      ? { holdMinSeconds: DEFAULT_ROOM_SEARCH_HOLD.minSeconds, holdMaxSeconds: DEFAULT_ROOM_SEARCH_HOLD.maxSeconds }
      : {}
  const holdMax = hold.holdMaxSeconds ?? search.holdMaxSeconds
  if (holdMax < ROOM_SEARCH_SHORTEST_HOLD_SECONDS)
    return Result.fail(
      `A stage of rooms is judged by three windows of at least 30s after its rooms are seated: hold.max must be at least ${ROOM_SEARCH_SHORTEST_HOLD_SECONDS}s, got ${holdMax}s (--hold, default ${DEFAULT_ROOM_SEARCH_HOLD.minSeconds}s..${DEFAULT_ROOM_SEARCH_HOLD.maxSeconds}s)`,
    )
  return Result.succeed({ ...search, ...hold, unit: "rooms" })
}

/** How many stages the engine plans at most, and the longest the search may take without setup and teardown. */
export const searchStages = (search: SearchSpec): number => searchStageCount(planSearchOf(search))
export const searchSeconds = (search: SearchSpec): number =>
  searchBoundSeconds(planSearchOf(search), search.holdMaxSeconds)

/** `10..2000 it/s, precision 10%, hold 20s..120s`. */
export const describeSearch = (search: SearchSpec, units?: Readonly<{ many: string }>): string =>
  search.unit === "rooms"
    ? `${search.fromRps}..${search.toRps} ${units?.many ?? "rooms"} in play at once, hold ${search.holdMinSeconds}s..${search.holdMaxSeconds}s after they are seated (up to 180s)`
    : `${search.fromRps}..${search.toRps} it/s, precision ${+(search.precision * 100).toFixed(2)}%, hold ${search.holdMinSeconds}s..${search.holdMaxSeconds}s`
