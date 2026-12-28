import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { AccessKeyIssued } from "./AccessKey.events.ts"
import { AccessTerms } from "./AccessTerms.ts"
import { BadTerms } from "./BadTerms.rejection.ts"
import { ClerkUserLinked } from "./ClerkUser.events.ts"
import { By, CustomerOpened } from "./Customer.events.ts"
import { NewKey } from "./NewKey.ts"
import { ClerkLink, Personal } from "./Personal.ts"
import { StaleKeys } from "./StaleKeys.rejection.ts"
import { UserLinked } from "./UserLinked.rejection.ts"

/**
 * Open an account with its main key: the operator's, a first sign-in's (with its Clerk user) or a guest's (with the
 * guest's key besides). The edge makes the account's and the keys' ids at the request, so its id is the command's.
 */
export class OpenAccount extends Domain.Command("OpenAccount", {
  input: {
    accountId: AccountId,
    main: NewKey,
    guest: Schema.NullOr(NewKey),
    terms: AccessTerms,
    hosts: Schema.String,
    label: Personal,
    email: Schema.NullOr(Personal),
    clerk: Schema.NullOr(ClerkLink),
    at: Schema.Int,
    by: By,
  },
  events: [CustomerOpened, AccessKeyIssued, ClerkUserLinked],
  rejects: [UserLinked, StaleKeys, BadTerms],
}) {}
