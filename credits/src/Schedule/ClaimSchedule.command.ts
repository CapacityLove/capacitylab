import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { ScheduleClaimed, ScheduleFailed } from "./Schedule.events.ts"
import { ScheduleId } from "./Schedule.id.ts"
import { ScheduleUnknown } from "./ScheduleUnknown.rejection.ts"

/** The schedule's time has not come, another caller is launching it, or it has ended. */
export class NotDue extends Domain.Rejection("NotDue") {}

/**
 * Take a due schedule to launch it, or one whose launch was cut off. One that nobody took before its deadline fails
 * instead: load is not sent hours late. `commandId = claim-schedule:<schedule>:<by>`.
 */
export class ClaimSchedule extends Domain.Command("ClaimSchedule", {
  input: { scheduleId: ScheduleId, by: Schema.String, at: Schema.Int },
  events: [ScheduleClaimed, ScheduleFailed],
  rejects: [ScheduleUnknown, NotDue],
  reply: { claimed: Schema.Boolean },
}) {}
