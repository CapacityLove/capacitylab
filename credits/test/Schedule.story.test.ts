import { type Step, Story } from "@alchemy.run/domain/Story"
import { it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { describe, expect } from "vitest"
import { MemoryCustomerStore } from "../src/Access/CustomerStore.ts"
import { AccountId } from "../src/Account/Account.id.ts"
import { CreditsHandlers, CreditsModel } from "../src/Credits.model.ts"
import { MemoryInviteDirectoryStore } from "../src/Invite/InviteDirectoryStore.ts"
import { MemoryLedgerStore } from "../src/Ledger/LedgerStore.ts"
import { RunId } from "../src/Run/Run.id.ts"
import { MemoryRunStore } from "../src/Run/RunStore.ts"
import { CancelSchedule } from "../src/Schedule/CancelSchedule.command.ts"
import { ClaimSchedule, NotDue } from "../src/Schedule/ClaimSchedule.command.ts"
import { BadSchedule, MakeSchedule } from "../src/Schedule/MakeSchedule.command.ts"
import { NotClaimant } from "../src/Schedule/NotClaimant.rejection.ts"
import { PlanStep, ProgramOver } from "../src/Schedule/PlanStep.command.ts"
import { RefuseSchedule } from "../src/Schedule/RefuseSchedule.command.ts"
import { Schedule } from "../src/Schedule/Schedule.aggregate.ts"
import {
  ProgramStopped,
  ScheduleCancelled,
  ScheduleClaimed,
  ScheduleFailed,
  ScheduleMade,
  SchedulePostponed,
  ScheduleStarted,
  StepPlanned,
} from "../src/Schedule/Schedule.events.ts"
import { ScheduleId } from "../src/Schedule/Schedule.id.ts"
import { ScheduleProjected } from "../src/Schedule/ScheduleProjected.query.ts"
import { memoryScheduleStore, type ScheduleChange } from "../src/Schedule/ScheduleStore.ts"
import { CLAIM_STUCK_MS, SCHEDULE_WINDOW_MS, TICK_MS } from "../src/Schedule/ScheduleTimes.ts"
import { ScheduleUnknown } from "../src/Schedule/ScheduleUnknown.rejection.ts"
import { StartSchedule } from "../src/Schedule/StartSchedule.command.ts"
import { StopProgram } from "../src/Schedule/StopProgram.command.ts"

// Stories of a schedule's life: every event the model commits, on the schedule and on its program's next step.
const storyOver = (written: Array<ScheduleChange> = []) =>
  Story.make(CreditsModel, {
    layer: CreditsHandlers.pipe(
      Layer.provide(
        Layer.mergeAll(
          MemoryLedgerStore,
          MemoryInviteDirectoryStore,
          MemoryRunStore,
          MemoryCustomerStore,
          memoryScheduleStore(written),
        ),
      ),
    ),
  })
const story = storyOver()

const accountId = AccountId.make("k-1")
const scheduleId = ScheduleId.make("sch-1")
const nextId = ScheduleId.make("sch-2")
const runId = RunId.make("r-1")
const schedule = Schedule.ref(scheduleId)
const next = Schedule.ref(nextId)

const START = 1_000_000
const DEADLINE = START + SCHEDULE_WINDOW_MS

const made = (steps = 0) => new ScheduleMade({ accountId, startAt: START, steps, at: 1 })
const claimed = (by = "cron-1", at = START) => new ScheduleClaimed({ by, at })
const started = new ScheduleStarted({ runId, at: START + 1 })
/** A schedule with `steps` after it, taken by `cron-1`. */
const launching = (steps = 0) => Story.given(schedule, made(steps), claimed())
/** The same, its run created. */
const running = (steps = 0) => Story.given(schedule, made(steps), claimed(), started)

const make = (steps: number) => Story.when(new MakeSchedule({ scheduleId, accountId, startAt: START, steps, at: 1 }))
const cancel = (by: "client" | "key" = "client", account = accountId) =>
  Story.when(new CancelSchedule({ scheduleId, accountId: account, by, at: 5 }))
const claim = (at: number, by = "cron-1") => Story.when(new ClaimSchedule({ scheduleId, by, at }))
const start = (by = "cron-1") => Story.when(new StartSchedule({ scheduleId, by, runId, at: START + 1 }))
const refuse = (at: number, { retry = true, by = "cron-1", run = null as RunId | null } = {}) =>
  Story.when(new RefuseSchedule({ scheduleId, by, runId: run, code: "host_busy", message: "busy", retry, at }))
const busy = { code: "host_busy", message: "busy" }
const plan = (id = nextId) => Story.when(new PlanStep({ scheduleId, nextId: id, at: START + 9 }))
const nothing: Step = Story.then(schedule)

describe("a schedule is made", () => {
  it.effect("once: a repeat records nothing", () => story(make(0), Story.then(schedule, made()), make(0), nothing))
  it.effect("with no more steps than a program has", () => story(make(3), Story.rejected(new BadSchedule())))
})

describe("a schedule is cancelled", () => {
  it.effect("before its start, by the client", () =>
    story(
      Story.given(schedule, made(2)),
      cancel(),
      Story.then(schedule, new ScheduleCancelled({ reason: null, at: 5 })),
      Story.replied({ started: false }),
      claim(START),
      Story.rejected(new NotDue()),
    ),
  )
  it.effect("with its key, and the client reads why", () =>
    story(
      Story.given(schedule, made()),
      cancel("key"),
      Story.then(
        schedule,
        new ScheduleCancelled({
          reason: { code: "key_revoked", message: "The key that scheduled this run was revoked or rotated." },
          at: 5,
        }),
      ),
    ),
  )
  it.effect("not once it is launching", () => story(launching(), cancel(), nothing, Story.replied({ started: true })))
  it.effect("not by another account", () =>
    story(
      Story.given(schedule, made()),
      cancel("client", AccountId.make("k-2")),
      Story.rejected(new ScheduleUnknown()),
    ),
  )
})

describe("a schedule is launched", () => {
  it.effect("not before its time", () =>
    story(Story.given(schedule, made()), claim(START - 1), Story.rejected(new NotDue())),
  )
  it.effect("by the caller that claimed it, once", () =>
    story(
      Story.given(schedule, made()),
      claim(START),
      Story.then(schedule, claimed()),
      Story.replied({ claimed: true }),
      claim(START + 1, "cron-2"),
      Story.rejected(new NotDue()),
      start("cron-2"),
      Story.rejected(new NotClaimant()),
      start(),
      Story.then(schedule, started),
    ),
  )
  it.effect("by another caller once the first was cut off, and the first one's result no longer counts", () =>
    story(
      launching(),
      claim(START + CLAIM_STUCK_MS, "cron-2"),
      Story.then(schedule, claimed("cron-2", START + CLAIM_STUCK_MS)),
      refuse(START + CLAIM_STUCK_MS + 1),
      Story.rejected(new NotClaimant()),
      start("cron-2"),
      Story.then(schedule, started),
    ),
  )
  it.effect("not hours late: nobody took it before its deadline", () =>
    story(
      Story.given(schedule, made(2)),
      claim(DEADLINE + TICK_MS + 1),
      Story.then(
        schedule,
        new ScheduleFailed({
          code: "start_missed",
          message: "The run was not started before its deadline.",
          runId: null,
          at: DEADLINE + TICK_MS + 1,
        }),
      ),
      Story.replied({ claimed: false }),
    ),
  )
  it.effect("a schedule the model does not hold is not claimed", () =>
    story(claim(START), Story.rejected(new ScheduleUnknown())),
  )
})

describe("a refused launch", () => {
  it.effect("is tried again while the next minute is before the deadline", () =>
    story(
      launching(),
      refuse(START + 1),
      Story.then(schedule, new SchedulePostponed({ ...busy, at: START + 1 })),
      claim(START + TICK_MS, "cron-2"),
      Story.then(schedule, claimed("cron-2", START + TICK_MS)),
    ),
  )
  it.effect("fails at the deadline", () =>
    story(
      launching(),
      refuse(DEADLINE - TICK_MS),
      Story.then(schedule, new ScheduleFailed({ ...busy, runId: null, at: DEADLINE - TICK_MS })),
    ),
  )
  it.effect("fails at once when it would not pass, with the run it made", () =>
    story(
      launching(),
      refuse(START + 1, { retry: false, run: runId }),
      Story.then(schedule, new ScheduleFailed({ ...busy, runId, at: START + 1 })),
    ),
  )
})

describe("a program", () => {
  it.effect("schedules its next step once, with one step fewer", () =>
    story(
      running(2),
      plan(),
      Story.then(schedule, new StepPlanned({ nextId, at: START + 9 })),
      Story.then(next, new ScheduleMade({ accountId, startAt: START + 9, steps: 1, at: START + 9 })),
      plan(),
      nothing,
      plan(ScheduleId.make("sch-3")),
      Story.rejected(new ProgramOver()),
    ),
  )
  it.effect("stopped by the client between two steps schedules no other", () =>
    story(
      running(1),
      cancel(),
      Story.then(
        schedule,
        new ProgramStopped({ message: "The program was stopped: its next steps will not run.", at: 5 }),
      ),
      Story.replied({ started: true }),
      plan(),
      Story.rejected(new ProgramOver()),
    ),
  )
  it.effect("stopped with its key while its step is launching: the step starts, nothing after it", () =>
    story(
      launching(1),
      cancel("key"),
      Story.then(
        schedule,
        new ProgramStopped({ message: "The program was stopped: its key was revoked or rotated.", at: 5 }),
      ),
      start(),
      Story.then(schedule, started),
      plan(),
      Story.rejected(new ProgramOver()),
    ),
  )
  it.effect("ends when its step gives nothing to go on from", () =>
    story(
      running(1),
      Story.when(new StopProgram({ scheduleId, message: "no limit found", at: 7 })),
      Story.then(schedule, new ProgramStopped({ message: "no limit found", at: 7 })),
      Story.when(new StopProgram({ scheduleId, message: "no limit found", at: 8 })),
      nothing,
    ),
  )
  it.effect("has no next step before this one has started, or after the last", () =>
    story(
      Story.given(next, made(1)),
      Story.when(new PlanStep({ scheduleId: nextId, nextId: scheduleId, at: 9 })),
      Story.rejected(new ProgramOver()),
      running(0),
      plan(ScheduleId.make("sch-3")),
      Story.rejected(new ProgramOver()),
    ),
  )
})

it.effect("the projection writes each change of the row, and leaves the next step's link to the edge", () =>
  Effect.gen(function* () {
    const written: Array<ScheduleChange> = []
    yield* storyOver(written)(
      Story.given(schedule, made(1)),
      claim(START),
      Story.then(schedule, claimed()),
      refuse(START + 1),
      Story.then(schedule, new SchedulePostponed({ ...busy, at: START + 1 })),
      claim(START + 2, "cron-2"),
      Story.then(schedule, claimed("cron-2", START + 2)),
      start("cron-2"),
      Story.then(schedule, started),
      plan(),
      Story.then(schedule, new StepPlanned({ nextId, at: START + 9 })),
      Story.then(next, new ScheduleMade({ accountId, startAt: START + 9, steps: 0, at: START + 9 })),
      Story.query(ScheduleProjected, { scheduleId }, true),
    )
    expect(written).toEqual([
      { _tag: "Claimed", scheduleId, at: START },
      { _tag: "Postponed", scheduleId, reason: busy, at: START + 1 },
      { _tag: "Claimed", scheduleId, at: START + 2 },
      { _tag: "Started", scheduleId, runId, at: START + 1 },
    ])
  }),
)
