import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { NotPositive } from "../NotPositive.rejection.ts"
import { InviteClaimed } from "./ClaimInvite.command.ts"
import { EmailKey, InviteKey } from "./Invite.id.ts"
import { InviteCarriedOver } from "./InviteCarriedOver.event.ts"
import { InviteBound, InviteExists, InviteIssued, IssueInvite } from "./IssueInvite.command.ts"
import { InviteTerms, termsOf } from "./InviteTerms.ts"
import { InviteUnavailable } from "./InviteUnavailable.rejection.ts"
import { InviteRevoked, RevokeInvite } from "./RevokeInvite.command.ts"

export const OpenInvite = Schema.TaggedStruct("Open", {
  ...InviteTerms.fields,
  used: Schema.Int,
  revoked: Schema.Boolean,
  /**
   * The email the invite is for (its key), `null` for anyone with the link; missing — `null`, as in an invite stored
   * before #256. A stored state is decoded before every command: a new required key here would lock the old invites.
   */
  emailKey: Schema.optionalKey(Schema.NullOr(EmailKey)),
})
export type OpenInvite = typeof OpenInvite.Type

export const InviteState = Schema.Union([Schema.TaggedStruct("Unissued", {}), OpenInvite])
export type InviteState = typeof InviteState.Type

/** The invite, if its link still gives credits at `at`: issued, not revoked, not used up, not expired. */
export const usableAt = (invite: InviteState, at: number): OpenInvite | InviteUnavailable => {
  if (invite._tag !== "Open" || invite.revoked || invite.used >= invite.maxUses) return new InviteUnavailable()
  if (invite.expiresAt !== null && invite.expiresAt <= at) return new InviteUnavailable()
  return invite
}

/**
 * One invite link: its terms, how many accounts took it, whether it is revoked and whose email it is for.
 * A claim comes through the `Claiming` decision, which also grants the credits on the account.
 */
export class Invite extends Domain.Aggregate("Invite", {
  id: InviteKey,
  state: InviteState,
  initial: { _tag: "Unissued" },
  commands: [IssueInvite, RevokeInvite],
  events: [InviteClaimed, InviteCarriedOver],
  keyOf: (command) => command.key,
  decide: {
    IssueInvite: (invite, command) => {
      if (invite._tag === "Open") return new InviteExists()
      if (command.maxUses <= 0) return new NotPositive({ amount: command.maxUses })
      if (command.credits < 0) return new NotPositive({ amount: command.credits })
      const issued = new InviteIssued({ ...termsOf(command), at: command.at })
      return command.emailKey === null ? [issued] : [issued, new InviteBound({ emailKey: command.emailKey })]
    },
    RevokeInvite: (invite, command) => {
      if (invite._tag !== "Open") return new InviteUnavailable()
      if (invite.revoked) return []
      return [new InviteRevoked({ at: command.at })]
    },
  },
  evolve: {
    InviteIssued: (_, event) => ({ ...termsOf(event), _tag: "Open" as const, used: 0, revoked: false, emailKey: null }),
    InviteCarriedOver: (_, event) => ({
      ...termsOf(event),
      _tag: "Open" as const,
      used: event.used,
      revoked: event.revoked,
      emailKey: null,
    }),
    InviteBound: (invite, event) => (invite._tag === "Open" ? { ...invite, emailKey: event.emailKey } : invite),
    InviteRevoked: (invite) => (invite._tag === "Open" ? { ...invite, revoked: true } : invite),
    InviteClaimed: (invite, event) => (invite._tag === "Open" ? { ...invite, used: event.usedAfter } : invite),
  },
  invariants: {
    UsedWithinMax: (invite) => invite._tag !== "Open" || (invite.used >= 0 && invite.used <= invite.maxUses),
    // A claim grants the invite's credits: never a negative amount.
    CreditsNotNegative: (invite) => invite._tag !== "Open" || invite.credits >= 0,
  },
}) {}
