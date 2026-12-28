import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { RunId } from "../Run/Run.id.ts"
import { CancelSchedule } from "./CancelSchedule.command.ts"
import { ClaimSchedule, NotDue } from "./ClaimSchedule.command.ts"
import { BadSchedule, MakeSchedule } from "./MakeSchedule.command.ts"
import { NotClaimant } from "./NotClaimant.rejection.ts"
import { RefuseSchedule } from "./RefuseSchedule.command.ts"
import {
  ProgramStopped,
  ScheduleCancelled,
  ScheduleClaimed,
  ScheduleFailed,
  ScheduleMade,
  SchedulePostponed,
  ScheduleStarted,
  StepPlanned,
} from "./Schedule.events.ts"
import { ScheduleId } from "./Schedule.id.ts"
import { CLAIM_STUCK_MS, MAX_STEPS, SCHEDULE_WINDOW_MS, TICK_MS } from "./ScheduleTimes.ts"
import { ScheduleUnknown } from "./ScheduleUnknown.rejection.ts"
import { StartSchedule } from "./StartSchedule.command.ts"
import { StopProgram } from "./StopProgram.command.ts"

const Pending = {
  accountId: AccountId,
  startAt: Schema.Int,
  /** The program's steps not yet scheduled; 0 for a single run and a stopped program. */
  steps: Schema.Int,
}

export const ScheduleState = Schema.Union([
  Schema.TaggedStruct("None", {}),
  Schema.TaggedStruct("Scheduled", Pending),
  /** Taken by the caller `by` at `claimedAt`. */
  Schema.TaggedStruct("Launching", { ...Pending, by: Schema.String, claimedAt: Schema.Int }),
  /** `nextId` — the schedule of the program's next step, once there is one. */
  Schema.TaggedStruct("Started", {
    accountId: AccountId,
    runId: RunId,
    steps: Schema.Int,
    nextId: Schema.NullOr(ScheduleId),
  }),
  Schema.TaggedStruct("Failed", { accountId: AccountId }),
  Schema.TaggedStruct("Cancelled", { accountId: AccountId }),
])
export type ScheduleState = typeof ScheduleState.Type

/**
 * A run that starts later, and the steps of the program it opens: made once, launched by one caller at a time, tried
 * again each minute until its deadline, and ended once — started, failed or cancelled.
 */
