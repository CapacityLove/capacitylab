import * as Schema from "effect/Schema"

/** The customer's account: `keys.id` in D1. */
export const AccountId = Schema.String.pipe(Schema.brand("AccountId"))
export type AccountId = typeof AccountId.Type
