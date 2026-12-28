import * as Schema from "effect/Schema"

/** `<key_id>/<ref>`: one reason for credits on one account, `UNIQUE (key_id, ref)` in the ledger. */
export const GrantReasonId = Schema.String.pipe(Schema.brand("GrantReasonId"))
export type GrantReasonId = typeof GrantReasonId.Type

export const grantReasonId = (accountId: string, ref: string): GrantReasonId =>
  GrantReasonId.make(`${accountId}/${ref}`)
