import { Schema } from "effect"
import { intBetween, text } from "../schema-fields"

/** Самая долгая пауза, мс. */
export const MAX_PAUSE_MS = 600_000
const positiveMs = Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(MAX_PAUSE_MS))
/** `force` — множитель пауз прогона её не трогает; компилятор убирает поле из плана. */
const force = Schema.optionalKey(Schema.Literal(true))
/**
 * Форма паузы между её границами, мс: у exponential `a` — среднее, у normal `a` и `b` — среднее и отклонение, у
 * lognormal — медиана и p95. У `value` длину называет сценарий. Без формы — равномерная.
 */
export const PauseShape = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("uniform"), force }),
  Schema.Struct({
    kind: Schema.Literals(["exponential", "normal", "lognormal"]),
    a: positiveMs,
    b: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1e9))),
    force,
  }),
  Schema.Struct({
    kind: Schema.Literal("value"),
    from: text(1024),
    unit: Schema.Literals(["ms", "s"]),
    defaultMs: Schema.optionalKey(intBetween(0, MAX_PAUSE_MS)),
    factor: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(10))),
    force,
  }),
])
export type PauseShape = typeof PauseShape.Type

/** Пауза plain-list шага: границы выборки в миллисекундах (фиксированная — min == max). */
export const PlanClientPause = Schema.Struct({
  beforeMinMs: Schema.optionalKey(intBetween(0, 600_000)),
  beforeMaxMs: Schema.optionalKey(intBetween(0, 600_000)),
  afterMinMs: Schema.optionalKey(intBetween(0, 600_000)),
  afterMaxMs: Schema.optionalKey(intBetween(0, 600_000)),
  beforeShape: Schema.optionalKey(PauseShape),
  afterShape: Schema.optionalKey(PauseShape),
}).check(
  Schema.makeFilter(
    (pause) =>
      ((pause.beforeMinMs === undefined) === (pause.beforeMaxMs === undefined) &&
        (pause.afterMinMs === undefined) === (pause.afterMaxMs === undefined)) ||
      "client.pause needs both a min and a max for each declared side.",
  ),
  Schema.makeFilter(
    (pause) =>
      ((pause.beforeMinMs === undefined || pause.beforeMaxMs === undefined || pause.beforeMinMs <= pause.beforeMaxMs) &&
        (pause.afterMinMs === undefined || pause.afterMaxMs === undefined || pause.afterMinMs <= pause.afterMaxMs)) ||
      "client.pause needs min <= max.",
  ),
)
export type PlanClientPause = typeof PlanClientPause.Type

const retryToken = Schema.Literals(["5xx", "network", "timeout"] as const)
const retryCondition = Schema.Union([retryToken, text(3).check(Schema.isPattern(/^[1-5]\d{2}$/u))])

/** Повторы обычного HTTP-шага plain request lists: политика после слияния умолчаний и шага. */
export const PlanClientRetry = Schema.Struct({
  maxAttempts: intBetween(2, 10),
  on: Schema.Array(retryCondition).check(Schema.isMinLength(1), Schema.isMaxLength(8), Schema.isUnique()),
  backoff: Schema.Literals(["fixed", "exponential"]),
  delayMs: intBetween(0, 10_000),
  maxDelayMs: intBetween(0, 60_000),
  jitter: Schema.Literals(["none", "full"]),
  respectRetryAfter: Schema.Boolean,
}).check(
  Schema.makeFilter(
    (retry) => retry.maxDelayMs >= retry.delayMs || "client.retry.maxDelayMs must be at least delayMs.",
  ),
)
export type PlanClientRetry = typeof PlanClientRetry.Type

/** Клиентское поведение шага: паузы до/после и повторы обычных HTTP-попыток. */
export const PlanClient = Schema.Struct({
  pause: Schema.optionalKey(PlanClientPause),
  retry: Schema.optionalKey(PlanClientRetry),
}).check(
  Schema.makeFilter(
    (client) => client.pause !== undefined || client.retry !== undefined || "client behavior needs pause or retry.",
  ),
)
export type PlanClient = typeof PlanClient.Type

/** Формы пауз шага по сторонам. */
export const pauseShapesOf = (step: {
  readonly client?: PlanClient
}): ReadonlyArray<readonly ["beforeShape" | "afterShape", PauseShape | undefined]> => [
  ["beforeShape", step.client?.pause?.beforeShape],
  ["afterShape", step.client?.pause?.afterShape],
]
