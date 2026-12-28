import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import { InviteClaimed } from "./ClaimInvite.command.ts"
import { Invite } from "./Invite.aggregate.ts"
import { InviteKey } from "./Invite.id.ts"
import { type InviteChange, InviteDirectoryStore } from "./InviteDirectoryStore.ts"
import { InviteBound, InviteIssued } from "./IssueInvite.command.ts"
import { InviteRevoked } from "./RevokeInvite.command.ts"
import { termsOf } from "./InviteTerms.ts"

/**
 * Writes the invites into the `invites` table the operator lists.
 * A carried-over invite writes nothing: its row is in D1 already.
 */
export class InviteDirectory extends Domain.Projection("InviteDirectory", {
  from: [Invite],
  key: Invite,
  on: [InviteIssued, InviteBound, InviteClaimed, InviteRevoked],
}) {}

export const InviteDirectoryLive = InviteDirectory.toLayer(
  Effect.gen(function* () {
    const store = yield* InviteDirectoryStore
    return Effect.fn("InviteDirectory")(function* (batch) {
      yield* store.apply(
        batch.map(({ key: ref, event }): InviteChange => {
          // The aggregate's key is the link's key: the projection writes the row of that link.
          const key = InviteKey.make(ref.id)
          switch (event._tag) {
            case "InviteIssued":
              return { _tag: "Issued", key, at: event.at, ...termsOf(event) }
            case "InviteBound":
              return { _tag: "Bound", key, emailKey: event.emailKey }
            case "InviteClaimed":
              return { _tag: "Claimed", key, usedAfter: event.usedAfter }
            case "InviteRevoked":
              return { _tag: "Revoked", key, at: event.at }
          }
        }),
      )
    })
  }),
  { batch: { size: 100, wait: "50 millis" } },
)
