import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { AccessKeyFields, AccessKeyState } from "./AccessKeyState.ts"
import { By } from "./Customer.events.ts"

export class AccessKeyIssued extends Domain.Event("AccessKeyIssued", { ...AccessKeyFields, by: By }) {}

export class AccessKeyRotated extends Domain.Event("AccessKeyRotated", {
  accountId: AccountId,
  secretHash: Schema.String,
  hint: Schema.NullOr(Schema.String),
  at: Schema.Int,
  by: By,
}) {}

export class AccessKeyRevoked extends Domain.Event("AccessKeyRevoked", {
  accountId: AccountId,
  at: Schema.Int,
  by: By,
}) {}

/** Expired, and no longer held by its account. Nothing changes outside. Every key event names its account: the projection writes a key with its account. */
export class AccessKeyLapsed extends Domain.Event("AccessKeyLapsed", { accountId: AccountId }) {}

export class AccessKeyExtended extends Domain.Event("AccessKeyExtended", {
  accountId: AccountId,
  expiresAt: Schema.NullOr(Schema.Int),
  at: Schema.Int,
  by: By,
}) {}

/** The main key live again without expiry, with a new secret: the operator's restore. */
export class AccessKeyRestored extends Domain.Event("AccessKeyRestored", {
  accountId: AccountId,
  secretHash: Schema.String,
  hint: Schema.NullOr(Schema.String),
  at: Schema.Int,
  by: By,
}) {}

/** A key D1 held before the move to the model, as its row was. Its row is in D1 already. */
export class AccessKeyCarriedOver extends Domain.Event("AccessKeyCarriedOver", {
  ...AccessKeyFields,
  revokedAt: Schema.NullOr(Schema.Int),
  lapsed: Schema.Boolean,
}) {}

/** The operator's repair: the key's state as the model holds it, for the projection to write again. */
export class AccessKeyRestated extends Domain.Event("AccessKeyRestated", {
  accountId: AccountId,
  state: AccessKeyState,
  at: Schema.Int,
  by: By,
}) {}
