import * as Domain from "@alchemy.run/domain"
import { Account } from "../Account/Account.aggregate.ts"
import { CreditsReturned } from "../Account/Account.events.ts"
import { GrantReason } from "./GrantReason.aggregate.ts"
import { PurchaseReturned, WrongReason } from "./GrantReason.events.ts"
import { grantReasonId } from "./GrantReason.id.ts"
import { NotGranted, ReturnPurchase } from "./ReturnPurchase.command.ts"

/** Take back what a refund newly covers, but no more than the account has: spent credits are not a debt. */
export class Returning extends Domain.Decision(ReturnPurchase, {
  reads: { account: Account, reason: GrantReason },
  keyOf: (command) => ({ account: command.accountId, reason: command.reasonId }),
  decide: ({ account, reason }, command) => {
    if (command.reasonId !== grantReasonId(command.accountId, command.ref)) return new WrongReason()
    if (reason.state._tag !== "Used") return new NotGranted()
    const covered = command.total - (reason.state.returned ?? 0)
    if (covered <= 0) return []
    const amount = Math.min(covered, account.state.balance)
    const returned = reason.record(new PurchaseReturned({ total: command.total }))
    if (amount <= 0) return [returned]
    return [account.record(new CreditsReturned({ ref: command.ref, total: command.total, amount })), returned]
  },
  transitions: {
    // A return never adds credits, and what the refunds cover only grows.
    ReturnOnlyTakes: ({ before, after }) => after.account.balance <= before.account.balance,
    ReturnedOnlyGrows: ({ before, after }) =>
      before.reason._tag === "Free" ||
      (after.reason._tag === "Used" && (after.reason.returned ?? 0) >= (before.reason.returned ?? 0)),
  },
  reply: ({ account }, events) => ({
    taken: events.reduce((sum, event) => (event._tag === "CreditsReturned" ? sum + event.amount : sum), 0),
    balance: account.balance,
  }),
}) {}
