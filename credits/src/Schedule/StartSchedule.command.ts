import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { RunId } from "../Run/Run.id.ts"
import { NotClaimant } from "./NotClaimant.rejection.ts"
import { ScheduleStarted } from "./Schedule.events.ts"
import { ScheduleId } from "./Schedule.id.ts"

/** The caller that claimed the schedule created its run. */
export class StartSchedule extends Domain.Command("StartSchedule", {
  input: { scheduleId: ScheduleId, by: Schema.String, runId: RunId, at: Schema.Int },
  events: [ScheduleStarted],
  rejects: [NotClaimant],
}) {}
