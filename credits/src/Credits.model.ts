import * as Domain from "@alchemy.run/domain"
import * as Layer from "effect/Layer"
import { AccessKey } from "./Access/AccessKey.aggregate.ts"
import { AccountCheck, AccountCheckLive, KeyCheck, KeyCheckLive } from "./Access/AccessCheck.query.ts"
import { AccountClosing } from "./Access/AccountClosing.decision.ts"
import { ClerkUser } from "./Access/ClerkUser.aggregate.ts"
import { Customer } from "./Access/Customer.aggregate.ts"
import { CustomerProjected, CustomerProjectedLive } from "./Access/CustomerProjected.query.ts"
import { Customers, CustomersLive } from "./Access/Customers.projection.ts"
import { Extending } from "./Access/Extending.decision.ts"
import { Forgetting, ForgettingLive } from "./Access/Forgetting.policy.ts"
import { GuestBinding } from "./Access/GuestBinding.decision.ts"
import { Issuing } from "./Access/Issuing.decision.ts"
import { Lapsing } from "./Access/Lapsing.decision.ts"
import { Opening } from "./Access/Opening.decision.ts"
import { Relinking } from "./Access/Relinking.decision.ts"
import { Restoring } from "./Access/Restoring.decision.ts"
import { Revoking } from "./Access/Revoking.decision.ts"
import { Rotating } from "./Access/Rotating.decision.ts"
import { Account } from "./Account/Account.aggregate.ts"
import { AccountBalance, AccountBalanceLive } from "./Account/AccountBalance.query.ts"
import { KeyBudget } from "./Budget/KeyBudget.aggregate.ts"
import { KeyLimits, KeyLimitsLive } from "./Budget/KeyLimits.projection.ts"
import { KeyLimitsProjected, KeyLimitsProjectedLive } from "./Budget/KeyLimitsProjected.query.ts"
import { GrantReason } from "./Grant/GrantReason.aggregate.ts"
import { Granting } from "./Grant/Granting.decision.ts"
import { Returning } from "./Grant/Returning.decision.ts"
import { Ledger, LedgerLive } from "./Ledger/Ledger.projection.ts"
import { LedgerEntry, LedgerEntryLive } from "./Ledger/LedgerEntry.query.ts"
import { Claiming } from "./Invite/Claiming.decision.ts"
import { Invite } from "./Invite/Invite.aggregate.ts"
import { InviteCard, InviteCardLive } from "./Invite/InviteCard.query.ts"
import { InviteDirectory, InviteDirectoryLive } from "./Invite/InviteDirectory.projection.ts"
import { InviteListing, InviteListingLive } from "./Invite/InviteListing.query.ts"
import { Closing } from "./Run/Closing.decision.ts"
import { Compensating } from "./Run/Compensating.decision.ts"
import { Launching } from "./Run/Launching.decision.ts"
import { Releasing } from "./Run/Releasing.decision.ts"
import { Run } from "./Run/Run.aggregate.ts"
import { RunProjected, RunProjectedLive } from "./Run/RunProjected.query.ts"
import { RunState, RunStateLive } from "./Run/RunState.query.ts"
import { Runs, RunsLive } from "./Run/Runs.projection.ts"
import { PlanningStep } from "./Schedule/PlanningStep.decision.ts"
import { Schedule } from "./Schedule/Schedule.aggregate.ts"
import { ScheduleProjected, ScheduleProjectedLive } from "./Schedule/ScheduleProjected.query.ts"
import { Schedules, SchedulesLive } from "./Schedule/Schedules.projection.ts"

/**
 * Customer credits: grants, run charges and refunds, with the ledger as their projection; the invite links that
 * grant them, with the `invites` table as theirs; the run: its launch, its parts' claims and ends, start, stop,
 * close and refund; access: accounts, their keys and Clerk users, with `keys` and `access_keys` as their projection;
 * and schedules: runs that start later and the programs they open, with `scheduled_runs` as theirs.
 */
export class CreditsModel extends Domain.Model("Credits", {
  aggregates: [Account, GrantReason, Invite, Run, Customer, AccessKey, ClerkUser, Schedule, KeyBudget],
  // Granting first: listed after a decision whose file reaches the same modules, the prover misses it (Alchemy bug).
  decisions: [
    Granting,
    Returning,
    Claiming,
    Launching,
    Closing,
    Releasing,
    Compensating,
    Opening,
    GuestBinding,
    Issuing,
    Lapsing,
    Rotating,
    Revoking,
    Extending,
    Restoring,
    Relinking,
    AccountClosing,
    PlanningStep,
  ],
  projections: [Ledger, InviteDirectory, Runs, Customers, Schedules, KeyLimits],
  policies: [Forgetting],
  queries: [
    LedgerEntry,
    AccountBalance,
    InviteCard,
    InviteListing,
    RunProjected,
    RunState,
    CustomerProjected,
    AccountCheck,
    KeyCheck,
    ScheduleProjected,
    KeyLimitsProjected,
  ],
}) {}

/**
 * The projection, policy and query implementations; they need a LedgerStore, an InviteDirectoryStore, a RunStore, a
 * CustomerStore, a ScheduleStore and a Vault.
 */
export const CreditsHandlers = Layer.mergeAll(
  LedgerLive,
  LedgerEntryLive,
  AccountBalanceLive,
  InviteDirectoryLive,
  InviteCardLive,
  InviteListingLive,
  RunsLive,
  RunProjectedLive,
  RunStateLive,
  CustomersLive,
  CustomerProjectedLive,
  AccountCheckLive,
  KeyCheckLive,
  ForgettingLive,
  SchedulesLive,
  ScheduleProjectedLive,
  KeyLimitsLive,
  KeyLimitsProjectedLive,
)
