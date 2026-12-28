import * as Schema from "effect/Schema"
import { AccessKeyId } from "./AccessKey.id.ts"
import { AccessTerms } from "./AccessTerms.ts"
import { ClerkLink, Personal } from "./Personal.ts"

/**
 * What the model holds of an account as the holder of access: everything the `keys` row shows but the edge's own
 * columns. `hosts` is the canonical JSON of the list (sorted, no repeats): the model has no rule over its items, and a
 * list in a state is hard on the prover. `held` counts the account's keys in `Live`; `main` is its main key and
 * `mainHint` that key's hint, the mask of `keys.key_hint`.
 */
export const CustomerFields = {
  terms: AccessTerms,
  hosts: Schema.String,
  label: Personal,
  email: Schema.NullOr(Personal),
  clerk: Schema.NullOr(ClerkLink),
  held: Schema.Int,
  main: AccessKeyId,
  mainHint: Schema.NullOr(Schema.String),
  createdAt: Schema.Int,
}

export const OpenCustomer = Schema.TaggedStruct("Open", CustomerFields)
export type OpenCustomer = typeof OpenCustomer.Type

/** Revoked by the operator, or `closed`: its person deleted it, and its email, user and hint are gone. */
export const RevokedCustomer = Schema.TaggedStruct("Revoked", {
  ...CustomerFields,
  at: Schema.Int,
  closed: Schema.Boolean,
})
export type RevokedCustomer = typeof RevokedCustomer.Type

export const CustomerState = Schema.Union([Schema.TaggedStruct("None", {}), OpenCustomer, RevokedCustomer])
export type CustomerState = typeof CustomerState.Type

type Fields = Schema.Struct.Type<typeof CustomerFields>

/** The account's fields out of an event or a state, without its tag or anything else. Field by field, for the prover. */
export const customerFieldsOf = (from: Fields): Fields => ({
  terms: from.terms,
  hosts: from.hosts,
  label: from.label,
  email: from.email,
  clerk: from.clerk,
  held: from.held,
  main: from.main,
  mainHint: from.mainHint,
  createdAt: from.createdAt,
})
