import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { MAX_PARTS } from "../../../shared/run-limits.ts"
import { AccountId } from "../Account/Account.id.ts"
import { Credits } from "../Credits.ts"
import { AbandonLaunch, AlreadyLaunched } from "./AbandonLaunch.command.ts"
import { AwaitStart } from "./AwaitStart.command.ts"
import { ClaimPart, JobUnavailable } from "./ClaimPart.command.ts"
import { EndPart, ResultNotExpected } from "./EndPart.command.ts"
import { RequestStop } from "./RequestStop.command.ts"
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
} from "./Run.events.ts"
import { RunId } from "./Run.id.ts"
import { START_GRACE_MS, STOP_GRACE_MS } from "./RunTimes.ts"
import { NotReady, StartRun } from "./StartRun.command.ts"

const Open = {
  accountId: AccountId,
  price: Credits,
  /** The plan: its minutes and the parts' credits a minute together, `price = minutes × rate` (0 and 0 before this change). */
  minutes: Schema.Int,
  rate: Schema.Int,
  /** How many machines, whether they start together at the coordinator's barrier. */
  parts: Schema.Int,
  coordinated: Schema.Boolean,
  /** The parts that took their job and their rates together. */
  claimed: Schema.Int,
  claimedRate: Schema.Int,
  /** The parts that ended, how many with a result, what they pay, and the rate of those still going. */
  ended: Schema.Int,
  done: Schema.Int,
  endedCharge: Schema.Int,
  openRate: Schema.Int,
  /** Deadlines: launched at, the last claim, the plan's length, when the load was allowed. */
  launchedAt: Schema.Int,
  claimUntil: Schema.Int,
  runMs: Schema.Int,
  loadAllowedAt: Schema.NullOr(Schema.Int),
  stopRequestedAt: Schema.NullOr(Schema.Int),
  /** How long the started iterations may run after the stop; missing — STOP_GRACE_MS. */
  stopGraceMs: Schema.optionalKey(Schema.Int),
  /** An armed run: how long it may wait for the client's start, and since when it does. */
  waitMs: Schema.optionalKey(Schema.Int),
  waitingSince: Schema.optionalKey(Schema.Int),
}

export const RunState = Schema.Union([
  Schema.TaggedStruct("None", {}),
  Schema.TaggedStruct("Abandoned", {}),
  Schema.TaggedStruct("Starting", Open),
  Schema.TaggedStruct("Running", { ...Open, t0: Schema.Int }),
  Schema.TaggedStruct("Closed", {
    accountId: AccountId,
    price: Credits,
    charge: Credits,
    owed: Credits,
    machinesGone: Schema.Boolean,
    /** What the operator gave back of `charge`; missing — none, as in a run closed before compensations. */
    compensated: Schema.optionalKey(Credits),
  }),
])
export type RunState = typeof RunState.Type

/**
 * The minutes a part pays from the load's start `t0` to its end: rounded up, at most the plan's `minutes`; a part that
 * ended no later than `t0` pays none (its load never ran).
 */
export const minutesOf = (t0: number, end: number, minutes: number): number =>
  end <= t0 ? 0 : Math.min(minutes, Math.ceil((end - t0) / 60_000))

/**
 * A run's money and lifecycle: launched with its price taken, its parts take their jobs and
 * end, the load is allowed and starts at `t0`, the run closes once and pays back what it did not use once its machines
 * are gone. The charge is counted from scalars: every part has the plan's minutes, so a part pays its rate times its
 * minutes, and the parts still going pay `openRate` times the run's minutes. A part claims and ends once by its command
 * id (`claim:<run>:<part>`, `end:<run>:<part>`): the run keeps no list of its parts, only their counts and rates.
 */
