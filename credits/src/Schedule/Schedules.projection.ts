import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { shardNumber } from "../Shards.ts"
import { Schedule } from "./Schedule.aggregate.ts"
import {
  ProgramStopped,
  ScheduleCancelled,
  ScheduleClaimed,
  ScheduleFailed,
  SchedulePostponed,
  ScheduleStarted,
} from "./Schedule.events.ts"
import { ScheduleId } from "./Schedule.id.ts"
import { type ScheduleChange, ScheduleStore } from "./ScheduleStore.ts"

/**
 * Writes a schedule's transitions into its `scheduled_runs` row: claimed, postponed, started, failed, cancelled, its
 * program stopped; the request and the steps with the client's secrets are erased once they are not needed. The row
 * itself, and the link to the next step's, are the edge's: it writes the next row from the steps kept here.
 */
export class Schedules extends Domain.Projection("Schedules", {
  from: [Schedule],
  // By shard, as Runs: a new schedule's first write meets an instance already listed.
  key: Schema.String,
  keyOf: { Schedule: ({ source }) => `schedules-${shardNumber(source.id)}` },
  on: [ScheduleClaimed, SchedulePostponed, ScheduleStarted, ScheduleFailed, ScheduleCancelled, ProgramStopped],
}) {}

export const SchedulesLive = Schedules.toLayer(
  Effect.gen(function* () {
    const store = yield* ScheduleStore
    return Effect.fn("Schedules")(function* (batch) {
      yield* store.apply(
        batch.map(({ source, event }): ScheduleChange => {
          const scheduleId = ScheduleId.make(source.id)
          const { at } = event
          switch (event._tag) {
            case "ScheduleClaimed":
              return { _tag: "Claimed", scheduleId, at }
            case "SchedulePostponed":
              return { _tag: "Postponed", scheduleId, reason: { code: event.code, message: event.message }, at }
            case "ScheduleStarted":
              return { _tag: "Started", scheduleId, runId: event.runId, at }
            case "ScheduleFailed": {
              const { code, message, runId } = event
              return { _tag: "Failed", scheduleId, reason: { code, message }, runId, at }
            }
            case "ScheduleCancelled":
              return { _tag: "Cancelled", scheduleId, reason: event.reason, at }
            case "ProgramStopped":
              return { _tag: "ProgramStopped", scheduleId, message: event.message, at }
          }
        }),
      )
    })
  }),
  { batch: { size: 100, wait: "50 millis" } },
)
