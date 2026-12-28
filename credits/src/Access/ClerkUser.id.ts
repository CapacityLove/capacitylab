import * as Schema from "effect/Schema"

/**
 * A Clerk user, as the model keys it: the SHA-256 of the `user_…` id. A stream's id cannot be sealed, and the hash says
 * nothing once the account that held the id is shredded.
 */
export const ClerkUserKey = Schema.String.pipe(Schema.brand("ClerkUserKey"))
export type ClerkUserKey = typeof ClerkUserKey.Type
