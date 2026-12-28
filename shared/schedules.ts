// The port to the schedules of the credits model (openspec/changes/schedule-in-model): runs that start later and the
// programs they open. The request and the steps carry the client's secrets: they stay in the edge's D1 row.
import { Schema } from "effect"
import { KeyId, modelCall, RunId } from "./credits"

/** A scheduled run (`scheduled_runs.id`, `sch_…`). */
export const ScheduleId = Schema.String.pipe(Schema.brand("ScheduleId"))
export type ScheduleId = typeof ScheduleId.Type

export const ScheduleRequest = Schema.Union([
  /** `steps` — the program's steps after this run. */
  Schema.TaggedStruct("MakeSchedule", {
    scheduleId: ScheduleId,
    keyId: KeyId,
    startAt: Schema.Int,
    steps: Schema.Int,
    at: Schema.Int,
  }),
  /** `by` — the client, or the revoke or rotation of the key that made the schedule. */
  Schema.TaggedStruct("CancelSchedule", {
    scheduleId: ScheduleId,
    keyId: KeyId,
    by: Schema.Literals(["client", "key"]),
    at: Schema.Int,
  }),
  /** `by` — this cron's pass: the launch's result is taken from it only. */
  Schema.TaggedStruct("ClaimSchedule", { scheduleId: ScheduleId, by: Schema.String, at: Schema.Int }),
  Schema.TaggedStruct("StartSchedule", { scheduleId: ScheduleId, by: Schema.String, runId: RunId, at: Schema.Int }),
  /** `retry` — the refusal may pass; `runId` — the run whose machines did not start. */
  Schema.TaggedStruct("RefuseSchedule", {
    scheduleId: ScheduleId,
    by: Schema.String,
    runId: Schema.NullOr(RunId),
    code: Schema.String,
    message: Schema.String,
    retry: Schema.Boolean,
    at: Schema.Int,
  }),
  Schema.TaggedStruct("StopProgram", { scheduleId: ScheduleId, message: Schema.String, at: Schema.Int }),
  Schema.TaggedStruct("PlanStep", { scheduleId: ScheduleId, nextId: ScheduleId, at: Schema.Int }),
])
export type ScheduleRequest = typeof ScheduleRequest.Type

const Done = Schema.TaggedStruct("Done", {})
/** The model holds no such schedule of this account. */
const Unknown = Schema.TaggedStruct("Unknown", {})

/** `Started`: launching or started, so not cancelled; its program's next steps will not run. */
export const CancelResult = Schema.Union([
  Schema.TaggedStruct("Cancelled", {}),
  Schema.TaggedStruct("Started", {}),
  Unknown,
])
export type CancelResult = typeof CancelResult.Type
/** `NotClaimed`: not due, taken by another caller, ended, or failed now because its deadline has passed. */
export const ClaimScheduleResult = Schema.Union([
  Schema.TaggedStruct("Claimed", {}),
  Schema.TaggedStruct("NotClaimed", {}),
  Unknown,
])
export type ClaimScheduleResult = typeof ClaimScheduleResult.Type
/** `NotClaimant`: another caller took the launch over, and its result counts. */
export const LaunchEndResult = Schema.Union([Done, Schema.TaggedStruct("NotClaimant", {})])
export type LaunchEndResult = typeof LaunchEndResult.Type
export const PlanStepResult = Schema.Union([Schema.TaggedStruct("Planned", {}), Schema.TaggedStruct("ProgramOver", {})])
export type PlanStepResult = typeof PlanStepResult.Type

type Input<T extends ScheduleRequest["_tag"]> = Omit<Extract<ScheduleRequest, { _tag: T }>, "_tag">

/**
 * How the edge changes schedules through the model. Each call but `make` and `planStep` returns once `scheduled_runs`
 * shows it. Throws `CreditsUnavailable` when the model did not answer.
 */
export interface SchedulesPort {
  /** Before the row is written: a schedule the model does not hold is never shown to the client. */
  readonly make: (input: Input<"MakeSchedule">) => Promise<void>
  readonly cancel: (input: Input<"CancelSchedule">) => Promise<CancelResult>
  readonly claim: (input: Input<"ClaimSchedule">) => Promise<ClaimScheduleResult>
  readonly start: (input: Input<"StartSchedule">) => Promise<LaunchEndResult>
  readonly refuse: (input: Input<"RefuseSchedule">) => Promise<LaunchEndResult>
  readonly stopProgram: (input: Input<"StopProgram">) => Promise<void>
  /** Schedule the program's next step, once; the edge then writes its row and links it. */
  readonly planStep: (input: Input<"PlanStep">) => Promise<PlanStepResult>
}

/** A port over the model's internal HTTP, as `creditsPort`. */
export function schedulesPort(send: (body: string) => Promise<Response>): SchedulesPort {
  const call = modelCall(ScheduleRequest, send)
  return {
    make: async (input) => void (await call({ _tag: "MakeSchedule", ...input }, Done)),
    cancel: (input) => call({ _tag: "CancelSchedule", ...input }, CancelResult),
    claim: (input) => call({ _tag: "ClaimSchedule", ...input }, ClaimScheduleResult),
    start: (input) => call({ _tag: "StartSchedule", ...input }, LaunchEndResult),
    refuse: (input) => call({ _tag: "RefuseSchedule", ...input }, LaunchEndResult),
    stopProgram: async (input) => void (await call({ _tag: "StopProgram", ...input }, Done)),
    planStep: (input) => call({ _tag: "PlanStep", ...input }, PlanStepResult),
  }
}
