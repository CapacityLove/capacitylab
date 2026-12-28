import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccessKeyId } from "../Access/AccessKey.id.ts"
import { BudgetLimits, BudgetReturned, BudgetSet, BudgetSpent } from "./KeyBudget.events.ts"
import { BadBudget, SetKeyBudget } from "./SetKeyBudget.command.ts"

/**
 * One access key's limits and what its runs took of the current UTC day and month: charged and not returned. A key
 * without limits is counted too, so a limit set at noon knows the morning. A run without a key (a session, a schedule
 * from before the keys) counts on its account's own id, which never has limits.
 */
export class KeyBudget extends Domain.Aggregate("KeyBudget", {
  id: AccessKeyId,
  state: Schema.Struct({
    ...BudgetLimits,
    dayOf: Schema.Int,
    daySpent: Schema.Int,
    monthOf: Schema.Int,
    monthSpent: Schema.Int,
  }),
  initial: {
    run: null,
    day: null,
    month: null,
    maxRps: null,
    hosts: null,
    dayOf: 0,
    daySpent: 0,
    monthOf: 0,
    monthSpent: 0,
  },
  commands: [SetKeyBudget],
  events: [BudgetSet, BudgetSpent, BudgetReturned],
  keyOf: (command) => command.keyId,
  decide: {
    SetKeyBudget: (_, command) => {
      if (
        (command.run !== null && command.run < 1) ||
        (command.day !== null && command.day < 1) ||
        (command.month !== null && command.month < 1) ||
        (command.maxRps !== null && command.maxRps < 1)
      )
        return new BadBudget()
      return [
        new BudgetSet({
          accountId: command.accountId,
          run: command.run,
          day: command.day,
          month: command.month,
          maxRps: command.maxRps,
          hosts: command.hosts,
          at: command.at,
          by: command.by,
        }),
      ]
    },
  },
  evolve: {
    BudgetSet: (budget, event) => ({
      ...budget,
      run: event.run,
      day: event.day,
      month: event.month,
      maxRps: event.maxRps,
      hosts: event.hosts,
    }),
    // A launch dated a moment before midnight may come after one dated past it: it counts in the later day.
    BudgetSpent: (budget, event) => ({
      ...budget,
      dayOf: event.day > budget.dayOf ? event.day : budget.dayOf,
      daySpent: event.day > budget.dayOf ? event.amount : budget.daySpent + event.amount,
      monthOf: event.month > budget.monthOf ? event.month : budget.monthOf,
      monthSpent: event.month > budget.monthOf ? event.amount : budget.monthSpent + event.amount,
    }),
    // What came back to a day that is over frees nothing today.
    BudgetReturned: (budget, event) => ({
      ...budget,
      daySpent:
        event.day !== budget.dayOf
          ? budget.daySpent
          : event.amount > budget.daySpent
            ? 0
            : budget.daySpent - event.amount,
      monthSpent:
        event.month !== budget.monthOf
          ? budget.monthSpent
          : event.amount > budget.monthSpent
            ? 0
            : budget.monthSpent - event.amount,
    }),
  },
  invariants: {
    SpentNotNegative: (budget) => budget.daySpent >= 0 && budget.monthSpent >= 0,
  },
}) {}
