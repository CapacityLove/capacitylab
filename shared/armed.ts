// Старт по команде (`cli.armed-start`): готовые машины ждут `POST /runs/:id/start` не дольше `max_wait_s`.
import { Schema } from "effect"
import type { LoadPlan } from "./load-plan"

export const ARMED_START = "cli.armed-start"
export const ARMED_WAIT_MIN_S = 30
export const ARMED_WAIT_MAX_S = 600
/** Дольше этого от setup до старта — токены setup могли истечь. */
export const ARMED_STALE_S = 300

export const ArmedWait = Schema.Int.check(Schema.isBetween({ minimum: ARMED_WAIT_MIN_S, maximum: ARMED_WAIT_MAX_S }))

/** План, чей старт ждёт команду: то, что исполняет движок. */
export const withArmed = <P extends Pick<LoadPlan, "start" | "requires">>(plan: P, waitS: number | undefined): P =>
  waitS === undefined
    ? plan
    : {
        ...plan,
        start: { mode: "command", max_wait_s: waitS },
        requires: [...new Set([...(plan.requires ?? []), ARMED_START])].sort(),
      }
