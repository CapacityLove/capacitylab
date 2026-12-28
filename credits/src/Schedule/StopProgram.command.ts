import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { ProgramStopped } from "./Schedule.events.ts"
import { ScheduleId } from "./Schedule.id.ts"

/** A step ended with nothing to go on from: its program's next steps will not run. Without any it records nothing. */
export class StopProgram extends Domain.Command("StopProgram", {
  input: { scheduleId: ScheduleId, message: Schema.String, at: Schema.Int },
  events: [ProgramStopped],
}) {}
