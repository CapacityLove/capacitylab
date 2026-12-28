import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { Credits } from "../Credits.ts"

export const GrantKind = Schema.Literals(["grant", "compensation"])

/** Credits the operator, an invite or a key issue added. */
export class CreditsGranted extends Domain.Event("CreditsGranted", {
  ref: Schema.String,
  amount: Credits,
  kind: GrantKind,
  note: Schema.NullOr(Schema.String),
}) {}

/** A run's price was taken before its machines started. */
export class CreditsCharged extends Domain.Event("CreditsCharged", { runId: Schema.String, price: Credits }) {}

/** What a closed run did not use came back. */
export class CreditsRefunded extends Domain.Event("CreditsRefunded", { runId: Schema.String, amount: Credits }) {}

/**
 * Money for a purchase came back, and its unspent credits left. `ref` is the purchase's reason, `total` the credits the
 * refunds cover so far, `amount` what this one took.
 */
export class CreditsReturned extends Domain.Event("CreditsReturned", {
  ref: Schema.String,
  total: Credits,
  amount: Credits,
}) {}

/** The balance was brought to the ledger's at the move to the model. The ledger already has its rows. */
export class BalanceCarriedOver extends Domain.Event("BalanceCarriedOver", { ref: Schema.String, delta: Schema.Int }) {}

/** Part of what a closed run charged came back by the operator's reason `ref`. */
export class CreditsCompensated extends Domain.Event("CreditsCompensated", {
  runId: Schema.String,
  ref: Schema.String,
  amount: Credits,
}) {}
