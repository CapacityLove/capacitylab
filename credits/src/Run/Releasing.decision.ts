import * as Domain from "@alchemy.run/domain"
import { Account } from "../Account/Account.aggregate.ts"
import { CreditsRefunded } from "../Account/Account.events.ts"
import { KeyBudget } from "../Budget/KeyBudget.aggregate.ts"
import { BudgetReturned } from "../Budget/KeyBudget.events.ts"
import { ConfirmMachinesGone, NotClosed } from "./ConfirmMachinesGone.command.ts"
import { Run } from "./Run.aggregate.ts"
import { MachinesGone } from "./Run.events.ts"

/** The one payer of a run's refund: a closed run pays it once its machines are gone, by Fly's answer or the operator's word. */
export class Releasing extends Domain.Decision(ConfirmMachinesGone, {
  reads: { run: Run, account: Account, budget: KeyBudget },
  keyOf: (command) => ({ run: command.runId, account: command.accountId, budget: command.budgetId }),
  decide: ({ run, account, budget }, command) => {
    const state = run.state
    if (state._tag !== "Closed" || state.accountId !== command.accountId) return new NotClosed()
    if (state.machinesGone) return []
    const gone = run.record(new MachinesGone({ by: command.by, refund: state.owed }))
    if (state.owed === 0) return [gone]
    return [
      gone,
      account.record(new CreditsRefunded({ runId: command.runId, amount: state.owed })),
      budget.record(
        new BudgetReturned({
          accountId: command.accountId,
          runId: command.runId,
          amount: state.owed,
          day: command.day,
          month: command.month,
        }),
      ),
    ]
  },
  transitions: {
    // The refund is paid once: a run whose machines are gone records nothing again.
    RefundedOnce: ({ before, events }) =>
      before.run._tag !== "Closed" || !before.run.machinesGone || events.length === 0,
  },
  reply: ({ run }, events) => ({ refunded: events.length > 0 && run._tag === "Closed" ? run.owed : 0 }),
}) {}
