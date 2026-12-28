import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { ClerkUserUnlinked } from "./ClerkUser.events.ts"
import { ClerkUserKey } from "./ClerkUser.id.ts"
import { By, CustomerClosed } from "./Customer.events.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { StaleLink } from "./StaleLink.rejection.ts"

/** Its person deletes the account; `clerk` is the user it is linked to now. A closed account records nothing again. */
export class CloseAccount extends Domain.Command("CloseAccount", {
  input: { accountId: AccountId, clerk: Schema.NullOr(ClerkUserKey), at: Schema.Int, by: By },
  events: [CustomerClosed, ClerkUserUnlinked],
  rejects: [NotCarried, StaleLink],
}) {}
