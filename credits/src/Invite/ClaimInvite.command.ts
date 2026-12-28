import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { CreditsGranted } from "../Account/Account.events.ts"
import { Credits } from "../Credits.ts"
import { GrantReasonId } from "../Grant/GrantReason.id.ts"
import { GrantReasonUsed, WrongReason } from "../Grant/GrantReason.events.ts"
import { EmailKey, InviteKey } from "./Invite.id.ts"
import { InviteForAnotherEmail } from "./InviteForAnotherEmail.rejection.ts"
import { InviteUnavailable } from "./InviteUnavailable.rejection.ts"
import { AccountRevoked } from "../Access/AccountRevoked.rejection.ts"
import { TermsRaised } from "../Access/Customer.events.ts"
import { NotCarried } from "../Access/NotCarried.rejection.ts"

/** An account took one use of the invite. */
export class InviteClaimed extends Domain.Event("InviteClaimed", { accountId: AccountId, usedAfter: Schema.Int }) {}

/**
 * A signed-in person's account takes the invite: one use, the invite's credits, once per account. `ref` is
 * `invite:<invite_id>` and `reasonId` is `grantReasonId(accountId, ref)`, given whole for the prover. `at` is the
 * edge's clock. `granted`: the ledger has this invite's credits for the account already (taken before the move to the
 * model, which does not know it): a repeat, which only raises the limits. `emailKey`: the key of the signed-in person's
 * verified email, `null` for a guest or a person without one; an invite bound to an email takes only its key.
 */
export class ClaimInvite extends Domain.Command("ClaimInvite", {
  input: {
    key: InviteKey,
    accountId: AccountId,
    ref: Schema.String,
    reasonId: GrantReasonId,
    at: Schema.Int,
    granted: Schema.Boolean,
    emailKey: Schema.NullOr(EmailKey),
  },
  events: [InviteClaimed, CreditsGranted, GrantReasonUsed, TermsRaised],
  rejects: [InviteUnavailable, InviteForAnotherEmail, WrongReason, NotCarried, AccountRevoked],
  /** `applied: false`: this account took the invite before. The limits are the invite's either way, and the account's are raised to them. */
  reply: {
    applied: Schema.Boolean,
    balance: Credits,
    maxRps: Schema.Int,
    maxDurationS: Schema.Int,
    maxConcurrentRuns: Schema.Int,
  },
}) {}
