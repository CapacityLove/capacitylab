import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { InviteKey } from "./Invite.id.ts"
import { InviteUnavailable } from "./InviteUnavailable.rejection.ts"

/** The operator closed the link. Accounts it already gave keep their credits and limits. */
export class InviteRevoked extends Domain.Event("InviteRevoked", { at: Schema.Int }) {}

/** Close an invite; a closed one stays closed. */
export class RevokeInvite extends Domain.Command("RevokeInvite", {
  input: { key: InviteKey, at: Schema.Int },
  events: [InviteRevoked],
  rejects: [InviteUnavailable],
}) {}
