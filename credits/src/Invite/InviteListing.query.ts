import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { InviteKey } from "./Invite.id.ts"
import { InviteDirectory } from "./InviteDirectory.projection.ts"
import { InviteDirectoryStore } from "./InviteDirectoryStore.ts"

/** The directory row of a link as of `atLeast`: the edge and the model's tests read the projection by it. */
export class InviteListing extends Domain.Query("InviteListing", {
  input: { key: InviteKey },
  success: Schema.NullOr(Schema.Struct({ used: Schema.Int, revoked: Schema.Boolean, emailBound: Schema.Boolean })),
  waitsFor: [InviteDirectory],
}) {}

export const InviteListingLive = InviteListing.toLayer(
  Effect.gen(function* () {
    const store = yield* InviteDirectoryStore
    return Effect.fn("InviteListing")(function* ({ key }) {
      const row = yield* store.find(key)
      if (row === null) return null
      return { used: row.used, revoked: row.revokedAt !== null, emailBound: row.emailKey !== null }
    })
  }),
)
