import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccessTerms } from "./AccessTerms.ts"
import { CustomerFields, CustomerState } from "./CustomerState.ts"
import { NewKey } from "./NewKey.ts"
import { ClerkLink, Personal } from "./Personal.ts"

/** Who sent a command: `operator`, `cabinet`, `invite`, `cli-login`, or the access key (`ak_…`) that called. */
export const By = Schema.String

/**
 * The account opened: its terms, hosts, label, email, Clerk user, and its main key (and a guest's). The keys come with
 * the account so its projection writes the account's row before its keys' rows, whichever stream it hears first.
 */
export class CustomerOpened extends Domain.Event("CustomerOpened", {
  ...CustomerFields,
  mainKey: NewKey,
  guestKey: Schema.NullOr(NewKey),
  by: By,
}) {}

/** A guest's account became a signed-in person's: their user, label and email; the guest's key is revoked. */
export class CustomerBound extends Domain.Event("CustomerBound", {
  clerk: ClerkLink,
  label: Personal,
  email: Schema.NullOr(Personal),
  heldAfter: Schema.Int,
  at: Schema.Int,
  by: By,
}) {}

/** The account's held keys, counted again: a key issued, revoked, lapsed or extended. */
export class KeysCounted extends Domain.Event("KeysCounted", { heldAfter: Schema.Int }) {}

/** The main key's secret changed: its new hint masks the account's old pages. */
export class MainHintSet extends Domain.Event("MainHintSet", { hint: Schema.NullOr(Schema.String) }) {}

/** The operator restored the main key: live again, with a new secret. */
export class MainRestored extends Domain.Event("MainRestored", {
  hint: Schema.NullOr(Schema.String),
  heldAfter: Schema.Int,
}) {}

export class TermsSet extends Domain.Event("TermsSet", { terms: AccessTerms, at: Schema.Int, by: By }) {}

/** An invite raised the account's limits to its own. */
export class TermsRaised extends Domain.Event("TermsRaised", {
  maxRps: Schema.Int,
  maxDurationS: Schema.Int,
  maxConcurrentRuns: Schema.Int,
}) {}

export class HostsSet extends Domain.Event("HostsSet", { hosts: Schema.String, at: Schema.Int, by: By }) {}

/** The operator linked the account to another Clerk user, or to none. */
export class ClerkRelinked extends Domain.Event("ClerkRelinked", {
  clerk: Schema.NullOr(ClerkLink),
  at: Schema.Int,
  by: By,
}) {}

export class CustomerRevoked extends Domain.Event("CustomerRevoked", { at: Schema.Int, by: By }) {}

/** Its person deleted the account: revoked for good, without email, user or hint; its keys with it. */
export class CustomerClosed extends Domain.Event("CustomerClosed", { at: Schema.Int, by: By }) {}

/** An account D1 held before the move to the model, as its row was. Its row is in D1 already. */
export class CustomerCarriedOver extends Domain.Event("CustomerCarriedOver", {
  ...CustomerFields,
  revokedAt: Schema.NullOr(Schema.Int),
}) {}

/** The operator's repair: the account's state as the model holds it, for the projection to write again. */
export class CustomerRestated extends Domain.Event("CustomerRestated", {
  state: CustomerState,
  at: Schema.Int,
  by: By,
}) {}
