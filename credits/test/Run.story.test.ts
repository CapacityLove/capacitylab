import { MemoryCustomerStore } from "../src/Access/CustomerStore.ts"
import { MemoryScheduleStore } from "../src/Schedule/ScheduleStore.ts"
import { CommandIdReused } from "@alchemy.run/domain"
import { type Step, Story } from "@alchemy.run/domain/Story"
import { it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { describe, expect } from "vitest"
import { AccessKeyId } from "../src/Access/AccessKey.id.ts"
import { KeyBudget } from "../src/Budget/KeyBudget.aggregate.ts"
import { BudgetReturned, BudgetSet, BudgetSpent } from "../src/Budget/KeyBudget.events.ts"
import { Account } from "../src/Account/Account.aggregate.ts"
import { CreditsCharged, CreditsCompensated, CreditsGranted, CreditsRefunded } from "../src/Account/Account.events.ts"
import { AccountId } from "../src/Account/Account.id.ts"
import { CreditsHandlers, CreditsModel } from "../src/Credits.model.ts"
import { MemoryInviteDirectoryStore } from "../src/Invite/InviteDirectoryStore.ts"
import { LedgerEntry } from "../src/Ledger/LedgerEntry.query.ts"
import { MemoryLedgerStore } from "../src/Ledger/LedgerStore.ts"
import { AbandonLaunch, AlreadyLaunched } from "../src/Run/AbandonLaunch.command.ts"
import { AwaitStart } from "../src/Run/AwaitStart.command.ts"
import { ClaimPart, JobUnavailable } from "../src/Run/ClaimPart.command.ts"
import { type ClosePath, CloseRun, NotClosable, NotOverdue } from "../src/Run/CloseRun.command.ts"
import { CompensateRun, CompensationExceeded } from "../src/Run/CompensateRun.command.ts"
import { ConfirmMachinesGone, NotClosed } from "../src/Run/ConfirmMachinesGone.command.ts"
import { EndPart, ResultNotExpected } from "../src/Run/EndPart.command.ts"
import {
  BadPlan,
  InsufficientCredits,
  KeyPeriodBudget,
  KeyRunBudget,
  LaunchAbandoned,
  LaunchRun,
  launchCommandId,
} from "../src/Run/LaunchRun.command.ts"
import { RequestStop } from "../src/Run/RequestStop.command.ts"
import { Run } from "../src/Run/Run.aggregate.ts"
import {
  LaunchClaimed,
  LoadAllowed,
  MachinesGone,
  PartClaimed,
  PartFinished,
  RunAbandoned,
  RunClosed,
  RunCompensated,
  RunLaunched,
  RunStarted,
  RunWaiting,
  StopRequested,
} from "../src/Run/Run.events.ts"
import { RunId } from "../src/Run/Run.id.ts"
import { RunProjected } from "../src/Run/RunProjected.query.ts"
import { Runs } from "../src/Run/Runs.projection.ts"
import { type RunChange, memoryRunStore } from "../src/Run/RunStore.ts"
import { FINISH_GRACE_MS, START_GRACE_MS, STOP_RESULT_MS } from "../src/Run/RunTimes.ts"
import { NotReady, StartRun } from "../src/Run/StartRun.command.ts"

// Stories of the run's life: every event the model commits, on the run, its parts and its account, is asserted.
const story = Story.make(CreditsModel, {
  layer: CreditsHandlers.pipe(
    Layer.provide(
      Layer.mergeAll(
        MemoryLedgerStore,
        MemoryInviteDirectoryStore,
        memoryRunStore([]),
        MemoryCustomerStore,
        MemoryScheduleStore,
      ),
    ),
  ),
})

const accountId = AccountId.make("k-1")
const runId = RunId.make("r-1")
const otherRunId = RunId.make("r-2")
const account = Account.ref(accountId)
const run = Run.ref(runId)
const otherRun = Run.ref(otherRunId)
/** The key that pays in the stories that are not about its limits, and the periods its launches count in. */
const keyId = AccessKeyId.make("ak-1")
const DAY = 20_000
const MONTH = 24_300
const budgeted = { budgetId: keyId, day: DAY, month: MONTH }
const budget = KeyBudget.ref(keyId)
const spent = (amount: number, id: string = runId, day = DAY, month = MONTH) =>
  new BudgetSpent({ accountId, runId: id, amount, day, month })
const returned = (amount: number, day = DAY, month = MONTH) =>
  new BudgetReturned({ accountId, runId, amount, day, month })
const limited = (limits: Partial<{ run: number; day: number; month: number }>) =>
  new BudgetSet({
    accountId,
    run: null,
    day: null,
    month: null,
    maxRps: null,
    hosts: null,
    ...limits,
    at: 1,
    by: "cabinet",
  })
const granted = new CreditsGranted({ ref: "grant:1", amount: 40, kind: "grant", note: null })

/** The plan: 5 minutes, 2 credits a minute a part. One machine starts at its claim; several at the barrier. */
const MINUTES = 5
const RATE = 2
const RUN_MS = 300_000
const T0 = 1_000
const planOf = (parts: number) => ({
  price: MINUTES * RATE * parts,
  parts,
  minutes: MINUTES,
  rate: RATE * parts,
  coordinated: parts > 1,
  claimUntil: parts > 1 ? 60_001 : 1 + START_GRACE_MS,
  runMs: RUN_MS,
})
const launched = (parts = 1) => new RunLaunched({ accountId, ...planOf(parts), at: 1 })
/** Part `part` took its job for the caller `m-<part>`. */
const claimed = (part: number, at: number, coordinated: boolean, by = `m-${part}`) =>
  new PartClaimed({ part, rate: RATE, at, coordinated, by })
/** An account with 40 credits that paid for a run of `parts` machines. */
const paid = (parts = 1) =>
  [
    Story.given(account, granted, new CreditsCharged({ runId, price: planOf(parts).price })),
    Story.given(run, launched(parts)),
  ] as const
/** A run of `parts` machines that took their jobs at 10 and started at T0. */
const running = (parts = 1) =>
  [
    ...paid(parts),
    Story.given(
      run,
      ...Array.from({ length: parts }, (_, part) => claimed(part, 10, parts > 1)),
      ...(parts > 1
        ? [new RunStarted({ t0: T0 }), new LoadAllowed({ at: T0 })]
        : [new LoadAllowed({ at: 10 }), new RunStarted({ t0: T0 })]),
    ),
  ] as const

const claim = (part: number, at = 10, { rate = RATE, by = `m-${part}`, attempt = "" } = {}) =>
  Story.when(new ClaimPart({ runId, part, rate, at, by }), { commandId: `claim:${runId}:${part}${attempt}` })
const start = (t0: number) => Story.when(new StartRun({ runId, t0 }), { commandId: `start:${runId}:${t0}` })
const stop = (at: number, graceMs?: number) =>
  Story.when(new RequestStop({ runId, at, ...(graceMs === undefined ? {} : { graceMs }) }), {
    commandId: `stop:${runId}:${at}`,
  })
const end = (part: number, outcome: "done" | "lost", at: number, { rate = RATE, attempt = "" } = {}) =>
  Story.when(new EndPart({ runId, part, rate, outcome, at }), { commandId: `end:${runId}:${part}${attempt}` })
const finished = (part: number, outcome: "done" | "lost", at: number, charge: number) =>
  new PartFinished({ part, outcome, at, rate: RATE, charge })
/** A part's end, given. */
const ended = (part: number, outcome: "done" | "lost", at: number, charge: number) =>
  [Story.given(run, finished(part, outcome, at, charge))] as const
/**
 * Another command under a part's command id (`claim:<run>:<part>`, `end:<run>:<part>`): refused, as the model keeps a
 * part's claim and end once by that id. The domain refuses it for every command, so no command declares it.
 */
const reused = (commandId: string): Step => Story.rejected(new CommandIdReused({ commandId }))
const close = (path: ClosePath, at: number, { detail = null as string | null, by = accountId, id = runId } = {}) =>
  Story.when(new CloseRun({ accountId: by, runId: id, path, at, detail }), {
    commandId: `close:${id}:${path}:${at}`,
  })
const closed = (
  outcome: "done" | "stopped" | "failed",
  error: string | null,
  at: number,
  charge: number,
  owed: number,
) => new RunClosed({ outcome, error, at, charge, owed })
const refunded = (amount: number) => new CreditsRefunded({ runId, amount })
const gone = (by: "fly" | "operator") =>
  Story.when(new ConfirmMachinesGone({ ...budgeted, accountId, runId, by }), { commandId: `gone:${runId}:${by}` })
const REASON = "the region was down"
const compensate = (amount: number, ref: string, { by = accountId } = {}) =>
  Story.when(new CompensateRun({ accountId: by, runId, ref, amount, reason: REASON, by: "operator" }), {
    commandId: `compensate:${runId}:${ref}`,
  })
/** The run's and the account's events of a compensation; `total` is all the run gave back so far. */
const compensated = (ref: string, amount: number, total: number) =>
  [
    Story.then(run, new RunCompensated({ ref, amount, total, reason: REASON, by: "operator" })),
    Story.then(account, new CreditsCompensated({ runId, ref, amount })),
  ] as const

describe("a run's launch", () => {
  it.effect(
    "launches once with its plan: the price is taken with the run, a repeat records nothing, a shortfall nothing",
    () =>
      story(
        Story.given(account, granted),
        Story.when(new LaunchRun({ ...budgeted, accountId, runId, ...planOf(2), at: 1 }), {
          commandId: launchCommandId(runId),
        }),
        Story.then(account, new CreditsCharged({ runId, price: 20 })),
        Story.then(budget, spent(20)),
        Story.then(run, launched(2)),
        Story.replied({ launched: true, balance: 20 }),
        Story.when(new LaunchRun({ ...budgeted, accountId, runId, ...planOf(2), at: 1 }), {
          commandId: `${launchCommandId(runId)}:again`,
        }),
        Story.then(account),
        Story.then(run),
        Story.replied({ launched: false, balance: 20 }),
        Story.when(
          new LaunchRun({
            ...budgeted,
            accountId,
            runId: otherRunId,
            ...planOf(1),
            price: 21,
            minutes: 21,
            rate: 1,
            at: 2,
          }),
        ),
        Story.rejected(new InsufficientCredits({ price: 21, balance: 20 })),
      ),
  )

  it.effect("refuses a plan that does not add up", () => {
    const bad = (plan: Partial<ReturnType<typeof planOf>>) => [
      Story.when(new LaunchRun({ ...budgeted, accountId, runId: otherRunId, ...planOf(2), ...plan, at: 2 })),
      Story.rejected(new BadPlan()),
    ]
    return story(
      Story.given(account, granted),
      // The price is not the minutes times the rate.
      ...bad({ price: 19 }),
      // No machine, or more than eight.
      ...bad({ parts: 0 }),
      ...bad({ parts: 51, rate: 51, price: 255 }),
      // A part would pay less than a credit a minute.
      ...bad({ parts: 3, rate: 2, price: 10 }),
      // No minutes, no length.
      ...bad({ minutes: 0, price: 0 }),
      ...bad({ runMs: 0 }),
      // Claims past the start's grace.
      ...bad({ claimUntil: 2 + START_GRACE_MS + 1 }),
    )
  })

  it.effect("an abandoned request is never launched; a launched run is not abandoned", () =>
    story(
      Story.given(account, granted),
      Story.when(new AbandonLaunch({ runId, at: 5 }), { commandId: `abandon:${runId}` }),
      Story.then(run, new RunAbandoned({ at: 5 })),
      Story.when(new AbandonLaunch({ runId, at: 6 })),
      Story.then(run),
      Story.when(new LaunchRun({ ...budgeted, accountId, runId, ...planOf(1), at: 7 }), {
        commandId: launchCommandId(runId),
      }),
      Story.rejected(new LaunchAbandoned()),
      Story.then(account),
      Story.when(new LaunchRun({ ...budgeted, accountId, runId: otherRunId, ...planOf(1), at: 7 })),
      Story.then(account, new CreditsCharged({ runId: otherRunId, price: 10 })),
      Story.then(budget, spent(10, otherRunId)),
      Story.then(otherRun, new RunLaunched({ accountId, ...planOf(1), at: 7 })),
      Story.when(new AbandonLaunch({ runId: otherRunId, at: 8 })),
      Story.rejected(new AlreadyLaunched()),
    ),
  )
})

describe("a key's budget", () => {
  const launch = (id: RunId, price: number, period: Partial<typeof budgeted> = {}) =>
    Story.when(
      new LaunchRun({
        ...budgeted,
        ...period,
        accountId,
        runId: id,
        ...planOf(1),
        price,
        minutes: price,
        rate: 1,
        at: 1,
      }),
      { commandId: launchCommandId(id) },
    )
  const charged = (id: RunId, price: number, period: { day?: number; month?: number } = {}) => [
    Story.then(account, new CreditsCharged({ runId: id, price })),
    Story.then(Run.ref(id), new RunLaunched({ accountId, ...planOf(1), price, minutes: price, rate: 1, at: 1 })),
    Story.then(budget, spent(price, id, period.day, period.month)),
  ]

  it.effect("refuses a run over the key's limit and takes one exactly on it", () =>
    story(
      Story.given(account, granted),
      Story.given(budget, limited({ run: 2 })),
      launch(runId, 3),
      Story.rejected(new KeyRunBudget({ price: 3, limit: 2 })),
      Story.then(account),
      Story.then(budget),
      launch(otherRunId, 2),
      ...charged(otherRunId, 2),
    ),
  )

  it.effect("counts the day and the month, and starts again with the next", () =>
    story(
      Story.given(account, granted),
      Story.given(budget, limited({ day: 10, month: 12 }), spent(8, "r-0")),
      launch(runId, 3),
      Story.rejected(new KeyPeriodBudget({ period: "day", price: 3, limit: 10, spent: 8 })),
      launch(otherRunId, 3, { day: DAY + 1 }),
      ...charged(otherRunId, 3, { day: DAY + 1 }),
      launch(RunId.make("r-3"), 2, { day: DAY + 1 }),
      Story.rejected(new KeyPeriodBudget({ period: "month", price: 2, limit: 12, spent: 11 })),
      launch(RunId.make("r-4"), 2, { day: DAY + 1, month: MONTH + 1 }),
      ...charged(RunId.make("r-4"), 2, { day: DAY + 1, month: MONTH + 1 }),
    ),
  )

  it.effect("counts what a key spent before it had a limit", () =>
    story(
      Story.given(account, granted),
      Story.given(budget, spent(8, "r-0"), limited({ day: 10 })),
      launch(runId, 3),
      Story.rejected(new KeyPeriodBudget({ period: "day", price: 3, limit: 10, spent: 8 })),
    ),
  )

  it.effect("a refund frees the day it was taken from, not a later one", () =>
    story(
      ...running(),
      Story.given(budget, limited({ day: 10 }), spent(10)),
      Story.given(run, finished(0, "done", T0 + 60_000, 2), closed("done", null, T0 + 60_000, 2, 8)),
      gone("fly"),
      Story.then(account, refunded(8)),
      Story.then(run, new MachinesGone({ by: "fly", refund: 8 })),
      Story.then(budget, returned(8)),
      launch(otherRunId, 8),
      ...charged(otherRunId, 8),
      launch(RunId.make("r-3"), 1),
      Story.rejected(new KeyPeriodBudget({ period: "day", price: 1, limit: 10, spent: 10 })),
    ),
  )
})

describe("a run's parts", () => {
  it.effect("a coordinated run: parts claim once within the plan, then start together at the barrier", () =>
    story(
      ...paid(2),
      claim(0),
      Story.then(run, claimed(0, 10, true)),
      // A part claims once: the same call repeated records nothing, another call is refused.
      claim(0),
      Story.then(run),
      claim(0, 11, { by: "m-0-again" }),
      reused(`claim:${runId}:0`),
      start(T0),
      Story.rejected(new NotReady()),
      claim(2),
      Story.rejected(new JobUnavailable()),
      // Over the plan's rates.
      claim(1, 10, { rate: 3 }),
      Story.rejected(new JobUnavailable()),
      claim(1, 10, { attempt: ":rate" }),
      Story.then(run, claimed(1, 10, true)),
      start(T0),
      Story.then(run, new RunStarted({ t0: T0 }), new LoadAllowed({ at: T0 })),
      Story.state(run, { _tag: "Running", t0: T0, claimed: 2, claimedRate: 4, openRate: 4, loadAllowedAt: T0 }),
      start(T0 + 10),
      Story.rejected(new NotReady()),
    ),
  )

  it.effect("a late claim and a claim after a stop get no job", () =>
    story(
      ...paid(2),
      claim(0, 60_002),
      Story.rejected(new JobUnavailable()),
      claim(0, 60_001, { attempt: ":in-time" }),
      Story.then(run, claimed(0, 60_001, true)),
      stop(60_010),
      Story.then(run, new StopRequested({ at: 60_010 })),
      stop(60_020),
      Story.then(run),
      claim(1, 60_000),
      Story.rejected(new JobUnavailable()),
    ),
  )

  it.effect("one machine: its claim allows the load, and its first progress starts it, not before the claim", () =>
    story(
      ...paid(1),
      claim(0, 10),
      Story.then(run, claimed(0, 10, false), new LoadAllowed({ at: 10 })),
      start(5),
      Story.rejected(new NotReady()),
      start(T0),
      Story.then(run, new RunStarted({ t0: T0 })),
    ),
  )

  it.effect("after a stop, a start from the moment the one machine took its job counts; a later one does not", () =>
    story(
      ...paid(1),
      claim(0, 10),
      Story.then(run, claimed(0, 10, false), new LoadAllowed({ at: 10 })),
      stop(40),
      Story.then(run, new StopRequested({ at: 40 })),
      start(40),
      Story.rejected(new NotReady()),
      start(10),
      Story.then(run, new RunStarted({ t0: 10 })),
    ),
  )

  it.effect("a part pays its rate for its minutes from t0, rounded up, at most the plan's; it ends once", () =>
    story(
      ...running(2),
      // 2 minutes and 10 seconds: 3 minutes.
      end(0, "done", T0 + 130_000),
      Story.then(run, finished(0, "done", T0 + 130_000, 6)),
      Story.replied({ remaining: 1, done: 1, charge: 6 }),
      // A part ends once: the same end repeated gets its answer again, another end of the part is refused.
      end(0, "done", T0 + 130_000),
      Story.then(run),
      Story.replied({ remaining: 1, done: 1, charge: 6 }),
      end(0, "lost", T0 + 160_000),
      reused(`end:${runId}:0`),
      // Above the rate still going (2), though within the claimed rates (4).
      end(1, "lost", T0 + 400_000, { rate: 3, attempt: ":over" }),
      Story.rejected(new ResultNotExpected()),
      // Past the plan's length: its minutes, no more.
      end(1, "lost", T0 + 400_000),
      Story.then(run, finished(1, "lost", T0 + 400_000, 10)),
      Story.replied({ remaining: 0, done: 1, charge: 16 }),
    ),
  )

  it.effect("a part that ends before t0 pays nothing, one second after it pays a minute", () => {
    // The barrier sets t0 ahead of now.
    const t0 = 120_000
    return story(
      ...paid(2),
      Story.given(run, claimed(0, 10, true), claimed(1, 10, true), new RunStarted({ t0 }), new LoadAllowed({ at: t0 })),
      // Lost a minute and more before the start.
      end(0, "lost", t0 - 61_000),
      Story.then(run, finished(0, "lost", t0 - 61_000, 0)),
      Story.replied({ remaining: 1, done: 0, charge: 0 }),
      end(1, "done", t0 + 1_000),
      Story.then(run, finished(1, "done", t0 + 1_000, 2)),
      Story.replied({ remaining: 0, done: 1, charge: 2 }),
    )
  })

  it.effect("a run without a coordinator of two machines: the load is allowed with the last claim", () =>
    story(
      Story.given(account, granted, new CreditsCharged({ runId, price: 20 })),
      Story.given(run, new RunLaunched({ accountId, ...planOf(2), coordinated: false, at: 1 })),
      claim(0),
      Story.then(run, claimed(0, 10, false)),
      claim(1),
      Story.then(run, claimed(1, 10, false), new LoadAllowed({ at: 10 })),
    ),
  )

  it.effect("a part ends only while one is still going, even at less than the rate it claimed", () =>
    story(
      ...paid(2),
      claim(0),
      Story.then(run, claimed(0, 10, true)),
      end(0, "lost", 5_000, { rate: 1 }),
      Story.then(run, new PartFinished({ part: 0, outcome: "lost", at: 5_000, rate: 1, charge: 0 })),
      end(1, "done", 5_000, { rate: 1 }),
      Story.rejected(new ResultNotExpected()),
    ),
  )

  it.effect("a part that ends at t0 pays nothing", () =>
    story(...running(2), end(0, "lost", T0), Story.then(run, finished(0, "lost", T0, 0))),
  )

  it.effect("without t0 a part pays nothing; with no part going at its rate, no part has a result", () =>
    story(
      ...paid(2),
      claim(0),
      Story.then(run, claimed(0, 10, true)),
      // Above the rate still going.
      end(1, "done", 5_000, { rate: 3 }),
      Story.rejected(new ResultNotExpected()),
      end(0, "lost", 5_000),
      Story.then(run, finished(0, "lost", 5_000, 0)),
      Story.replied({ remaining: 0, done: 0, charge: 0 }),
      // Every part that took its job has ended.
      end(1, "done", 5_000, { attempt: ":unclaimed" }),
      Story.rejected(new ResultNotExpected()),
    ),
  )
})

describe("a run's close", () => {
  it.effect(
    "result: done, the parts' charges; nothing back until the machines are gone; a second closer did not close",
    () =>
      story(
        ...running(1),
        ...ended(0, "done", T0 + 150_000, 6),
        close("result", T0 + 160_000),
        Story.then(run, closed("done", null, T0 + 160_000, 6, 4)),
        Story.then(account),
        Story.replied({ closed: true, charge: 6 }),
        // The same close again: the first answer.
        close("result", T0 + 160_000),
        Story.then(run),
        Story.then(account),
        Story.replied({ closed: true, charge: 6 }),
        // Another closer lost the race.
        close("stop", T0 + 170_000),
        Story.then(run),
        Story.then(account),
        Story.replied({ closed: false, charge: 6 }),
        end(0, "done", T0 + 180_000, { attempt: ":late" }),
        Story.rejected(new ResultNotExpected()),
      ),
  )

  it.effect("result after a stop was asked: stopped", () =>
    story(
      ...running(1),
      Story.given(run, new StopRequested({ at: T0 + 30_000 })),
      ...ended(0, "done", T0 + 40_000, 2),
      close("result", T0 + 41_000),
      Story.then(run, closed("stopped", null, T0 + 41_000, 2, 8)),
      Story.then(account),
    ),
  )

  it.effect("result of a run that never started (the setup's summary): done, free", () =>
    story(
      ...paid(1),
      Story.given(run, claimed(0, 10, false), new LoadAllowed({ at: 10 })),
      ...ended(0, "done", 5_000, 0),
      close("result", 5_000),
      Story.then(run, closed("done", null, 5_000, 0, 10)),
      Story.then(account),
    ),
  )

  it.effect("result needs a part with a result; no_result needs none", () =>
    story(
      ...running(2),
      ...ended(0, "lost", T0 + 60_000, 2),
      close("result", T0 + 61_000),
      Story.rejected(new NotClosable()),
      ...ended(1, "done", T0 + 60_000, 2),
      close("no_result", T0 + 62_000),
      Story.rejected(new NotClosable()),
    ),
  )

  it.effect("no_result: failed, the parts' charges", () =>
    story(
      ...running(1),
      ...ended(0, "lost", T0 + 60_000, 2),
      close("no_result", T0 + 61_000),
      Story.then(run, closed("failed", "no_result", T0 + 61_000, 2, 8)),
      Story.then(account),
    ),
  )

  it.effect("a stop with a grace: asked again it only comes sooner, and the run has that much longer to answer", () =>
    story(
      ...running(1),
      stop(T0 + 10_000, 60_000),
      Story.then(run, new StopRequested({ at: T0 + 10_000, graceMs: 60_000 })),
      stop(T0 + 11_000, 60_000),
      Story.then(run),
      stop(T0 + 12_000, 30_000),
      Story.then(run, new StopRequested({ at: T0 + 12_000, graceMs: 30_000 })),
      // 25 s after the stop, and the 28 s its grace is longer than the usual 2 s.
      close("reconcile", T0 + 64_999),
      Story.rejected(new NotOverdue()),
      close("reconcile", T0 + 65_000),
      Story.then(run, closed("stopped", null, T0 + 65_000, 4, 6)),
      Story.then(account),
    ),
  )

  it.effect("no_result after a stop was asked: stopped, no error", () =>
    story(
      ...running(1),
      Story.given(run, new StopRequested({ at: T0 + 30_000 })),
      ...ended(0, "lost", T0 + 60_000, 2),
      close("no_result", T0 + 61_000),
      Story.then(run, closed("stopped", null, T0 + 61_000, 2, 8)),
      Story.then(account),
    ),
  )

  it.effect("setup: a run that never started is done and free; a started one is not closed this way", () =>
    story(
      ...paid(1),
      Story.given(run, claimed(0, 10, false), new LoadAllowed({ at: 10 })),
      Story.given(
        otherRun,
        launched(1),
        claimed(0, 10, false),
        new LoadAllowed({ at: 10 }),
        new RunStarted({ t0: T0 }),
      ),
      close("setup", 2_000, { id: otherRunId }),
      Story.rejected(new NotClosable()),
      close("setup", 2_000),
      Story.then(run, closed("done", null, 2_000, 0, 10)),
      Story.then(account),
    ),
  )

  it.effect(
    "stop, asked or not: stopped, the ended parts' charges and the open parts' rates for the run's minutes",
    () =>
      story(
        ...running(2),
        ...ended(0, "done", T0 + 30_000, 2),
        close("stop", T0 + 90_000),
        // 2 for the ended part, 2 credits a minute for 2 minutes for the open one.
        Story.then(run, closed("stopped", null, T0 + 90_000, 6, 14)),
        Story.then(account),
        Story.replied({ closed: true, charge: 6 }),
      ),
  )

  it.effect("launch: Fly refused a machine before the start; the error carries the region and reason", () =>
    story(
      ...paid(1),
      close("launch", 6, { detail: "fra: no capacity" }),
      Story.then(run, closed("failed", "launch_refused: fra: no capacity", 6, 0, 10)),
      Story.then(account),
    ),
  )

  it.effect("key_revoked: the key was revoked while launching; neither path closes a started run", () =>
    story(
      ...running(1),
      close("launch", T0 + 5, { detail: "fra: no capacity" }),
      Story.rejected(new NotClosable()),
      close("key_revoked", T0 + 5),
      Story.rejected(new NotClosable()),
      Story.given(otherRun, launched(1)),
      close("key_revoked", 6, { id: otherRunId }),
      Story.then(otherRun, closed("failed", "key_revoked", 6, 0, 10)),
      Story.then(account),
    ),
  )

  it.effect(
    "barrier: a coordinated run whose start did not open; the error names the regions; one machine has no barrier",
    () =>
      story(
        ...paid(2),
        Story.given(otherRun, launched(1)),
        close("barrier", 6, { id: otherRunId, detail: "fra" }),
        Story.rejected(new NotClosable()),
        close("barrier", 70_000, { detail: "fra, ams" }),
        Story.then(run, closed("failed", "generator_did_not_start: fra, ams", 70_000, 0, 20)),
        Story.then(account),
      ),
  )

  it.effect(
    "barrier: a start the model gave but the parts never got is free; once a part ended, there was a load",
    () =>
      story(
        ...running(2),
        close("barrier", T0 + 90_000, { detail: "start not confirmed" }),
        Story.then(run, closed("failed", "generator_did_not_start: start not confirmed", T0 + 90_000, 0, 20)),
        Story.then(account),
      ),
  )

  it.effect("barrier: a run its client stopped before the parts got the start is stopped, not failed", () =>
    story(
      ...running(2),
      Story.given(run, new StopRequested({ at: T0 + 10 })),
      close("barrier", T0 + 20),
      Story.then(run, closed("stopped", null, T0 + 20, 0, 20)),
      Story.then(account),
    ),
  )

  it.effect("barrier: refused once a part of the started run ended", () =>
    story(
      ...running(2),
      end(0, "lost", T0 + 1_000),
      Story.then(run, finished(0, "lost", T0 + 1_000, 2)),
      close("barrier", T0 + 90_000),
      Story.rejected(new NotClosable()),
    ),
  )

  // An armed run: its ready machines wait up to 60 s for the client's start.
  const WAIT_MS = 60_000
  const armed = [
    Story.given(account, granted, new CreditsCharged({ runId, price: 20 })),
    Story.given(
      run,
      new RunLaunched({ accountId, ...planOf(2), at: 1, waitMs: WAIT_MS }),
      claimed(0, 10, true),
      claimed(1, 10, true),
    ),
  ] as const
  const wait = (at: number, id = "") => Story.when(new AwaitStart({ runId, at }), { commandId: `await:${runId}${id}` })
  const waiting = Story.given(run, new RunWaiting({ at: 100, until: 100 + WAIT_MS }))

  it.effect("armed: its wait begins once, and the minutes count from there", () =>
    story(
      ...armed,
      wait(100),
      Story.then(run, new RunWaiting({ at: 100, until: 100 + WAIT_MS })),
      wait(200, ":again"),
      Story.then(run),
      start(50_000),
      Story.then(run, new RunStarted({ t0: 50_000 }), new LoadAllowed({ at: 50_000 })),
      // 100 → 110 000: two minutes, though the load ran for one.
      end(0, "done", 110_000),
      Story.then(run, finished(0, "done", 110_000, 2 * RATE)),
    ),
  )
  it.effect("armed: nobody started it — not_run, only the wait is paid; a lost machine is free", () =>
    story(
      ...armed,
      close("expired", 90),
      Story.rejected(new NotClosable()),
      waiting,
      close("expired", 100 + WAIT_MS),
      Story.then(run, closed("failed", "armed_expired", 100 + WAIT_MS, 2 * RATE, 20 - 2 * RATE)),
    ),
  )
  it.effect("armed: a stop pays the wait, a machine lost in it pays nothing", () =>
    Effect.gen(function* () {
      yield* story(
        ...armed,
        waiting,
        stop(300),
        Story.then(run, new StopRequested({ at: 300 })),
        close("stop", 400),
        Story.then(run, closed("stopped", null, 400, 2 * RATE, 20 - 2 * RATE)),
      )
      yield* story(
        ...armed,
        waiting,
        close("barrier", 400, { detail: "lost while waiting: fra" }),
        Story.then(run, closed("failed", "generator_did_not_start: lost while waiting: fra", 400, 0, 20)),
      )
    }),
  )
  it.effect("armed: the reconciliation gives it its wait; a run that does not wait has none", () =>
    story(
      ...armed,
      close("reconcile", 1 + START_GRACE_MS),
      Story.rejected(new NotOverdue()),
      close("reconcile", 1 + START_GRACE_MS + WAIT_MS),
      Story.then(run, closed("failed", "generator_did_not_start", 1 + START_GRACE_MS + WAIT_MS, 0, 20)),
      Story.given(otherRun, launched(1)),
      Story.when(new AwaitStart({ runId: otherRunId, at: 5 }), { commandId: `await:${otherRunId}` }),
      Story.rejected(new NotReady()),
    ),
  )

  it.effect("reconcile: a load never allowed is given up after the start's grace, free", () =>
    story(
      ...paid(1),
      close("reconcile", START_GRACE_MS),
      Story.rejected(new NotOverdue()),
      close("reconcile", 1 + START_GRACE_MS),
      Story.then(run, closed("failed", "generator_did_not_start", 1 + START_GRACE_MS, 0, 10)),
      Story.then(account),
    ),
  )

  it.effect("reconcile: a run with no result after its plan's length and the finish's grace pays its minutes", () => {
    const due = 10 + RUN_MS + FINISH_GRACE_MS
    return story(
      ...running(1),
      close("reconcile", due - 1),
      Story.rejected(new NotOverdue()),
      close("reconcile", due),
      Story.then(run, closed("failed", "no_result", due, 10, 0)),
      Story.then(account),
      Story.replied({ closed: true, charge: 10 }),
    )
  })

  it.effect("reconcile: a stop with no result after its grace is stopped and pays to the close", () =>
    story(
      ...running(1),
      Story.given(run, new StopRequested({ at: T0 + 30_000 })),
      close("reconcile", T0 + 30_000 + STOP_RESULT_MS - 1),
      Story.rejected(new NotOverdue()),
      close("reconcile", T0 + 30_000 + STOP_RESULT_MS),
      Story.then(run, closed("stopped", null, T0 + 30_000 + STOP_RESULT_MS, 2, 8)),
      Story.then(account),
    ),
  )

  it.effect("only the run's account closes it, and a run never launched is not closed", () =>
    story(
      ...running(1),
      close("stop", T0 + 5, { by: AccountId.make("k-2") }),
      Story.rejected(new NotClosable()),
      close("stop", 5, { id: RunId.make("r-9") }),
      Story.rejected(new NotClosable()),
    ),
  )

  it.effect("holds the refund until the machines are gone, then pays it once", () =>
    story(
      ...running(1),
      gone("fly"),
      Story.rejected(new NotClosed()),
      close("stop", T0 + 90_000),
      Story.then(run, closed("stopped", null, T0 + 90_000, 4, 6)),
      Story.then(account),
      Story.replied({ closed: true, charge: 4 }),
      gone("fly"),
      Story.then(run, new MachinesGone({ by: "fly", refund: 6 })),
      Story.then(account, refunded(6)),
      Story.then(budget, returned(6)),
      Story.replied({ refunded: 6 }),
      gone("operator"),
      Story.then(run),
      Story.then(account),
      Story.replied({ refunded: 0 }),
    ),
  )
})

describe("a run's compensation", () => {
  const AT = Date.parse("2026-12-20T00:00:00Z")
  /** A run closed with 6 charged and 4 back. */
  const closedRun = [...running(1), Story.given(run, closed("done", null, T0 + 160_000, 6, 4))] as const

  it.effect("gives back part of the charge, then the rest of it, once a reason, never more than the charge", () =>
    story(
      Story.clock(AT),
      ...closedRun,
      compensate(0, "zero"),
      Story.rejected(new CompensationExceeded({ left: 6 })),
      compensate(4, "a"),
      ...compensated("a", 4, 4),
      Story.replied({ compensated: 4, left: 2 }),
      Story.query(
        LedgerEntry,
        { keyId: accountId, ref: `compensate:${runId}:a` },
        { amount: 4, kind: "compensation", runId, note: null, createdAt: AT },
      ),
      // The same reason again: the first answer, nothing given.
      compensate(4, "a"),
      Story.then(run),
      Story.then(account),
      Story.replied({ compensated: 4, left: 2 }),
      compensate(3, "b"),
      Story.rejected(new CompensationExceeded({ left: 2 })),
      compensate(2, "b"),
      ...compensated("b", 2, 6),
      Story.replied({ compensated: 6, left: 0 }),
      compensate(1, "c"),
      Story.rejected(new CompensationExceeded({ left: 0 })),
    ),
  )

  it.effect("only a closed run of the account is compensated", () =>
    story(
      ...running(1),
      compensate(1, "open"),
      Story.rejected(new NotClosed()),
      Story.given(run, closed("done", null, T0 + 160_000, 6, 4)),
      compensate(1, "other", { by: AccountId.make("k-2") }),
      Story.rejected(new NotClosed()),
    ),
  )

  it.effect("leaves the held refund as it was: the machines gone, it is paid in full, a ledger row of its own", () =>
    story(
      Story.clock(AT),
      ...running(1),
      close("stop", T0 + 90_000),
      Story.then(run, closed("stopped", null, T0 + 90_000, 4, 6)),
      Story.then(account),
      Story.replied({ closed: true, charge: 4 }),
      compensate(4, "a"),
      ...compensated("a", 4, 4),
      Story.replied({ compensated: 4, left: 0 }),
      gone("operator"),
      Story.then(run, new MachinesGone({ by: "operator", refund: 6 })),
      Story.then(account, refunded(6)),
      Story.then(budget, returned(6)),
      Story.replied({ refunded: 6 }),
      Story.query(
        LedgerEntry,
        { keyId: accountId, ref: `refund:${runId}` },
        { amount: 6, kind: "refund", runId, note: null, createdAt: AT },
      ),
      Story.query(
        LedgerEntry,
        { keyId: accountId, ref: `compensate:${runId}:a` },
        { amount: 4, kind: "compensation", runId, note: null, createdAt: AT },
      ),
    ),
  )
})

describe("a run whose launch was claimed apart from its charge", () => {
  it.effect("goes on as any other: its history is read, claimed or stuck before the claim", () =>
    story(
      ...paid(1),
      Story.given(run, new LaunchClaimed({ at: 4 })),
      claim(0),
      Story.then(run, claimed(0, 10, false), new LoadAllowed({ at: 10 })),
      Story.given(otherRun, launched(1)),
      close("reconcile", 1 + START_GRACE_MS, { id: otherRunId }),
      Story.then(otherRun, closed("failed", "generator_did_not_start", 1 + START_GRACE_MS, 0, 10)),
    ),
  )
})

describe("a run launched before the plan's fields", () => {
  const before = new RunLaunched({ accountId, price: 10, parts: 1, at: 1 })

  it.effect("its machines gone, a run closed then gets its refund once", () =>
    story(
      Story.given(account, granted, new CreditsCharged({ runId, price: 10 })),
      Story.given(
        run,
        before,
        new PartClaimed({ part: 0 }),
        new RunStarted({ t0: 50 }),
        closed("done", null, 100, 4, 6),
      ),
      gone("fly"),
      Story.then(run, new MachinesGone({ by: "fly", refund: 6 })),
      Story.then(account, refunded(6)),
      Story.then(budget, returned(6)),
      Story.replied({ refunded: 6 }),
    ),
  )

  it.effect("closed when a close could pay the refund itself: its machines gone again pay nothing", () =>
    story(
      Story.given(account, granted, new CreditsCharged({ runId, price: 10 }), refunded(6)),
      Story.given(
        run,
        before,
        new RunClosed({ outcome: "stopped", error: null, at: 100, charge: 4, owed: 6, machinesGone: true }),
      ),
      gone("fly"),
      Story.then(run),
      Story.then(account),
      Story.replied({ refunded: 0 }),
    ),
  )

  it.effect("still open, it closes paying nothing", () =>
    story(
      Story.given(account, granted, new CreditsCharged({ runId, price: 10 })),
      Story.given(run, before, new PartClaimed({ part: 0 }), new RunStarted({ t0: 50 })),
      close("stop", 400_000),
      Story.then(run, closed("stopped", null, 400_000, 0, 10)),
      Story.then(account),
    ),
  )
})

// What the Runs projection hands the store: the story runs it for real, and the store keeps what it wrote.
describe("the Runs projection", () => {
  const written: Array<RunChange> = []
  const projected = Story.make(CreditsModel, {
    layer: CreditsHandlers.pipe(
      Layer.provide(
        Layer.mergeAll(
          MemoryLedgerStore,
          MemoryInviteDirectoryStore,
          memoryRunStore(written),
          MemoryCustomerStore,
          MemoryScheduleStore,
        ),
      ),
    ),
  })

  it.effect("writes each transition into the run's row and its parts' rows", () =>
    projected(
      Story.given(account, granted),
      Story.when(new LaunchRun({ ...budgeted, accountId, runId, ...planOf(2), at: 1 }), {
        commandId: launchCommandId(runId),
      }),
      Story.then(account, new CreditsCharged({ runId, price: 20 })),
      Story.then(budget, spent(20)),
      Story.then(run, launched(2)),
      claim(0),
      Story.then(run, claimed(0, 10, true)),
      claim(1),
      Story.then(run, claimed(1, 10, true)),
      start(T0),
      Story.then(run, new RunStarted({ t0: T0 }), new LoadAllowed({ at: T0 })),
      end(0, "done", T0 + 60_000),
      Story.then(run, finished(0, "done", T0 + 60_000, 2)),
      stop(T0 + 70_000),
      Story.then(run, new StopRequested({ at: T0 + 70_000 })),
      close("result", T0 + 90_000),
      Story.then(run, closed("stopped", null, T0 + 90_000, 6, 14)),
      Story.then(account),
      gone("fly"),
      Story.then(run, new MachinesGone({ by: "fly", refund: 14 })),
      Story.then(account, refunded(14)),
      Story.then(budget, returned(14)),
      Story.query(RunProjected, { runId }, true),
    ).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          const ofRun = written.filter((change) => change.runId === runId).map(({ runId: _, ...change }) => change)
          expect(ofRun.map((change) => change._tag)).toEqual([
            "Launched",
            "PartClaimed",
            "PartClaimed",
            "Started",
            "LoadAllowed",
            "PartEnded",
            "StopRequested",
            "Closed",
            "MachinesGone",
          ])
          expect(ofRun[1]).toEqual({ _tag: "PartClaimed", part: 0, at: 10, coordinated: true })
          expect(ofRun[4]).toEqual({ _tag: "LoadAllowed", at: T0 })
          expect(ofRun[5]).toEqual({ _tag: "PartEnded", part: 0, outcome: "done", at: T0 + 60_000 })
          expect(ofRun[7]).toEqual({
            _tag: "Closed",
            outcome: "stopped",
            error: null,
            at: T0 + 90_000,
            refunded: 0,
            machinesGone: false,
          })
          expect(ofRun[8]).toMatchObject({ _tag: "MachinesGone", refunded: 14 })
        }),
      ),
    ),
  )

  // An event queued for the projection before a release is decoded after it: one it no longer names would stop its queue.
  it("names every event a run ever wrote, the claim apart from the charge too", () => {
    const consumed = new Set<string>(Runs.definition.on.map((event) => event.tag))
    const written = Run.definition.events.map((event) => event.tag)
    // An abandoned run has no row to write: its request was never charged.
    expect(written.filter((tag) => !consumed.has(tag))).toEqual(["RunAbandoned"])
  })
})
