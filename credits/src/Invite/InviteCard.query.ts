import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Invite, OpenInvite } from "./Invite.aggregate.ts"
import { InviteKey } from "./Invite.id.ts"

/** An invite as the model holds it, for its page and its claim; `null` when the link was never issued. */
export class InviteCard extends Domain.Query("InviteCard", {
  input: { key: InviteKey },
  success: Schema.NullOr(OpenInvite),
}) {}

export const InviteCardLive = InviteCard.toLayer(
  Effect.gen(function* () {
    const invites = yield* Invite
    return Effect.fn("InviteCard")(function* ({ key }) {
      const invite = yield* invites.get(Invite.ref(key))
      return invite._tag === "Open" ? invite : null
    })
  }),
)
