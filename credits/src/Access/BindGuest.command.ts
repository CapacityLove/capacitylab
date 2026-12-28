import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { AccessKeyRevoked } from "./AccessKey.events.ts"
import { AccessKeyId } from "./AccessKey.id.ts"
import { ClerkUserLinked } from "./ClerkUser.events.ts"
import { By, CustomerBound } from "./Customer.events.ts"
import { ClerkLink, Personal } from "./Personal.ts"
import { UserLinked } from "./UserLinked.rejection.ts"

/** Not a guest's account to bind: closed, revoked, already someone's, or `guest` is not its guest key. */
export class NotBindable extends Domain.Rejection("NotBindable") {}

/** A signed-in person takes the guest account their browser holds: its user, label and email; the guest key goes. */
export class BindGuest extends Domain.Command("BindGuest", {
  input: {
    accountId: AccountId,
    guest: AccessKeyId,
    clerk: ClerkLink,
    label: Personal,
    email: Schema.NullOr(Personal),
    at: Schema.Int,
    by: By,
  },
  events: [CustomerBound, AccessKeyRevoked, ClerkUserLinked],
  rejects: [NotBindable, UserLinked],
}) {}
