// Данные базы для выводов между прогонами (run-comparison): один сборщик для Worker (приёмка
// результата, `summary.previous`) и для сравнения произвольной пары (API, кабинет). Чистые функции.
import { downscale } from "./histogram.js"
import { measuredStages } from "./measured.js"
import type { StageSummary, Summary } from "./summary.js"
import { analyzeStaircase, type HeldInput, heldStagesOf } from "./staircase.js"
import type { StopCondition } from "../load-plan.js"

export type PreviousRun = NonNullable<Summary["previous"]>
/** Поля снимка, которые берутся из самой сводки базы (без выбора базы и признаков сравнимости). */
export type PreviousDetails = Pick<
  PreviousRun,
  | "dns_select"
  | "variables"
  | "environment"
  | "preview"
  | "requests"
  | "operations_requests"
  | "operations_failed"
  | "failure_reasons"
  | "cache_share"
  | "timing_p95"
  | "timing_version"
  | "stages"
  | "stepped"
  | "workflows_iterations"
  | "operations_p99"
  | "workflows_p99"
  | "iterations_rate"
  | "limit_fail_rps"
  | "search_precision"
  | "stream"
  | "websocket"
  | "voice"
  | "engine"
  | "measured"
>

/** Начатых итераций в секунду за всю нагрузку. */
export const iterationsRate = (summary: Pick<Summary, "business_operations" | "duration_s">): number | undefined =>
  summary.business_operations === undefined || summary.duration_s <= 0
    ? undefined
    : summary.business_operations / summary.duration_s

const MAX_STAGES = 20
/** Как в `failures[].reasons`: причину, обрезанную у базы, правило сочло бы новой. */
const MAX_REASONS = 32
/** Гистограммы удержаний ужаты сильнее общей: их до двадцати. */
const STAGE_HIST_SCALE = 3
const HIST_SCALE = 4

type Conditions = ReadonlyArray<StopCondition> | undefined

/**
 * Выдержанные удержания (ступени с постоянной частотой): частота, ответы, p95 и гистограмма. Ступени перегрузки
 * и разгона не берутся: их p95 зависит от того, как далеко зашёл поиск, а не от релиза.
 */
export function holdStagesOf(summary: HeldInput, conditions: Conditions): NonNullable<PreviousRun["stages"]> {
  return heldHoldsOf(summary, conditions)
    .slice(0, MAX_STAGES)
    .map((stage) => ({
      rate: stage.target_rps,
      requests: stage.requests,
      p95: stage.latency_ms.p95,
      ...(stage.latency_hist === undefined ? {} : { latency_hist: downscale(stage.latency_hist, STAGE_HIST_SCALE) }),
    }))
}

/** Те же удержания ступенями сводки, с исходной гистограммой. */
export const heldHoldsOf = (summary: HeldInput, conditions: Conditions): ReadonlyArray<StageSummary> =>
  heldStagesOf(summary, conditions).filter((stage) => stage.start_rps === stage.target_rps)

/**
 * Первая частота, на которой цель сорвалась: у поиска — наименьшая с решением `fail` (не `inconclusive` и не
 * `target_stop`: это не провал по SLO), у лестницы — ступень-предел. Вместе с выдержанной частотой — интервал,
 * в котором лежит предел.
 */
export function limitFailRpsOf(summary: HeldInput, conditions: Conditions): number | undefined {
  const stages = summary.stages ?? []
  if (summary.search !== undefined) {
    const failed = summary.search.decisions
      .filter((d) => d.outcome === "fail")
      .flatMap((d) => {
        const rate = d.rps ?? stages.find((stage) => stage.id === d.stage)?.target_rps
        return rate === undefined ? [] : [rate]
      })
    return failed.length === 0 ? undefined : Math.min(...failed)
  }
  return measuredStages(stages).length < 2 ? undefined : analyzeStaircase(summary, conditions).breaker?.stage.target_rps
}

/** Ступенчатая сводка: лестница или поиск. Её числа целиком включают ступени перегрузки. */
export const isStepped = (summary: Pick<Summary, "stages" | "search">): boolean =>
  summary.search !== undefined || measuredStages(summary.stages).length > 1

const topReasons = (reasons: Readonly<Record<string, number>>): Record<string, number> =>
  Object.fromEntries(
    Object.entries(reasons)
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_REASONS),
  )

