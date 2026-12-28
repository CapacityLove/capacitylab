// Расписание, как его пишут в LOAD/ и `--stages`: ступени строкой и списком, прыжок `=400:2m`, лестница, готовые формы.
// Всё сводится к линейным отрезкам (`StageSpec`): движок знает только их.
import { Predicate, Result, Schema } from "effect"
import { ERROR_SNIPPET_CHARS } from "./errors.js"
import { parseDurationSeconds, parseUnitSeconds } from "./duration.js"
import type { StageSpec } from "./spec.js"

/** Фаз в плане не больше 64. */
export const MAX_STAGES = 64
/** Отрезков у кривой по умолчанию; столько же их просит карточка `load-model.profile-shapes`. */
const SEGMENTS = 16

export type FormIssue = Readonly<{ at: string; message: string }>
type Parsed<A> = Result.Result<A, FormIssue>
const refuse = (at: string, message: string) => Result.fail({ at, message })
const EXAMPLE = "50:5m ramps to 50 it/s over 5 minutes, =400:2m jumps to 400 at once"

/** `50:5m` — рампа от прежней частоты, `=400:2m` — сразу 400. Окно без стартов (`=0:30s`) в итог не входит. */
function stageText(text: string): Result.Result<StageSpec, string> {
  const jump = text.startsWith("=")
  const [rate, duration, extra] = (jump ? text.slice(1) : text).split(":")
  if (rate === undefined || duration === undefined || extra !== undefined)
    return Result.fail(`Invalid stage "${text}" (expected <rps>:<duration>, e.g. 50:60s; ${EXAMPLE})`)
  if (!/^\d+(\.\d+)?$/u.test(rate.trim()) || !Number.isFinite(Number(rate)))
    return Result.fail(`Invalid stage RPS "${rate}" in "${text}"`)
  return Result.map(parseDurationSeconds(duration), (seconds) =>
    stageOf(Number(rate), seconds, jump ? Number(rate) : undefined),
  )
}

const stageOf = (targetRps: number, durationSeconds: number, fromRps: number | undefined): StageSpec => ({
  targetRps,
  durationSeconds,
  ...(fromRps === undefined ? {} : { fromRps }),
  ...(fromRps === 0 && targetRps === 0 ? { measure: false } : {}),
})

/** `--stages 10:30s,50:60s,=50:120s`. */
export function parseStages(input: string): Result.Result<readonly StageSpec[], string> {
  const parts = input
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length === 0) return Result.fail("Stages cannot be empty")
  return Result.all(parts.map(stageText))
}

const Rate = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const Positive = Schema.Finite.check(Schema.isGreaterThan(0))
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Duration = Schema.Union([Schema.String, Schema.Finite])
/** Прежняя запись: рампа до `rate`. */
const RateStage = Schema.Struct({
  rate: Schema.Finite,
  duration: Duration,
  measure: Schema.optionalKey(Schema.Boolean),
})
const ToStage = Schema.Struct({
  to: Rate,
  for: Duration,
  from: Schema.optionalKey(Rate),
  measure: Schema.optionalKey(Schema.Boolean),
})
const Burst = Schema.Struct({
  burst: Count.check(Schema.isLessThanOrEqualTo(25_000)),
  every: Schema.optionalKey(Duration),
  for: Schema.optionalKey(Duration),
  measure: Schema.optionalKey(Schema.Boolean),
})
const Staircase = Schema.Struct({
  start: Rate,
  step: Schema.Finite,
  count: Count.check(Schema.isLessThanOrEqualTo(MAX_STAGES)),
  hold: Duration,
  ramp: Schema.optionalKey(Duration),
})
const Curve = Schema.Struct({
  iterations: Count,
  over: Duration,
  segments: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(10), Schema.isLessThanOrEqualTo(20))),
})
const Spike = Schema.Struct({
  base: Rate,
  peak: Positive,
  before: Schema.optionalKey(Duration),
  rise: Schema.optionalKey(Duration),
  hold: Duration,
  fall: Schema.optionalKey(Duration),
  after: Schema.optionalKey(Duration),
})
const SHAPES = { spike: Spike, bell: Curve, smooth: Curve }

function decoded<A>(schema: Schema.Codec<A, unknown>, value: unknown, at: string): Parsed<A> {
  return Result.mapError(Schema.decodeUnknownResult(schema, { onExcessProperty: "error" })(value), (error) => ({
    at,
    message: String(error.message ?? error).slice(0, ERROR_SNIPPET_CHARS),
  }))
}

const seconds = (raw: string | number, at: string): Parsed<number> =>
  Result.mapError(parseUnitSeconds(raw), (message) => ({ at, message }))

