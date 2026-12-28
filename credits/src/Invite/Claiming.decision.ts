import * as Domain from "@alchemy.run/domain"
import { Account } from "../Account/Account.aggregate.ts"
import { CreditsGranted } from "../Account/Account.events.ts"
import { AccountRevoked } from "../Access/AccountRevoked.rejection.ts"
import { Customer } from "../Access/Customer.aggregate.ts"
import { TermsRaised } from "../Access/Customer.events.ts"
import { NotCarried } from "../Access/NotCarried.rejection.ts"
import { GrantReason } from "../Grant/GrantReason.aggregate.ts"
import { GrantReasonUsed, WrongReason } from "../Grant/GrantReason.events.ts"
import { grantReasonId } from "../Grant/GrantReason.id.ts"
import { ClaimInvite, InviteClaimed } from "./ClaimInvite.command.ts"
import { Invite, usableAt } from "./Invite.aggregate.ts"
import { InviteForAnotherEmail } from "./InviteForAnotherEmail.rejection.ts"
import { inviteRef } from "./Invite.id.ts"

/**
 * An account takes an invite: one use, the credits, the account's reason and its limits raised to the invite's, all or
 * none. The same account again (or one whose ledger had the invite's credits before the model) records no use and no
 * credits, even once the invite is used up, but raises the limits still below the invite's; another account needs a
 * use left. An invite bound to an email goes only to a claim with that email's key: nothing else, not even the
 * limits.
 */
export class Claiming extends Domain.Decision(ClaimInvite, {
  reads: { invite: Invite, account: Account, reason: GrantReason, customer: Customer },
  keyOf: (command) => ({
    invite: command.key,
    account: command.accountId,
    reason: command.reasonId,
    customer: command.accountId,
  }),
  decide: ({ invite, account, reason, customer }, command) => {
    if (command.reasonId !== grantReasonId(command.accountId, command.ref)) return new WrongReason()
    if (invite.state._tag === "Open" && command.ref !== inviteRef(invite.state.inviteId)) return new WrongReason()
    if (customer.state._tag === "None") return new NotCarried()
    if (customer.state._tag === "Revoked") return new AccountRevoked()
    if (
      invite.state._tag === "Open" &&
      (invite.state.emailKey ?? null) !== null &&
      command.emailKey !== invite.state.emailKey
    )
      return new InviteForAnotherEmail()
    const terms = customer.state.terms
    // The limits up to the invite's, each kept where the account has more; nothing when none is below.
    const raised = (to: {
      readonly maxRps: number
      readonly maxDurationS: number
      readonly maxConcurrentRuns: number
    }) =>
      terms.maxRps >= to.maxRps &&
      terms.maxDurationS >= to.maxDurationS &&
      terms.maxConcurrentRuns >= to.maxConcurrentRuns
        ? []
        : [
            customer.record(
              new TermsRaised({
                maxRps: Math.max(terms.maxRps, to.maxRps),
                maxDurationS: Math.max(terms.maxDurationS, to.maxDurationS),
                maxConcurrentRuns: Math.max(terms.maxConcurrentRuns, to.maxConcurrentRuns),
              }),
            ),
          ]
    if (invite.state._tag === "Open" && (reason.state._tag === "Used" || command.granted)) return raised(invite.state)
    const open = usableAt(invite.state, command.at)
    if (open._tag !== "Open") return open
    const claimed = [
      invite.record(new InviteClaimed({ accountId: command.accountId, usedAfter: open.used + 1 })),
      reason.record(new GrantReasonUsed()),
      ...raised(open),
    ]
    if (open.credits === 0) return claimed
    return [
      ...claimed,
      account.record(new CreditsGranted({ ref: command.ref, amount: open.credits, kind: "grant", note: null })),
    ]
  },
  transitions: {
    // An account takes an invite once: a used reason spends no use and grants nothing again.
    ClaimedOnce: ({ before, after }) =>
      before.reason._tag === "Free" ||
      (after.account.balance === before.account.balance &&
        (before.invite._tag !== "Open" || after.invite._tag !== "Open" || after.invite.used === before.invite.used)),
    // An invite bound to an email spends a use and grants only on a claim with that email's key.
    OnlyItsEmail: ({ before, after, command }) =>
      before.invite._tag !== "Open" ||
      (before.invite.emailKey ?? null) === null ||
      command.emailKey === before.invite.emailKey ||
      (after.invite._tag === "Open" &&
        after.invite.used === before.invite.used &&
        after.account.balance === before.account.balance),
    // Limits only go up.
    RaisesOnly: ({ before, after }) =>
      before.customer._tag !== "Open" ||
      after.customer._tag !== "Open" ||
      (after.customer.terms.maxRps >= before.customer.terms.maxRps &&
        after.customer.terms.maxDurationS >= before.customer.terms.maxDurationS &&
        after.customer.terms.maxConcurrentRuns >= before.customer.terms.maxConcurrentRuns),
  },
  // `applied`: this claim spent a use and granted; a repeat by the same account is not, whatever limits it raised.
  reply: ({ invite, account }, events) => ({
    applied: events.some((event) => event._tag === "GrantReasonUsed"),
    balance: account.balance,
    maxRps: invite._tag === "Open" ? invite.maxRps : 0,
    maxDurationS: invite._tag === "Open" ? invite.maxDurationS : 0,
    maxConcurrentRuns: invite._tag === "Open" ? invite.maxConcurrentRuns : 0,
  }),
}) {}