/** Число запросов по операциям: из `operations`, а у кого нет — из `failures`. */
export function operationRequestsOf(summary: Pick<Summary, "operations" | "failures">): Record<string, number> {
  const out: Record<string, number> = {}
  for (const row of summary.failures ?? []) out[row.operation] = row.requests
  for (const row of summary.operations ?? []) out[row.operation] = row.requests
  return out
}

const nonEmpty = <K extends string, V>(key: K, record: Record<string, V>): { [P in K]?: Record<string, V> } =>
  (Object.keys(record).length === 0 ? {} : { [key]: record }) as { [P in K]?: Record<string, V> }

/** Сборка движка одной строкой: «blood 0.4.0». */
export const engineName = (engine: NonNullable<Summary["engine"]>): string => `${engine.name} ${engine.version}`

/** Данные сводки базы, нужные правилам между прогонами. */
export function previousDetailsOf(summary: Summary, conditions: Conditions): PreviousDetails {
  const failures = Object.fromEntries(
    (summary.failures ?? []).filter((row) => row.failed > 0).map((row) => [row.operation, topReasons(row.reasons)]),
  )
  const cache = Object.fromEntries(
    (summary.cache_hits ?? [])
      .filter((row) => row.requests > 0)
      .map((row) => [row.operation, Math.round((row.hits / row.requests) * 1000) / 1000]),
  )
  const stages = holdStagesOf(summary, conditions)
  const rate = iterationsRate(summary)
  const fail = limitFailRpsOf(summary, conditions)
  const stream = summary.stream
  const timing = summary.timing_ms
  const ws = summary.websocket
  const voice = summary.voice
  const { engine } = summary
  return {
    ...(engine === undefined ? {} : { engine: engineName(engine) }),
    ...(summary.measured === undefined ? {} : { measured: true as const }),
    ...(summary.dns_select === undefined ? {} : { dns_select: summary.dns_select }),
    ...(summary.variables === undefined ? {} : { variables: summary.variables }),
    ...(summary.environment === undefined ? {} : { environment: summary.environment }),
    ...(summary.preview === undefined ? {} : { preview: summary.preview }),
    requests: summary.requests,
    ...nonEmpty("operations_requests", operationRequestsOf(summary)),
    ...nonEmpty(
      "operations_failed",
      Object.fromEntries(
        (summary.failures ?? []).filter((row) => row.failed > 0).map((row) => [row.operation, row.failed]),
      ),
    ),
    // Операции без ошибок тоже известны базе (`operations_requests`): у них причин нет.
    ...nonEmpty("failure_reasons", failures),
    ...nonEmpty("cache_share", cache),
    ...(summary.timing_version === undefined ? {} : { timing_version: summary.timing_version }),
    ...(timing === undefined
      ? {}
      : {
          timing_p95: {
            ...(timing.dial === undefined ? {} : { dial: timing.dial.p95 }),
            wait: timing.wait.p95,
            receive: timing.receive.p95,
          },
        }),
    ...(stages.length === 0 ? {} : { stages }),
    ...(isStepped(summary) ? { stepped: true as const } : {}),
    ...nonEmpty(
      "workflows_iterations",
      Object.fromEntries((summary.workflows ?? []).map((row) => [row.workflow, row.iterations])),
    ),
    ...nonEmpty(
      "operations_p99",
      Object.fromEntries((summary.operations ?? []).map((row) => [row.operation, row.latency_ms.p99])),
    ),
    ...nonEmpty(
      "workflows_p99",
      Object.fromEntries((summary.workflows ?? []).map((row) => [row.workflow, row.duration_ms.p99])),
    ),
    ...(rate === undefined ? {} : { iterations_rate: rate }),
    ...(fail === undefined ? {} : { limit_fail_rps: fail }),
    ...(summary.search === undefined ? {} : { search_precision: summary.search.precision }),
    ...(stream === undefined || (stream.first_text_ms ?? stream.first_event_ms) === undefined || stream.requests === 0
      ? {}
      : {
          stream: {
            requests: stream.requests,
            first_text_ms: (stream.first_text_ms ?? stream.first_event_ms)!,
            ...(stream.first_text_ms === undefined
              ? { first_event: true as const }
              : { first_event_ms: stream.first_event_ms }),
            ...((stream.first_text_hist ?? stream.first_event_hist) === undefined
              ? {}
              : { first_text_hist: downscale((stream.first_text_hist ?? stream.first_event_hist)!, HIST_SCALE) }),
            ...(stream.tpot_ms === undefined
              ? {}
              : { tpot_ms: stream.tpot_ms, tpot_streams: Math.max(0, stream.requests - (stream.no_tpot ?? 0)) }),
            ...(stream.tpot_hist === undefined ? {} : { tpot_hist: downscale(stream.tpot_hist, HIST_SCALE) }),
            ...(stream.finish === undefined ? {} : { finish: stream.finish }),
          },
        }),
    ...(ws === undefined || ws.messages === 0 ? {} : { websocket: { messages: ws.messages, reply_ms: ws.reply_ms } }),
    ...(voice === undefined || voice.turns === 0
      ? {}
      : {
          voice: {
            turns: voice.turns,
            no_audio: voice.no_audio,
            timeout: voice.timeout,
            turn_ms: voice.turn_ms,
            ...(voice.turn_hist === undefined ? {} : { turn_hist: downscale(voice.turn_hist, HIST_SCALE) }),
          },
        }),
  }
}

