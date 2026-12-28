import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { ScheduleMade } from "./Schedule.events.ts"
import { ScheduleId } from "./Schedule.id.ts"

/** A program of fewer than no steps, or of more than there are. */
export class BadSchedule extends Domain.Rejection("BadSchedule") {}

/** Put a run on the schedule. A schedule that exists records nothing again. */
export class MakeSchedule extends Domain.Command("MakeSchedule", {
  input: { scheduleId: ScheduleId, accountId: AccountId, startAt: Schema.Int, steps: Schema.Int, at: Schema.Int },
  events: [ScheduleMade],
  rejects: [BadSchedule],
}) {}
