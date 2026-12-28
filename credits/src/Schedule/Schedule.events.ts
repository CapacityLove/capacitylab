import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { RunId } from "../Run/Run.id.ts"
import { ScheduleId } from "./Schedule.id.ts"

/** Why a schedule did not start, or its program stopped: the client reads both. */
const Reason = { code: Schema.String, message: Schema.String }

/** A run is to start at `startAt`; `steps` — the program's steps after it. Its request stays in the edge's row. */
export class ScheduleMade extends Domain.Event("ScheduleMade", {
  accountId: AccountId,
  startAt: Schema.Int,
  steps: Schema.Int,
  at: Schema.Int,
}) {}
/** One caller took the schedule to launch it. */
export class ScheduleClaimed extends Domain.Event("ScheduleClaimed", { by: Schema.String, at: Schema.Int }) {}
/** The launch was refused for now: the next minute tries again. */
export class SchedulePostponed extends Domain.Event("SchedulePostponed", { ...Reason, at: Schema.Int }) {}
/** The schedule's run was created. */
export class ScheduleStarted extends Domain.Event("ScheduleStarted", { runId: RunId, at: Schema.Int }) {}
/** The schedule will not start; `runId` — the run whose machines did not. */
export class ScheduleFailed extends Domain.Event("ScheduleFailed", {
  ...Reason,
  runId: Schema.NullOr(RunId),
  at: Schema.Int,
}) {}
/** Cancelled before its start: by the client (no reason), or with its key. */
export class ScheduleCancelled extends Domain.Event("ScheduleCancelled", {
  reason: Schema.NullOr(Schema.Struct(Reason)),
  at: Schema.Int,
}) {}
/** The program's steps after this one will not run. */
export class ProgramStopped extends Domain.Event("ProgramStopped", { message: Schema.String, at: Schema.Int }) {}
/** The program's next step was put on the schedule `nextId`. */
export class StepPlanned extends Domain.Event("StepPlanned", { nextId: ScheduleId, at: Schema.Int }) {}
