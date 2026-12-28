import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { RunId } from "../Run/Run.id.ts"
import { NotClaimant } from "./NotClaimant.rejection.ts"
import { ScheduleFailed, SchedulePostponed } from "./Schedule.events.ts"
import { ScheduleId } from "./Schedule.id.ts"

/**
 * The launch was refused. `retry` — the refusal may pass (a busy slot, a closed window): the schedule waits for the
 * next minute while that is before its deadline, and fails otherwise.
 */
export class RefuseSchedule extends Domain.Command("RefuseSchedule", {
  input: {
    scheduleId: ScheduleId,
    by: Schema.String,
    runId: Schema.NullOr(RunId),
    code: Schema.String,
    message: Schema.String,
    retry: Schema.Boolean,
    at: Schema.Int,
  },
  events: [SchedulePostponed, ScheduleFailed],
  rejects: [NotClaimant],
}) {}
