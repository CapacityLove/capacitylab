import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { ScheduleMade, StepPlanned } from "./Schedule.events.ts"
import { ScheduleId } from "./Schedule.id.ts"

/** The program has no next step: it was stopped, this was its last, or the step has not started. */
export class ProgramOver extends Domain.Rejection("ProgramOver") {}

/** Put the program's next step on the schedule `nextId`, once: the same step asked again records nothing. */
export class PlanStep extends Domain.Command("PlanStep", {
  input: { scheduleId: ScheduleId, nextId: ScheduleId, at: Schema.Int },
  events: [StepPlanned, ScheduleMade],
  rejects: [ProgramOver],
}) {}
