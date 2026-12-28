// The schedules part of the model's internal HTTP: each request of shared/schedules.ts as a command. A schedule not in
// the state a step needs is an answer, not a failure.
import * as Effect from "effect/Effect"
import type { ScheduleRequest } from "../../shared/schedules.ts"
import { AccountId } from "../src/Account/Account.id.ts"
import { CreditsApi } from "../src/Credits.api.ts"
import { RunId } from "../src/Run/Run.id.ts"
import { ScheduleId } from "../src/Schedule/Schedule.id.ts"

const done = { _tag: "Done" as const }
const unknown = { _tag: "Unknown" as const }
const notClaimant = { _tag: "NotClaimant" as const }

export const answerSchedule = Effect.fnUntraced(function* (request: ScheduleRequest) {
  const credits = yield* CreditsApi.clientInProcess
  const scheduleId = ScheduleId.make(request.scheduleId)
  // The row shows the command before the answer.
  const projected = (sent: {
    readonly commits: ReadonlyArray<{ readonly stream: string; readonly version: number }>
  }) => credits.ScheduleProjected({ scheduleId }, { atLeast: sent.commits })
  switch (request._tag) {
    case "MakeSchedule": {
      const { startAt, steps, at } = request
      return yield* credits
        .MakeSchedule(
          { scheduleId, accountId: AccountId.make(request.keyId), startAt, steps, at },
          { commandId: `make-schedule:${scheduleId}` },
        )
        .pipe(Effect.as(done))
    }
    case "CancelSchedule": {
      const { by, at } = request
      return yield* credits
        .CancelSchedule(
          { scheduleId, accountId: AccountId.make(request.keyId), by, at },
          { commandId: `cancel-schedule:${scheduleId}:${by}:${at}` },
        )
        .pipe(
          Effect.tap(projected),
          Effect.map(({ reply }) => ({ _tag: reply.started ? ("Started" as const) : ("Cancelled" as const) })),
          Effect.catchTag("ScheduleUnknown", () => Effect.succeed(unknown)),
        )
    }
    case "ClaimSchedule": {
      const { by, at } = request
      return yield* credits
        .ClaimSchedule({ scheduleId, by, at }, { commandId: `claim-schedule:${scheduleId}:${by}` })
        .pipe(
          Effect.tap(projected),
          Effect.map(({ reply }) => ({ _tag: reply.claimed ? ("Claimed" as const) : ("NotClaimed" as const) })),
          Effect.catchTags({
            ScheduleUnknown: () => Effect.succeed(unknown),
            NotDue: () => Effect.succeed({ _tag: "NotClaimed" as const }),
          }),
        )
    }
    case "StartSchedule": {
      const { by, at } = request
      return yield* credits
        .StartSchedule(
          { scheduleId, by, runId: RunId.make(request.runId), at },
          { commandId: `start-schedule:${scheduleId}:${by}` },
        )
        .pipe(
          Effect.tap(projected),
          Effect.as(done),
          Effect.catchTag("NotClaimant", () => Effect.succeed(notClaimant)),
        )
    }
    case "RefuseSchedule": {
      const { by, code, message, retry, at } = request
      return yield* credits
        .RefuseSchedule(
          {
            scheduleId,
            by,
            runId: request.runId === null ? null : RunId.make(request.runId),
            code,
            message,
            retry,
            at,
          },
          { commandId: `refuse-schedule:${scheduleId}:${by}` },
        )
        .pipe(
          Effect.tap(projected),
          Effect.as(done),
          Effect.catchTag("NotClaimant", () => Effect.succeed(notClaimant)),
        )
    }
    case "StopProgram": {
      const { message, at } = request
      const sent = yield* credits.StopProgram(
        { scheduleId, message, at },
        { commandId: `stop-program:${scheduleId}:${at}` },
      )
      yield* projected(sent)
      return done
    }
    case "PlanStep":
      return yield* credits
        .PlanStep(
          { scheduleId, nextId: ScheduleId.make(request.nextId), at: request.at },
          { commandId: `plan-step:${scheduleId}:${request.at}` },
        )
        .pipe(
          Effect.as({ _tag: "Planned" as const }),
          Effect.catchTag("ProgramOver", () => Effect.succeed({ _tag: "ProgramOver" as const })),
        )
  }
})
