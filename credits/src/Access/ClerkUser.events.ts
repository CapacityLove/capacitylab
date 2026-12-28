import * as Domain from "@alchemy.run/domain"
import { AccountId } from "../Account/Account.id.ts"

export class ClerkUserLinked extends Domain.Event("ClerkUserLinked", { accountId: AccountId }) {}

export class ClerkUserUnlinked extends Domain.Event("ClerkUserUnlinked", {}) {}

/** A link D1 held before the move to the model. */
export class ClerkUserCarriedOver extends Domain.Event("ClerkUserCarriedOver", { accountId: AccountId }) {}
