// `requestCap`: сколько запросов в секунду владелец цели разрешил прогону, сценарию или хосту.
import { Result, Schema } from "effect"
import { parseStagesField } from "./schedule-forms.js"
import type { StageSpec } from "./spec.js"

const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/u
const Rate = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0.001), Schema.isLessThanOrEqualTo(1_000_000))

const stagesOf = (stages: unknown): Result.Result<readonly StageSpec[], string> =>
  Result.flatMap(
    Result.mapError(parseStagesField(stages), ({ message }) => message),
    ({ stages: parsed, startRps }) => {
      const rows = parsed.map((stage, index) => ({
        ...stage,
        fromRps: stage.fromRps ?? (index === 0 ? (startRps ?? 0) : parsed[index - 1]!.targetRps),
      }))
      return rows.some((stage) => stage.burst !== undefined || stage.fromRps + stage.targetRps === 0) ||
        rows.at(-1)!.targetRps === 0
        ? Result.fail("a cap is a rate above 0 all the time, without bursts: it cannot stop the load")
        : Result.succeed(rows)
    },
  )

const Cap = Schema.Struct({
  rps: Schema.optionalKey(Rate),
  stages: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  host: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter(
        (text: string) =>
          HOST.test(text) || "`host` is a name in lower case without a scheme or a port: api.example.com",
      ),
    ),
  ),
  workflow: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  queue: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }))),
}).check(
  Schema.makeFilter((cap) => {
    if ((cap.rps === undefined) === (cap.stages === undefined))
      return 'a cap has either `rps` or `stages`: {rps: 500} or {stages: ["=100:5m", "200:1m"]}'
    if (cap.host !== undefined && cap.workflow !== undefined)
      return "a cap is for one `host`, one `workflow` or, without both, the whole run"
    if (cap.stages === undefined) return true
    const parsed = stagesOf(cap.stages)
    return Result.isSuccess(parsed) || parsed.failure
  }),
)
export const requestCapSchema = Schema.Array(Cap).check(Schema.isMinLength(1), Schema.isMaxLength(16))

const phasesOf = (cap: typeof Cap.Type) => {
  const flat: readonly StageSpec[] = [{ fromRps: cap.rps ?? 0, targetRps: cap.rps ?? 0, durationSeconds: 1 }]
  const rows = cap.stages === undefined ? flat : Result.getOrElse(stagesOf(cap.stages), () => flat)
  return rows.map(({ fromRps = 0, targetRps, durationSeconds }, index) => ({
    id: `cap_${index + 1}`,
    startsAfterSeconds: rows.slice(0, index).reduce((sum, row) => sum + row.durationSeconds, 0),
    durationSeconds,
    startRateMilli: Math.round(fromRps * 1000),
    rateMilli: Math.round(targetRps * 1000),
  }))
}

/** Поле плана: первая частота действует и до начала нагрузки, последняя — и после конца ступеней. */
export const planRequestCaps = (caps: typeof requestCapSchema.Type) => ({
  requestCaps: caps.map((cap) => ({
    scope:
      cap.workflow !== undefined
        ? { kind: "workflow" as const, id: cap.workflow }
        : cap.host !== undefined
          ? { kind: "host" as const, id: cap.host }
          : { kind: "run" as const },
    phases: phasesOf(cap),
    ...(cap.queue === undefined ? {} : { queue: cap.queue }),
  })),
})
