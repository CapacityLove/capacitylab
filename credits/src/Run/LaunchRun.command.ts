import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { CreditsCharged } from "../Account/Account.events.ts"
import { AccessKeyId } from "../Access/AccessKey.id.ts"
import { BudgetSpent } from "../Budget/KeyBudget.events.ts"
import { Credits } from "../Credits.ts"
import { RunLaunched } from "./Run.events.ts"
import { RunId } from "./Run.id.ts"

/** The account holds less than the run's price. */
export class InsufficientCredits extends Domain.Rejection("InsufficientCredits", {
  price: Credits,
  balance: Credits,
}) {}

/** The run costs more than its key may spend on one run. */
export class KeyRunBudget extends Domain.Rejection("KeyRunBudget", { price: Credits, limit: Credits }) {}

/** With this run the key would spend more than its UTC day or month allows. */
export class KeyPeriodBudget extends Domain.Rejection("KeyPeriodBudget", {
  period: Schema.Literals(["day", "month"]),
  price: Credits,
  limit: Credits,
  spent: Credits,
}) {}

/**
 * The plan does not add up: the price is not `minutes × rate` or not positive, it has no machine or more than `MAX_PARTS`,
 * a part would cost less than a credit a minute, or it may claim past the start's grace.
 */
export class BadPlan extends Domain.Rejection("BadPlan") {}

/** The reconciliation gave this request up: it is never launched. */
export class LaunchAbandoned extends Domain.Rejection("LaunchAbandoned") {}

/**
 * Take the run's price and create the run, both or none. Sent with `commandId = run:<run_id>`: a repeat gets the first
 * answer back. A refusal is not kept: a repeat checks the balance again.
 */
export class LaunchRun extends Domain.Command("LaunchRun", {
  input: {
    accountId: AccountId,
    runId: RunId,
    /** The access key that pays, or the account's id for a run without one; the UTC day and month of `at`. */
    budgetId: AccessKeyId,
    day: Schema.Int,
    month: Schema.Int,
    price: Credits,
    parts: Schema.Int,
    minutes: Schema.Int,
    rate: Schema.Int,
    coordinated: Schema.Boolean,
    claimUntil: Schema.Int,
    runMs: Schema.Int,
    waitMs: Schema.optionalKey(Schema.Int),
    at: Schema.Int,
  },
  events: [RunLaunched, CreditsCharged, BudgetSpent],
  rejects: [InsufficientCredits, KeyRunBudget, KeyPeriodBudget, BadPlan, LaunchAbandoned],
  reply: { launched: Schema.Boolean, balance: Credits },
}) {}

/** The receipt key of a run's launch. */
export const launchCommandId = (runId: string) => `run:${runId}`
