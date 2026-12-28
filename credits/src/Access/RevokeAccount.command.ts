import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { By, CustomerRevoked } from "./Customer.events.ts"
import { NotCarried } from "./NotCarried.rejection.ts"

/** The operator revokes the account. Its keys stay as they are: a revoked account's keys are refused. */
export class RevokeAccount extends Domain.Command("RevokeAccount", {
  input: { accountId: AccountId, at: Schema.Int, by: By },
  events: [CustomerRevoked],
  rejects: [NotCarried],
}) {}
