import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { CreditsReturned } from "../Account/Account.events.ts"
import { Credits } from "../Credits.ts"
import { GrantReasonId } from "./GrantReason.id.ts"
import { PurchaseReturned, WrongReason } from "./GrantReason.events.ts"

/** The credits for this reason were never granted, so there is nothing to return. */
export class NotGranted extends Domain.Rejection("NotGranted") {}

/**
 * Money for a purchase came back: take its unspent credits. `total` is what all its refunds so far cover, so a repeat
 * takes nothing.
 */
export class ReturnPurchase extends Domain.Command("ReturnPurchase", {
  input: {
    accountId: AccountId,
    /** The purchase's reason, as it was granted. */
    ref: Schema.String,
    reasonId: GrantReasonId,
    total: Credits,
  },
  events: [CreditsReturned, PurchaseReturned],
  rejects: [NotGranted, WrongReason],
  reply: { taken: Credits, balance: Credits },
}) {}
