import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { NotPositive } from "../NotPositive.rejection.ts"
import { EmailKey, InviteKey } from "./Invite.id.ts"
import { InviteTerms } from "./InviteTerms.ts"

export class InviteExists extends Domain.Rejection("InviteExists") {}

/** The operator issued an invite link. */
export class InviteIssued extends Domain.Event("InviteIssued", { ...InviteTerms.fields, at: Schema.Int }) {}

/** The invite is only for the person with this email: a claim takes it only with the same key. */
export class InviteBound extends Domain.Event("InviteBound", { emailKey: EmailKey }) {}

/**
 * Issue an invite under its link's key, for the person with `emailKey` (`null`: anyone with the link). The key is a fresh token's hash, so a second issue is a mistake. `at`, like
 * every time of an invite, is the edge's clock: the times the operator sees and the expiry are measured by it.
 */
export class IssueInvite extends Domain.Command("IssueInvite", {
  input: { key: InviteKey, ...InviteTerms.fields, emailKey: Schema.NullOr(EmailKey), at: Schema.Int },
  events: [InviteIssued, InviteBound],
  rejects: [NotPositive, InviteExists],
}) {}