/** `size` разом, дальше каждые `every` до конца `for`; без `every` ступень длится секунду. */
const burstStage = (item: unknown, at: string): Parsed<StageSpec> =>
  Result.gen(function* () {
    const stage = yield* decoded(Burst, item, at)
    if ((stage.every === undefined) !== (stage.for === undefined))
      return yield* refuse(at, "a repeated burst has both `every` and `for`: {burst: 500, every: 10s, for: 1m}")
    const every = stage.every === undefined ? undefined : yield* seconds(stage.every, `${at}/every`)
    const length = stage.for === undefined ? 1 : yield* seconds(stage.for, `${at}/for`)
    const rate = (stage.burst * (every === undefined ? 1 : Math.ceil(length / every))) / length
    return {
      targetRps: rate,
      durationSeconds: length,
      fromRps: rate,
      burst: { size: stage.burst, ...(every === undefined ? {} : { everySeconds: every }) },
      ...(stage.measure === false ? { measure: false as const } : {}),
    }
  })

/** Элемент списка: строка, `{rate, duration, measure?}`, `{to, for, from?, measure?}` или `{burst, every?, for?}`. */
function stageItem(item: unknown, at: string): Parsed<StageSpec> {
  if (typeof item === "string") return Result.mapError(stageText(item.trim()), (message) => ({ at, message }))
  if (Predicate.isObject(item) && "burst" in item) return burstStage(item, at)
  if (Predicate.isObject(item) && "to" in item)
    return Result.gen(function* () {
      const stage = yield* decoded(ToStage, item, at)
      const spec = stageOf(stage.to, yield* seconds(stage.for, `${at}/for`), stage.from)
      return stage.measure === false ? { ...spec, measure: false as const } : spec
    })
  return Result.gen(function* () {
    const stage = yield* decoded(RateStage, item, at)
    const spec = yield* Result.mapError(stageText(`${stage.rate}:${stage.duration}`), (message) => ({ at, message }))
    return stage.measure === false ? { ...spec, measure: false as const } : spec
  })
}

/** Лестница: полки на `start`, `start + step`, …; нулевая пропускается, между полками рампа или скачок. */
const staircase = (raw: unknown): Parsed<ScheduleForm> =>
  Result.gen(function* () {
    const { start, step, count, hold, ramp } = yield* decoded(Staircase, raw, "")
    if (step === 0) return yield* refuse("/step", "step is above or below 0: levels are start, start + step, …")
    // 0.1 × 3 = 0.30000000000000004: частота в плане — тысячные.
    const levels = Array.from({ length: count }, (_, index) => Math.round((start + step * index) * 1000) / 1000)
    if (levels.some((level) => level < 0))
      return yield* refuse("/step", `the staircase goes below 0: ${levels.join(", ")}`)
    const holdSeconds = yield* seconds(hold, "/hold")
    const rampSeconds = ramp === undefined ? 0 : yield* seconds(ramp, "/ramp")
    const stages = levels.flatMap((level, index) => [
      ...(index === 0 || rampSeconds === 0 ? [] : [stageOf(level, rampSeconds, undefined)]),
      ...(level === 0 ? [] : [stageOf(level, holdSeconds, level)]),
    ])
    if (stages.length === 0) return yield* refuse("/count", "a staircase that starts at 0 has at least two levels")
    if (stages.length > MAX_STAGES)
      return yield* refuse("/count", `the staircase has ${stages.length} stages, a run has at most ${MAX_STAGES}`)
    return { stages, startRps: start }
  })

export type ScheduleForm = Readonly<{ stages: readonly StageSpec[]; startRps?: number }>

/** `stages` профиля: строка, список или лестница `{start, step, count, hold, ramp}`. */
export function parseStagesField(raw: unknown): Parsed<ScheduleForm> {
  if (typeof raw === "string")
    return Result.mapBoth(parseStages(raw), {
      onFailure: (message) => ({ at: "", message }),
      onSuccess: (stages) => ({ stages }),
    })
  if (!Array.isArray(raw)) return staircase(raw)
  if (raw.length === 0) return refuse("", "Stages cannot be empty")
  // В одном элементе бывает и несколько ступеней через запятую.
  const items: readonly unknown[] = raw.flatMap((item: unknown) =>
    typeof item === "string" && item.includes(",") ? item.split(",").filter((part) => part.trim() !== "") : [item],
  )
  return Result.map(Result.all(items.map((item, index) => stageItem(item, `/${index}`))), (stages) => ({
    // Рампу от средней частоты залпа никто не просил: после него ступень начинается на своей.
    stages: stages.map((stage, index) =>
      stages[index - 1]?.burst === undefined || stage.fromRps !== undefined
        ? stage
        : { ...stage, fromRps: stage.targetRps },
    ),
  }))
}

/** `{iterations: 5000, over: 10m}`: ровно столько стартов, равномерно. */
export function parseCountOver(iterations: number, over: string | number): Parsed<ScheduleForm> {
  if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 100_000_000)
    return refuse("/iterations", "iterations is a whole number from 1 to 100000000")
  if (/^0(?:ms|s|m|h|d)?$/u.test(String(over)))
    return refuse("/over", `over is above 0; to start them at once write stages: [{burst: ${iterations}}]`)
  return Result.map(seconds(over, "/over"), (length) => ({
    stages: [{ targetRps: iterations / length, durationSeconds: length, count: iterations }],
  }))
}

