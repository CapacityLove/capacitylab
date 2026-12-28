import * as Domain from "@alchemy.run/domain"
import { Account } from "../Account/Account.aggregate.ts"
import { CreditsCompensated } from "../Account/Account.events.ts"
import { CompensateRun, CompensationExceeded } from "./CompensateRun.command.ts"
import { NotClosed } from "./ConfirmMachinesGone.command.ts"
import { Run } from "./Run.aggregate.ts"
import { RunCompensated } from "./Run.events.ts"

/** The operator gives back part of a closed run's charge to its account: all of it together, at most the charge. */
export class Compensating extends Domain.Decision(CompensateRun, {
  reads: { run: Run, account: Account },
  keyOf: (command) => ({ run: command.runId, account: command.accountId }),
  decide: ({ run, account }, command) => {
    const state = run.state
    if (state._tag !== "Closed" || state.accountId !== command.accountId) return new NotClosed()
    const left = state.charge - (state.compensated ?? 0)
    if (command.amount < 1 || command.amount > left) return new CompensationExceeded({ left })
    const total = state.charge - left + command.amount
    return [
      run.record(
        new RunCompensated({ ref: command.ref, amount: command.amount, total, reason: command.reason, by: command.by }),
      ),
      account.record(new CreditsCompensated({ runId: command.runId, ref: command.ref, amount: command.amount })),
    ]
  },
  transitions: {
    // Compensation only adds up, and leaves the refund and the machines as they were.
    CompensationOnlyGrows: ({ before, after }) =>
      before.run._tag !== "Closed" ||
      (after.run._tag === "Closed" &&
        (after.run.compensated ?? 0) >= (before.run.compensated ?? 0) &&
        after.run.owed === before.run.owed &&
        after.run.machinesGone === before.run.machinesGone),
  },
  reply: ({ run }) =>
    run._tag === "Closed"
      ? { compensated: run.compensated ?? 0, left: run.charge - (run.compensated ?? 0) }
      : { compensated: 0, left: 0 },
}) {}
