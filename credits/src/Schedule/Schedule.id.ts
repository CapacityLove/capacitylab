import * as Schema from "effect/Schema"

/** A scheduled run: `scheduled_runs.id` in D1. */
export const ScheduleId = Schema.String.pipe(Schema.brand("ScheduleId"))
export type ScheduleId = typeof ScheduleId.Type
