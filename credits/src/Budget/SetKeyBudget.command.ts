import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { AccessKeyId } from "../Access/AccessKey.id.ts"
import { By } from "../Access/Customer.events.ts"
import { BudgetLimits, BudgetSet } from "./KeyBudget.events.ts"

/** A credit limit is under 1. */
export class BadBudget extends Domain.Rejection("BadBudget") {}

/** Set the limits of a key: before the key is issued, or later by a person. Whether the account may is the edge's to check. */
export class SetKeyBudget extends Domain.Command("SetKeyBudget", {
  input: { accountId: AccountId, keyId: AccessKeyId, ...BudgetLimits, at: Schema.Int, by: By },
  events: [BudgetSet],
  rejects: [BadBudget],
}) {}
