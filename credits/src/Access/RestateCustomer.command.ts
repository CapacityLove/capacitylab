import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { By, CustomerRestated } from "./Customer.events.ts"
import { NotCarried } from "./NotCarried.rejection.ts"

/** The operator's repair of an account's row: the projection writes it again from the model. */
export class RestateCustomer extends Domain.Command("RestateCustomer", {
  input: { accountId: AccountId, at: Schema.Int, by: By },
  events: [CustomerRestated],
  rejects: [NotCarried],
}) {}
