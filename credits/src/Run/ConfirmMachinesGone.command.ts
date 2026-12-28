import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { CreditsRefunded } from "../Account/Account.events.ts"
import { AccessKeyId } from "../Access/AccessKey.id.ts"
import { BudgetReturned } from "../Budget/KeyBudget.events.ts"
import { Credits } from "../Credits.ts"
import { MachinesGone } from "./Run.events.ts"
import { RunId } from "./Run.id.ts"

/** The run is not closed, or not this account's. */
export class NotClosed extends Domain.Rejection("NotClosed") {}

/** The machines of a closed run are gone, by Fly's answer or the operator's word. `commandId = gone:<run>:<by>`: Fly and the operator each confirm once. */
export class ConfirmMachinesGone extends Domain.Command("ConfirmMachinesGone", {
  input: {
    accountId: AccountId,
    runId: RunId,
    by: Schema.Literals(["fly", "operator"]),
    /** As the launch named them: whose spending the refund frees, and of which day and month. */
    budgetId: AccessKeyId,
    day: Schema.Int,
    month: Schema.Int,
  },
  events: [MachinesGone, CreditsRefunded, BudgetReturned],
  rejects: [NotClosed],
  reply: { refunded: Credits },
}) {}
