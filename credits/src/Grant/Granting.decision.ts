import * as Domain from "@alchemy.run/domain"
import { Account } from "../Account/Account.aggregate.ts"
import { CreditsGranted } from "../Account/Account.events.ts"
import { NotPositive } from "../NotPositive.rejection.ts"
import { GrantCredits } from "./GrantCredits.command.ts"
import { GrantReason } from "./GrantReason.aggregate.ts"
import { GrantReasonUsed, WrongReason } from "./GrantReason.events.ts"
import { grantReasonId } from "./GrantReason.id.ts"

/** Grant credits for a reason not used on this account yet: the credits and the reason, both or neither. */
export class Granting extends Domain.Decision(GrantCredits, {
  reads: { account: Account, reason: GrantReason },
  keyOf: (command) => ({ account: command.accountId, reason: command.reasonId }),
  decide: ({ account, reason }, command) => {
    if (command.reasonId !== grantReasonId(command.accountId, command.ref)) return new WrongReason()
    if (command.amount <= 0) return new NotPositive({ amount: command.amount })
    if (reason.state._tag === "Used") return []
    return [
      account.record(
        new CreditsGranted({ ref: command.ref, amount: command.amount, kind: command.kind, note: command.note }),
      ),
      reason.record(new GrantReasonUsed()),
    ]
  },
  transitions: {
    // A used reason never changes the balance again.
    ReasonUsedOnce: ({ before, events }) => before.reason._tag === "Free" || events.length === 0,
  },
  reply: ({ account }, events) => ({ applied: events.length > 0, balance: account.balance }),
}) {}
