import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { By } from "../Access/Customer.events.ts"
import { Credits } from "../Credits.ts"

/**
 * What a key may spend and load; `null` is the account's own limit. `run`, `day` and `month` are credits of one run, of
 * a UTC day and of a UTC month. The model holds the spending; `maxRps` and `hosts` (the canonical JSON of the list) are
 * the edge's rules before a launch: here they are only kept for the row.
 */
export const BudgetLimits = {
  run: Schema.NullOr(Credits),
  day: Schema.NullOr(Credits),
  month: Schema.NullOr(Credits),
  maxRps: Schema.NullOr(Schema.Int),
  hosts: Schema.NullOr(Schema.String),
}

/** A person set the key's limits, or lifted them. What the key has spent stays counted. */
export class BudgetSet extends Domain.Event("BudgetSet", {
  accountId: AccountId,
  ...BudgetLimits,
  at: Schema.Int,
  by: By,
}) {}

/** A run took `amount` of the key's day and month: a launch holds the whole price. */
export class BudgetSpent extends Domain.Event("BudgetSpent", {
  accountId: AccountId,
  runId: Schema.String,
  amount: Credits,
  day: Schema.Int,
  month: Schema.Int,
}) {}

/** What the run did not use came back, to the day and the month it was taken from. */
export class BudgetReturned extends Domain.Event("BudgetReturned", {
  accountId: AccountId,
  runId: Schema.String,
  amount: Credits,
  day: Schema.Int,
  month: Schema.Int,
}) {}
