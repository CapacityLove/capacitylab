import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { CreditsGranted, GrantKind } from "../Account/Account.events.ts"
import { Credits } from "../Credits.ts"
import { NotPositive } from "../NotPositive.rejection.ts"
import { GrantReasonId } from "./GrantReason.id.ts"
import { GrantReasonUsed, WrongReason } from "./GrantReason.events.ts"

/** Add credits for a reason (`ref`): an invite, a top-up, a compensation. A used reason adds nothing. */
export class GrantCredits extends Domain.Command("GrantCredits", {
  input: {
    accountId: AccountId,
    ref: Schema.String,
    /** `grantReasonId(accountId, ref)`, given whole: the prover misreads a key built from a template string. */
    reasonId: GrantReasonId,
    amount: Credits,
    kind: GrantKind,
    note: Schema.NullOr(Schema.String),
  },
  events: [CreditsGranted, GrantReasonUsed],
  rejects: [NotPositive, WrongReason],
  reply: { applied: Schema.Boolean, balance: Credits },
}) {}