export class Schedule extends Domain.Aggregate("Schedule", {
  id: ScheduleId,
  state: ScheduleState,
  initial: { _tag: "None" },
  commands: [MakeSchedule, CancelSchedule, ClaimSchedule, StartSchedule, RefuseSchedule, StopProgram],
  events: [StepPlanned],
  keyOf: (command) => command.scheduleId,
  decide: {
    MakeSchedule: (schedule, command) => {
      if (schedule._tag !== "None") return []
      if (command.steps < 0 || command.steps > MAX_STEPS) return new BadSchedule()
      return [
        new ScheduleMade({
          accountId: command.accountId,
          startAt: command.startAt,
          steps: command.steps,
          at: command.at,
        }),
      ]
    },
    CancelSchedule: (schedule, command) => {
      if (schedule._tag === "None" || schedule.accountId !== command.accountId) return new ScheduleUnknown()
      if (schedule._tag === "Scheduled") {
        const reason =
          command.by === "key"
            ? { code: "key_revoked", message: "The key that scheduled this run was revoked or rotated." }
            : null
        return [new ScheduleCancelled({ reason, at: command.at })]
      }
      // Between a step's end and the next one's start only this stops a program: its run has already ended.
      if ((schedule._tag === "Launching" || schedule._tag === "Started") && schedule.steps > 0) {
        const message =
          command.by === "key"
            ? "The program was stopped: its key was revoked or rotated."
            : "The program was stopped: its next steps will not run."
        return [new ProgramStopped({ message, at: command.at })]
      }
      return []
    },
    ClaimSchedule: (schedule, command) => {
      if (schedule._tag === "None") return new ScheduleUnknown()
      if (schedule._tag === "Scheduled" && command.at >= schedule.startAt) {
        if (command.at > schedule.startAt + SCHEDULE_WINDOW_MS + TICK_MS)
          return [
            new ScheduleFailed({
              code: "start_missed",
              message: "The run was not started before its deadline.",
              runId: null,
              at: command.at,
            }),
          ]
        return [new ScheduleClaimed({ by: command.by, at: command.at })]
      }
      // A launch cut off may have created its run: it is taken again whatever the deadline, to find that run.
      if (schedule._tag === "Launching" && command.at >= schedule.claimedAt + CLAIM_STUCK_MS)
        return [new ScheduleClaimed({ by: command.by, at: command.at })]
      return new NotDue()
    },
    StartSchedule: (schedule, command) => {
      if (schedule._tag !== "Launching" || schedule.by !== command.by) return new NotClaimant()
      return [new ScheduleStarted({ runId: command.runId, at: command.at })]
    },
    RefuseSchedule: (schedule, command) => {
      if (schedule._tag !== "Launching" || schedule.by !== command.by) return new NotClaimant()
      const { code, message, runId, at } = command
      if (command.retry && at + TICK_MS < schedule.startAt + SCHEDULE_WINDOW_MS)
        return [new SchedulePostponed({ code, message, at })]
      return [new ScheduleFailed({ code, message, runId, at })]
    },
    StopProgram: (schedule, command) =>
      schedule._tag === "Started" && schedule.steps > 0
        ? [new ProgramStopped({ message: command.message, at: command.at })]
        : [],
  },
  evolve: {
    ScheduleMade: (schedule, event) =>
      schedule._tag === "None"
        ? {
            _tag: "Scheduled" as const,
            accountId: event.accountId,
            startAt: event.startAt,
            steps: event.steps,
          }
        : schedule,
    ScheduleClaimed: (schedule, event) =>
      schedule._tag === "Scheduled" || schedule._tag === "Launching"
        ? {
            _tag: "Launching" as const,
            accountId: schedule.accountId,
            startAt: schedule.startAt,
            steps: schedule.steps,
            by: event.by,
            claimedAt: event.at,
          }
        : schedule,
    SchedulePostponed: (schedule) =>
      schedule._tag === "Launching"
        ? {
            _tag: "Scheduled" as const,
            accountId: schedule.accountId,
            startAt: schedule.startAt,
            steps: schedule.steps,
          }
        : schedule,
    ScheduleStarted: (schedule, event) =>
      schedule._tag === "Launching"
        ? {
            _tag: "Started" as const,
            accountId: schedule.accountId,
            runId: event.runId,
            steps: schedule.steps,
            nextId: null,
          }
        : schedule,
    ScheduleFailed: (schedule) =>
      schedule._tag === "Scheduled" || schedule._tag === "Launching"
        ? { _tag: "Failed" as const, accountId: schedule.accountId }
        : schedule,
    ScheduleCancelled: (schedule) =>
      schedule._tag === "Scheduled" ? { _tag: "Cancelled" as const, accountId: schedule.accountId } : schedule,
    ProgramStopped: (schedule) =>
      schedule._tag === "Launching" || schedule._tag === "Started" ? { ...schedule, steps: 0 } : schedule,
    StepPlanned: (schedule, event) =>
      schedule._tag === "Started" ? { ...schedule, steps: 0, nextId: event.nextId } : schedule,
  },
  reply: {
    CancelSchedule: (schedule) => ({ started: schedule._tag === "Launching" || schedule._tag === "Started" }),
    // A claim that found the deadline passed failed the schedule instead.
    ClaimSchedule: (schedule) => ({ claimed: schedule._tag === "Launching" }),
  },
  invariants: {
    // A program has no more steps left than it may have.
    StepsBounded: (schedule) =>
      (schedule._tag !== "Scheduled" && schedule._tag !== "Launching" && schedule._tag !== "Started") ||
      (schedule.steps >= 0 && schedule.steps <= MAX_STEPS),
    // Once its next step is scheduled, a step has none left to schedule: the program does not fork.
    NextOnce: (schedule) => schedule._tag !== "Started" || schedule.nextId === null || schedule.steps === 0,
  },
  transitions: {
    // An ended schedule stays ended: it is never launched again, and its run is never another.
    EndedStaysEnded: ({ before, after }) =>
      (before._tag !== "Started" && before._tag !== "Failed" && before._tag !== "Cancelled") ||
      (after._tag === before._tag &&
        (before._tag !== "Started" || (after._tag === "Started" && after.runId === before.runId))),
    // A stopped program stays stopped: no step comes back.
    StepsNeverGrow: ({ before, after }) =>
      (before._tag !== "Scheduled" && before._tag !== "Launching" && before._tag !== "Started") ||
      (after._tag !== "Scheduled" && after._tag !== "Launching" && after._tag !== "Started") ||
      after.steps <= before.steps,
  },
}) {}