/** Что из спеки прогона нужно, чтобы назвать различия пары: теги и время старта. */
export type SpecFacts = {
  readonly tags?: ReadonlyArray<string>
  readonly createdAt: number
}

/** Теги `key=value`: ключ → значение (первое при повторе ключа). */
function keyedTags(tags: ReadonlyArray<string> | undefined): Map<string, string> {
  const out = new Map<string, string>()
  for (const tag of tags ?? []) {
    const at = tag.indexOf("=")
    if (at <= 0) continue
    const key = tag.slice(0, at)
    if (!out.has(key)) out.set(key, tag.slice(at + 1))
  }
  return out
}

/** Теги без `=` (`release`, `v1.4.2`): их сравнивают как множества. */
const bareTags = (tags: ReadonlyArray<string> | undefined): Set<string> =>
  new Set((tags ?? []).filter((tag) => tag.indexOf("=") <= 0))

const HOUR_MS = 3_600_000

/**
 * Чем база отличалась от прогона по спеке; undefined — ничем из этого. Теги `key=value` сводятся в пары по ключу,
 * остальные — в одну строку `tags`: что было только у базы и что только у прогона.
 */
export function differsOf(base: SpecFacts, run: SpecFacts): PreviousRun["differs"] {
  const baseTags = keyedTags(base.tags)
  const runTags = keyedTags(run.tags)
  const keyed = [...new Set([...baseTags.keys(), ...runTags.keys()])]
    .filter((key) => baseTags.get(key) !== runTags.get(key))
    .map((key) => ({
      key,
      ...(baseTags.has(key) ? { base: baseTags.get(key)! } : {}),
      ...(runTags.has(key) ? { run: runTags.get(key)! } : {}),
    }))
  const [baseBare, runBare] = [bareTags(base.tags), bareTags(run.tags)]
  const onlyBase = [...baseBare]
    .filter((tag) => !runBare.has(tag))
    .join(", ")
    .slice(0, 64)
  const onlyRun = [...runBare]
    .filter((tag) => !baseBare.has(tag))
    .join(", ")
    .slice(0, 64)
  const bare =
    onlyBase === "" && onlyRun === ""
      ? []
      : [{ key: "tags", ...(onlyBase === "" ? {} : { base: onlyBase }), ...(onlyRun === "" ? {} : { run: onlyRun }) }]
  const tags = [...keyed, ...bare].slice(0, 10)
  // Время суток: разница по часам UTC на круге 24 ч, от 6 ч (день недели не пишем: у ежедневного CI он другой всегда).
  const hourOf = (ms: number) => (ms / HOUR_MS) % 24
  const raw = Math.abs(hourOf(run.createdAt) - hourOf(base.createdAt))
  const hoursApart = Math.round(Math.min(raw, 24 - raw) * 10) / 10
  const out = {
    ...(tags.length === 0 ? {} : { tags }),
    ...(hoursApart >= 6 ? { hours_apart: hoursApart } : {}),
  }
  return Object.keys(out).length === 0 ? undefined : out
}