/** Плотность кривой в доле `u` её длины: колокол ± 3 сигмы и производная сглаженной ступени 3u² − 2u³. */
const DENSITY = { bell: (u: number) => Math.exp(-(((u - 0.5) * 6) ** 2) / 2), smooth: (u: number) => 6 * u * (1 - u) }

const curve = (kind: keyof typeof DENSITY, raw: unknown): Parsed<ScheduleForm> =>
  Result.gen(function* () {
    const { iterations, over, segments = SEGMENTS } = yield* decoded(Curve, raw, `/${kind}`)
    const total = yield* seconds(over, `/${kind}/over`)
    const pieces = Math.min(segments, total)
    if (pieces < 2) return yield* refuse(`/${kind}/over`, "a curve lasts at least 2s: a constant rate says the rest")
    const knots = Array.from({ length: pieces + 1 }, (_, index) => Math.round((total * index) / pieces))
    const heights = knots.map((at) => DENSITY[kind](at / total))
    const area = knots
      .slice(1)
      .reduce((sum, at, index) => sum + ((heights[index]! + heights[index + 1]!) / 2) * (at - knots[index]!), 0)
    const rates = heights.map((height) => Math.round((height * iterations * 1000) / area) / 1000)
    // Накопленным итогом: сумма отрезков — ровно `iterations`.
    let passed = 0
    let given = 0
    const counts = knots.slice(1).map((at, index) => {
      passed += ((heights[index]! + heights[index + 1]!) / 2) * (at - knots[index]!)
      const own = Math.round((passed / area) * iterations) - given
      given += own
      return own
    })
    if (counts.some((count) => count === 0))
      return yield* refuse(
        `/${kind}/iterations`,
        `${iterations} iterations are too few for ${pieces} pieces: write fewer segments or a constant rate`,
      )
    return {
      stages: rates.slice(1).map((rate, index) => ({
        ...stageOf(rate, knots[index + 1]! - knots[index]!, rates[index]!),
        shape: kind,
        count: counts[index]!,
      })),
      startRps: rates[0]!,
    }
  })

const spike = (raw: unknown): Parsed<ScheduleForm> =>
  Result.gen(function* () {
    const { base, peak, ...times } = yield* decoded(Spike, raw, "/spike")
    if (peak <= base) return yield* refuse("/spike/peak", `peak is above base (${base})`)
    const of = (key: keyof typeof times) =>
      times[key] === undefined ? Result.succeed(0) : seconds(times[key], `/spike/${key}`)
    const [before, rise, hold, fall, after] = [
      yield* of("before"),
      yield* of("rise"),
      yield* of("hold"),
      yield* of("fall"),
      yield* of("after"),
    ]
    const stages = [
      stageOf(base, before, base),
      stageOf(peak, rise, base),
      stageOf(peak, hold, peak),
      stageOf(base, fall, peak),
      stageOf(base, after, base),
    ].filter((stage) => stage.durationSeconds > 0)
    return {
      stages: stages.map((stage) => ({ ...stage, shape: "spike" })),
      startRps: before > 0 || rise > 0 ? base : peak,
    }
  })

/** `shape: {spike | bell | smooth: {…}}`. */
export function parseShape(raw: unknown): Parsed<ScheduleForm> {
  const names = Predicate.isObject(raw) ? Object.keys(raw) : []
  const [name] = names
  if (names.length !== 1 || name === undefined || !Object.hasOwn(SHAPES, name))
    return refuse(
      "",
      `shape names one of ${Object.keys(SHAPES).join(", ")}, e.g. {bell: {iterations: 200000, over: 2h}}`,
    )
  const settings = (raw as Record<string, unknown>)[name]
  return name === "spike" ? spike(settings) : curve(name as keyof typeof DENSITY, settings)
}

const startOf = (stages: readonly StageSpec[], startRps: number | undefined) =>
  stages[0]!.fromRps ?? startRps ?? stages[0]!.targetRps

/** Частота в начале каждой ступени: своя или конец прежней. */
export const stageStarts = (stages: readonly StageSpec[], startRps: number | undefined): number[] =>
  stages.map(
    (stage, index) => stage.fromRps ?? (index === 0 ? startOf(stages, startRps) : stages[index - 1]!.targetRps),
  )

/** Чем ступень занята, для печати: `=400:2m`, `5000 iterations in 10m`, `burst 500 every 10s for 1m`. */
export function stageLabel(stage: StageSpec, span: (seconds: number) => string): string {
  const { burst, count, targetRps, durationSeconds, measure } = stage
  const text =
    burst !== undefined
      ? `burst ${burst.size}${burst.everySeconds === undefined ? "" : ` every ${span(burst.everySeconds)} for ${span(durationSeconds)}`}`
      : count !== undefined
        ? `${count} iterations in ${span(durationSeconds)}`
        : `${stagePrefix(stage)}${targetRps}:${span(durationSeconds)}`
  return measure === false ? `${text} (not measured)` : text
}

/** Перед частотой ступени: `=` — сразу на ней, `50→` — от своей начальной. */
const stagePrefix = ({ fromRps, targetRps }: StageSpec): string =>
  fromRps === undefined ? "" : fromRps === targetRps ? "=" : `${fromRps}→`