export class Run extends Domain.Aggregate("Run", {
  id: RunId,
  state: RunState,
  initial: { _tag: "None" },
  commands: [AbandonLaunch, AwaitStart, ClaimPart, EndPart, StartRun, RequestStop],
  events: [
    RunLaunched,
    RunAbandoned,
    LaunchClaimed,
    PartClaimed,
    PartFinished,
    RunClosed,
    MachinesGone,
    RunCompensated,
  ],
  keyOf: (command) => command.runId,
  decide: {
    AbandonLaunch: (run, command) => {
      if (run._tag === "Abandoned") return []
      if (run._tag !== "None") return new AlreadyLaunched()
      return [new RunAbandoned({ at: command.at })]
    },
    ClaimPart: (run, command) => {
      if (run._tag !== "Starting" || run.stopRequestedAt !== null || command.at > run.claimUntil)
        return new JobUnavailable()
      if (command.part < 0 || command.part >= run.parts || run.claimed >= run.parts) return new JobUnavailable()
      if (command.rate < 1 || run.claimedRate + command.rate > run.rate) return new JobUnavailable()
      const claimed = new PartClaimed({
        part: command.part,
        rate: command.rate,
        at: command.at,
        coordinated: run.coordinated,
        by: command.by,
      })
      // The one machine of a run without a coordinator may start its load as it takes its job.
      if (run.coordinated || run.claimed + 1 !== run.parts) return [claimed]
      return [claimed, new LoadAllowed({ at: command.at })]
    },
    EndPart: (run, command) => {
      if (run._tag !== "Starting" && run._tag !== "Running") return new ResultNotExpected()
      if (command.part < 0 || command.part >= run.parts || run.ended >= run.claimed) return new ResultNotExpected()
      if (command.rate < 1 || command.rate > run.openRate) return new ResultNotExpected()
      // A part pays its rate for its minutes from `t0`, or from the wait before it; nothing without a start.
      const charge =
        run._tag === "Running" ? command.rate * minutesOf(run.waitingSince ?? run.t0, command.at, run.minutes) : 0
      return [
        new PartFinished({ part: command.part, outcome: command.outcome, at: command.at, rate: command.rate, charge }),
      ]
    },
    AwaitStart: (run, command) => {
      if (run._tag !== "Starting" || run.waitMs === undefined || !run.coordinated) return new NotReady()
      if (run.claimed !== run.parts || run.claimedRate !== run.rate || run.stopRequestedAt !== null)
        return new NotReady()
      if (run.waitingSince !== undefined) return []
      return [new RunWaiting({ at: command.at, until: command.at + run.waitMs })]
    },
    StartRun: (run, command) => {
      // The load counts if it began before the stop: the barrier's t0 is ahead of now, one machine's first progress
      // dates its t0 back by the load's elapsed time, not before it took its job.
      if (run._tag !== "Starting" || run.claimed !== run.parts || run.claimedRate !== run.rate) return new NotReady()
      if (run.stopRequestedAt !== null && command.t0 >= run.stopRequestedAt) return new NotReady()
      if (run.coordinated) return [new RunStarted({ t0: command.t0 }), new LoadAllowed({ at: command.t0 })]
      if (run.loadAllowedAt === null || command.t0 < run.loadAllowedAt) return new NotReady()
      return [new RunStarted({ t0: command.t0 })]
    },
    RequestStop: (run, command) => {
      if (run._tag !== "Starting" && run._tag !== "Running") return []
      // Asked again: only a sooner end of the load is recorded.
      if (
        run.stopRequestedAt !== null &&
        command.at + (command.graceMs ?? STOP_GRACE_MS) >= run.stopRequestedAt + (run.stopGraceMs ?? STOP_GRACE_MS)
      )
        return []
      return [
        new StopRequested({ at: command.at, ...(command.graceMs === undefined ? {} : { graceMs: command.graceMs }) }),
      ]
    },
  },
  evolve: {
    RunLaunched: (run, event) =>
      run._tag === "None"
        ? {
            _tag: "Starting" as const,
            accountId: event.accountId,
            price: event.price,
            minutes: event.minutes ?? 0,
            rate: event.rate ?? 0,
            parts: event.parts,
            coordinated: event.coordinated ?? event.parts > 1,
            claimed: 0,
            claimedRate: 0,
            ended: 0,
            done: 0,
            endedCharge: 0,
            openRate: 0,
            launchedAt: event.at,
            claimUntil: event.claimUntil ?? event.at + START_GRACE_MS,
            runMs: event.runMs ?? 0,
            ...(event.waitMs === undefined ? {} : { waitMs: event.waitMs }),
            loadAllowedAt: null,
            stopRequestedAt: null,
          }
        : run,
    RunAbandoned: (run) => (run._tag === "None" ? { _tag: "Abandoned" as const } : run),
    LaunchClaimed: (run) => run,
    PartClaimed: (run, event) =>
      run._tag === "Starting"
        ? {
            ...run,
            claimed: run.claimed + 1,
            claimedRate: run.claimedRate + (event.rate ?? 0),
            openRate: run.openRate + (event.rate ?? 0),
          }
        : run,
    RunWaiting: (run, event) => (run._tag === "Starting" ? { ...run, waitingSince: event.at } : run),
    LoadAllowed: (run, event) =>
      (run._tag === "Starting" || run._tag === "Running") && run.loadAllowedAt === null
        ? { ...run, loadAllowedAt: event.at }
        : run,
    RunStarted: (run, event) => (run._tag === "Starting" ? { ...run, _tag: "Running" as const, t0: event.t0 } : run),
    PartFinished: (run, event) =>
      run._tag === "Starting" || run._tag === "Running"
        ? {
            ...run,
            ended: run.ended + 1,
            done: run.done + (event.outcome === "done" ? 1 : 0),
            endedCharge: run.endedCharge + event.charge,
            openRate: run.openRate - event.rate,
          }
        : run,
    StopRequested: (run, event) =>
      run._tag === "Starting" || run._tag === "Running"
        ? { ...run, stopRequestedAt: event.at, stopGraceMs: event.graceMs ?? STOP_GRACE_MS }
        : run,
    RunClosed: (run, event) =>
      run._tag === "Starting" || run._tag === "Running"
        ? {
            _tag: "Closed" as const,
            accountId: run.accountId,
            price: run.price,
            charge: event.charge,
            owed: event.owed,
            machinesGone: event.machinesGone ?? false,
          }
        : run,
    MachinesGone: (run) => (run._tag === "Closed" ? { ...run, machinesGone: true } : run),
    RunCompensated: (run, event) => (run._tag === "Closed" ? { ...run, compensated: event.total } : run),
  },
  reply: {
    EndPart: (run) =>
      run._tag === "Starting" || run._tag === "Running"
        ? { remaining: run.claimed - run.ended, done: run.done, charge: run.endedCharge }
        : { remaining: 0, done: 0, charge: 0 },
  },
  invariants: {
    PriceIsPositive: (run) => run._tag === "None" || run._tag === "Abandoned" || run.price > 0,
    // The plan adds up: the price is its minutes times the parts' rates (a run launched before this change has none).
    PlanAddsUp: (run) =>
      (run._tag !== "Starting" && run._tag !== "Running") || run.minutes === 0 || run.price === run.minutes * run.rate,
    // One to MAX_PARTS machines (a part per region), and no more of them claimed than there are.
    PartsAddUp: (run) =>
      (run._tag !== "Starting" && run._tag !== "Running") ||
      (run.parts >= 1 && run.parts <= MAX_PARTS && run.claimed >= 0 && run.claimed <= run.parts),
    // The rates of the claimed parts fit the plan, and those still going are among them.
    RatesAddUp: (run) =>
      (run._tag !== "Starting" && run._tag !== "Running") ||
      (run.openRate >= 0 && run.openRate <= run.claimedRate && run.claimedRate <= run.rate),
    // No more parts ended than claimed, no more with a result than ended.
    EndsAddUp: (run) =>
      (run._tag !== "Starting" && run._tag !== "Running") ||
      (run.done >= 0 && run.done <= run.ended && run.ended <= run.claimed),
    // The ended parts paid at most their rates for the plan's minutes.
    EndedChargeBounded: (run) =>
      (run._tag !== "Starting" && run._tag !== "Running") ||
      (run.endedCharge >= 0 && run.endedCharge <= (run.claimedRate - run.openRate) * run.minutes),
    // What a closed run paid and owes back adds up to its price.
    ChargeAddsUp: (run) =>
      run._tag !== "Closed" || (run.charge >= 0 && run.owed >= 0 && run.charge + run.owed === run.price),
    // The operator gives back at most what a closed run charged.
    CompensationBounded: (run) =>
      run._tag !== "Closed" || run.compensated === undefined || (run.compensated >= 0 && run.compensated <= run.charge),
  },
}) {}
