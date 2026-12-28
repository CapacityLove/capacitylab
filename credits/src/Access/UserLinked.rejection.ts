import * as Domain from "@alchemy.run/domain"
import { AccountId } from "../Account/Account.id.ts"

/** The Clerk user is linked to another account: the one named. */
export class UserLinked extends Domain.Rejection("UserLinked", { accountId: AccountId }) {}
