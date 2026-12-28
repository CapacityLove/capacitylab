import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { ClerkUserKey } from "./ClerkUser.id.ts"

/**
 * A person's text on an account: its email, its label (the email, for an account opened in the cabinet) and its Clerk
 * `user_…` id. Sealed under the account's id as the subject: closing the account shreds the key, and every copy in the
 * history stops opening.
 */
export const Personal = Domain.Sealed(Schema.String)
export type Personal = typeof Personal.Type

/** The Clerk user an account is linked to: the key decisions compare, and the id itself, sealed. */
export const ClerkLink = Schema.Struct({ key: ClerkUserKey, id: Personal })
export type ClerkLink = typeof ClerkLink.Type
