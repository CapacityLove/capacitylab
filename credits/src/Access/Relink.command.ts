import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { AccountRevoked } from "./AccountRevoked.rejection.ts"
import { ClerkUserLinked, ClerkUserUnlinked } from "./ClerkUser.events.ts"
import { ClerkUserKey } from "./ClerkUser.id.ts"
import { By, ClerkRelinked } from "./Customer.events.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { ClerkLink } from "./Personal.ts"
import { StaleLink } from "./StaleLink.rejection.ts"
import { UserLinked } from "./UserLinked.rejection.ts"

/** The operator links the account to user `to` (`null`: to none) in place of `from`, the user the account has now. */
export class Relink extends Domain.Command("Relink", {
  input: {
    accountId: AccountId,
    from: Schema.NullOr(ClerkUserKey),
    to: Schema.NullOr(ClerkLink),
    at: Schema.Int,
    by: By,
  },
  events: [ClerkRelinked, ClerkUserLinked, ClerkUserUnlinked],
  rejects: [NotCarried, AccountRevoked, StaleLink, UserLinked],
}) {}
