import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { Credits } from "../Credits.ts"

/** How a run ended. */
export const Outcome = Schema.Literals(["done", "stopped", "failed"])

/** How a part ended: its result came, or it was lost. */
export const PartOutcome = Schema.Literals(["done", "lost"])

/**
 * The run was launched: its price taken, `parts` machines planned. The plan's fields came with this change; a run
 * launched before it has none of them and closes paying nothing.
 * - `minutes` — the plan's minutes, `ceil(run_seconds / 60)`; `rate` — the parts' credits a minute together; the
 *   price is `minutes × rate`.
 * - `coordinated` — its parts start together at the coordinator's barrier.
 * - `claimUntil` — the last moment a part may take its job; `runMs` — the plan's length.
 * - `waitMs` — how long its ready machines may wait for the client's start; missing — they do not wait.
 */
export class RunLaunched extends Domain.Event("RunLaunched", {
  accountId: AccountId,
  price: Credits,
  parts: Schema.Int,
  at: Schema.Int,
  minutes: Schema.optionalKey(Schema.Int),
  rate: Schema.optionalKey(Schema.Int),
  coordinated: Schema.optionalKey(Schema.Boolean),
  claimUntil: Schema.optionalKey(Schema.Int),
  runMs: Schema.optionalKey(Schema.Int),
  waitMs: Schema.optionalKey(Schema.Int),
}) {}
/** A request the reconciliation gave up before it was launched: it is never launched. */
export class RunAbandoned extends Domain.Event("RunAbandoned", { at: Schema.Int }) {}
/** Written before the launch itself gave its caller the right to create the run's machines; read, never written again. */
export class LaunchClaimed extends Domain.Event("LaunchClaimed", { at: Schema.Int }) {}
/** One more part took its job, at `rate` credits a minute, for the caller `by` (missing before this change). */
export class PartClaimed extends Domain.Event("PartClaimed", {
  part: Schema.Int,
  rate: Schema.optionalKey(Schema.Int),
  at: Schema.optionalKey(Schema.Int),
  coordinated: Schema.optionalKey(Schema.Boolean),
  by: Schema.optionalKey(Schema.String),
}) {}
/** The load may run: the one machine took its job, or the coordinator opened the barrier. The job is erased. */
export class LoadAllowed extends Domain.Event("LoadAllowed", { at: Schema.Int }) {}
/** The machines are ready and wait for the client's start until `until`: the charge counts from `at`. */
export class RunWaiting extends Domain.Event("RunWaiting", { at: Schema.Int, until: Schema.Int }) {}
/** The load started at `t0`: the charge counts from here, or from the wait before it. */
export class RunStarted extends Domain.Event("RunStarted", { t0: Schema.Int }) {}
/** A part ended at `at` and pays `charge`. */
export class PartFinished extends Domain.Event("PartFinished", {
  part: Schema.Int,
  outcome: PartOutcome,
  at: Schema.Int,
  rate: Schema.Int,
  charge: Credits,
}) {}
/** The client asked to stop; `graceMs` — how long the started iterations may run (missing: STOP_GRACE_MS). Asked again — sooner. */
export class StopRequested extends Domain.Event("StopRequested", {
  at: Schema.Int,
  graceMs: Schema.optionalKey(Schema.Int),
}) {}
/**
 * The run closed: what it paid and what it owes back once its machines are gone. `machinesGone: true` is in events from
 * before `MachinesGone` became the only refund: `owed` went back as the run closed.
 */
export class RunClosed extends Domain.Event("RunClosed", {
  outcome: Outcome,
  error: Schema.NullOr(Schema.String),
  at: Schema.Int,
  charge: Credits,
  owed: Credits,
  machinesGone: Schema.optionalKey(Schema.Boolean),
}) {}
/** The machines of a closed run are known gone: `refund` went back now. */
export class MachinesGone extends Domain.Event("MachinesGone", {
  by: Schema.Literals(["fly", "operator"]),
  refund: Credits,
}) {}
/** The operator gave back `amount` of what the closed run charged, by the reason `ref`: `total` is all it gave back so far. */
export class RunCompensated extends Domain.Event("RunCompensated", {
  ref: Schema.String,
  amount: Credits,
  total: Credits,
  reason: Schema.String,
  by: Schema.Literals(["operator"]),
}) {}
