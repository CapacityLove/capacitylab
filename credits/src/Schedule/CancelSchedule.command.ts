import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { ProgramStopped, ScheduleCancelled } from "./Schedule.events.ts"
import { ScheduleId } from "./Schedule.id.ts"
import { ScheduleUnknown } from "./ScheduleUnknown.rejection.ts"

/**
 * Cancel a schedule before its start. One already launching or started only loses its program's next steps: its run is
 * stopped as a run. `by` — the client, or the revoke or rotation of the key that made it.
 */
export class CancelSchedule extends Domain.Command("CancelSchedule", {
  input: { scheduleId: ScheduleId, accountId: AccountId, by: Schema.Literals(["client", "key"]), at: Schema.Int },
  events: [ScheduleCancelled, ProgramStopped],
  rejects: [ScheduleUnknown],
  /** The schedule had started, or was starting: it was not cancelled. */
  reply: { started: Schema.Boolean },
}) {}
