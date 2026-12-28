import * as Schema from "effect/Schema"

/** SHA-256 of the invite link's token: the link finds its invite, and the token itself is stored nowhere. */
export const InviteKey = Schema.String.pipe(Schema.brand("InviteKey"))
export type InviteKey = typeof InviteKey.Type

/** An invite (`invites.id` in D1, `inv_…`): the operator names it, the ledger's reason carries it. */
export const InviteId = Schema.String.pipe(Schema.brand("InviteId"))
export type InviteId = typeof InviteId.Type

/** The reason an invite's credits are granted for on an account: `invite:<invite_id>`, as the ledger has it. */
export const inviteRef = (inviteId: InviteId) => `invite:${inviteId}`

/**
 * The email an invite is for, as the model keys it: the SHA-256 of the address, trimmed and lower-cased. The invite's
 * stream keeps no address; the edge hashes the verified email of the signed-in person the same way.
 */
export const EmailKey = Schema.String.pipe(Schema.brand("EmailKey"))
export type EmailKey = typeof EmailKey.Type
