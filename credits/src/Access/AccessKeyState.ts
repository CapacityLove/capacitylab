import { AccountId } from "../Account/Account.id.ts"
import * as Schema from "effect/Schema"

/**
 * One access key as `access_keys` shows it, but `last_used_at`, which the edge writes. `scopes` is the JSON of the
 * list, as the row has it. The secret is never here, only its SHA-256: a hash of 256 random bits signs no one in.
 */
export const AccessKeyFields = {
  accountId: AccountId,
  scopes: Schema.String,
  /** Epoch milliseconds; `null` never expires. */
  expiresAt: Schema.NullOr(Schema.Int),
  main: Schema.Boolean,
  label: Schema.String,
  secretHash: Schema.String,
  hint: Schema.NullOr(Schema.String),
  /** The access key that issued it; `null`: the operator, an invite, the cabinet or a CLI login. */
  createdBy: Schema.NullOr(Schema.String),
  createdAt: Schema.Int,
}

export const LiveKey = Schema.TaggedStruct("Live", AccessKeyFields)
/** Expired, and no longer among the account's held keys: the next issue found it so. Outside it is just expired. */
export const LapsedKey = Schema.TaggedStruct("Lapsed", AccessKeyFields)
export const RevokedKey = Schema.TaggedStruct("Revoked", { ...AccessKeyFields, at: Schema.Int })

export const AccessKeyState = Schema.Union([Schema.TaggedStruct("None", {}), LiveKey, LapsedKey, RevokedKey])
export type AccessKeyState = typeof AccessKeyState.Type

type Fields = Schema.Struct.Type<typeof AccessKeyFields>

/** The key's fields out of an event or a state, without its tag or anything else. Field by field, for the prover. */
export const keyFieldsOf = (from: Fields): Fields => ({
  accountId: from.accountId,
  scopes: from.scopes,
  expiresAt: from.expiresAt,
  main: from.main,
  label: from.label,
  secretHash: from.secretHash,
  hint: from.hint,
  createdBy: from.createdBy,
  createdAt: from.createdAt,
})
