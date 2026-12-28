// Управление нагрузкой на ходу (`capacitylab-load control`): что можно просить и у какого плана. Те же правила — у движка:
// `src/runner/steer.blood`.
import { Schema } from "effect"
import { hasOwnSchedules, isChained } from "./engine-load"
import type { LoadPlan } from "./load-plan"
import { CONTROL_COMMANDS, type ControlDo } from "./run-limits"

export const LIVE_CONTROL = "load-model.live-control"
/** От просьбы до смены нагрузки: команда приходит машинам в ответах раз в секунду. */
export const CONTROL_LEAD_MS = 3_000

/** Тело `POST /runs/:id/control`. `over` — за сколько секунд прийти к частоте. */
export const ControlRequest = Schema.Struct({
  command: Schema.Literals(CONTROL_COMMANDS),
  rate: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0.001, maximum: 1_000_000 }))),
  over: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 86_400 }))),
  command_id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
}).check(
  Schema.makeFilter(
    ({ command, rate, over }: { readonly command: ControlDo; readonly rate?: number; readonly over?: number }) =>
      command === "rate"
        ? rate !== undefined || "rate: the command rate needs a rate."
        : (rate === undefined && over === undefined) || "rate and over go only with the command rate.",
  ),
)
export type ControlRequest = typeof ControlRequest.Type

/** Наибольший срок доработки начатых итераций после остановки, секунд. */
export const STOP_GRACE_MAX_S = 120
/** Тело `POST /runs/:id/stop`; без `grace_s` — две секунды. */
export const StopRequest = Schema.Struct({
  grace_s: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: STOP_GRACE_MAX_S }))),
})

/** Команда в пути к машине. */
export type ControlOrder = Readonly<{ id: string; do: ControlDo; rate?: number; over?: number }>
export const orderOf = ({ command, command_id, rate, over }: ControlRequest): ControlOrder => ({
  id: command_id,
  do: command,
  ...(rate === undefined ? {} : { rate, over: over ?? 0 }),
})

/** Наибольшая нагрузка плана (у закрытой модели — людей) или почему им на ходу не управляют. */
export type LiveControl = Readonly<{ peak: number; closed?: true } | { refused: string }>

const refusalOf = (plan: LoadPlan): string | undefined => {
  if (plan.search !== undefined) return "a capacity search sets the rate itself"
  if (plan.adaptiveHold !== undefined) return "a run with adaptive holds decides itself how long a stage lasts"
  if (hasOwnSchedules(plan) || isChained(plan)) return "its workflows have schedules of their own"
  for (const { arrivals, phases, room } of plan.workflows) {
    if (arrivals.kind === "once") return "it runs one iteration"
    if (arrivals.iterations !== undefined || phases.some(({ count }) => count !== undefined))
      return "it has a number of iterations to run"
    if (phases.some(({ burst }) => burst !== undefined)) return "it sends bursts"
    if (room !== undefined) return "it plays in rooms"
  }
  return undefined
}

/** `able` — умеет ли это движок прогона. */
export function liveControlOf(plan: LoadPlan, able: boolean): LiveControl {
  const refused = able ? refusalOf(plan) : "its generator does not take commands"
  if (refused !== undefined) return { refused }
  const load = plan.workflows.filter(({ role }) => role === "load")
  const closed = load.some(({ arrivals }) => arrivals.kind === "closed")
  const peak = load.reduce(
    (sum, { arrivals, phases, maxInFlight }) =>
      sum +
      (arrivals.kind !== "closed"
        ? Math.max(...phases.flatMap(({ startRateMilli, rateMilli }) => [startRateMilli, rateMilli])) / 1000
        : arrivals.stages === undefined
          ? maxInFlight
          : Math.max(...arrivals.stages.flatMap(({ startUsers, users }) => [startUsers, users]))),
    0,
  )
  return { peak, ...(closed ? { closed: true as const } : {}) }
}
