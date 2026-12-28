import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { ScheduleId } from "./Schedule.id.ts"
import { Schedules } from "./Schedules.projection.ts"

/**
 * Whether the Schedules projection has written a command's events into `scheduled_runs`: asked with `atLeast`, it
 * answers once it has. The edge reads the row itself.
 */
export class ScheduleProjected extends Domain.Query("ScheduleProjected", {
  input: { scheduleId: ScheduleId },
  success: Schema.Boolean,
  waitsFor: [Schedules],
}) {}

export const ScheduleProjectedLive = ScheduleProjected.toLayer(
  Effect.succeed(
    Effect.fn("ScheduleProjected")(function* () {
      return true
    }),
  ),
)
