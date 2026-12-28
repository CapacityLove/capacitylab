import * as Domain from "@alchemy.run/domain"
import { MAX_PARTS } from "../../../shared/run-limits.ts"
import { Account } from "../Account/Account.aggregate.ts"
import { CreditsCharged } from "../Account/Account.events.ts"
import { KeyBudget } from "../Budget/KeyBudget.aggregate.ts"
import { BudgetSpent } from "../Budget/KeyBudget.events.ts"
import {
  BadPlan,
  InsufficientCredits,
  KeyPeriodBudget,
  KeyRunBudget,
  LaunchAbandoned,
  LaunchRun,
} from "./LaunchRun.command.ts"
import { Run } from "./Run.aggregate.ts"
import { RunLaunched } from "./Run.events.ts"
import { START_GRACE_MS } from "./RunTimes.ts"

/**
 * Take the run's price from the account and from its key's day and month, and create the run, all or none; its caller creates the machines. Every request has a run id of
 * its own, so no other caller launches it. A run that exists records nothing again.
 */
export class Launching extends Domain.Decision(LaunchRun, {
  reads: { account: Account, run: Run, budget: KeyBudget },
  keyOf: (command) => ({ account: command.accountId, run: command.runId, budget: command.budgetId }),
  decide: ({ account, run, budget }, command) => {
    if (run.state._tag === "Abandoned") return new LaunchAbandoned()
    if (run.state._tag !== "None") return []
    if (
      command.price <= 0 ||
      command.minutes < 1 ||
      command.price !== command.minutes * command.rate ||
      command.parts < 1 ||
      command.parts > MAX_PARTS ||
      command.rate < command.parts ||
      command.runMs < 1 ||
      command.claimUntil > command.at + START_GRACE_MS
    )
      return new BadPlan()
    const { run: runLimit, day: dayLimit, month: monthLimit } = budget.state
    const daySpent = command.day > budget.state.dayOf ? 0 : budget.state.daySpent
    const monthSpent = command.month > budget.state.monthOf ? 0 : budget.state.monthSpent
    if (runLimit !== null && command.price > runLimit)
      return new KeyRunBudget({ price: command.price, limit: runLimit })
    if (dayLimit !== null && daySpent + command.price > dayLimit)
      return new KeyPeriodBudget({ period: "day", price: command.price, limit: dayLimit, spent: daySpent })
    if (monthLimit !== null && monthSpent + command.price > monthLimit)
      return new KeyPeriodBudget({ period: "month", price: command.price, limit: monthLimit, spent: monthSpent })
    if (account.state.balance < command.price)
      return new InsufficientCredits({ price: command.price, balance: account.state.balance })
    return [
      account.record(new CreditsCharged({ runId: command.runId, price: command.price })),
      budget.record(
        new BudgetSpent({
          accountId: command.accountId,
          runId: command.runId,
          amount: command.price,
          day: command.day,
          month: command.month,
        }),
      ),
      run.record(
        new RunLaunched({
          accountId: command.accountId,
          price: command.price,
          parts: command.parts,
          at: command.at,
          minutes: command.minutes,
          rate: command.rate,
          coordinated: command.coordinated,
          claimUntil: command.claimUntil,
          runMs: command.runMs,
          ...(command.waitMs === undefined ? {} : { waitMs: command.waitMs }),
        }),
      ),
    ]
  },
  transitions: {
    // A run is launched once: an existing run takes no second charge.
    LaunchedOnce: ({ before, events }) => before.run._tag === "None" || events.length === 0,
    // No launch takes a key over its day or month.
    WithinBudget: ({ after, events }) =>
      events.length === 0 ||
      ((after.budget.day === null || after.budget.daySpent <= after.budget.day) &&
        (after.budget.month === null || after.budget.monthSpent <= after.budget.month)),
  },
  reply: ({ account }, events) => ({ launched: events.length > 0, balance: account.balance }),
}) {}
