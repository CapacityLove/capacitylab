import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { CreditsCompensated } from "../Account/Account.events.ts"
import { Credits } from "../Credits.ts"
import { NotClosed } from "./ConfirmMachinesGone.command.ts"
import { RunCompensated } from "./Run.events.ts"
import { RunId } from "./Run.id.ts"

/** The amount is under 1 or over what the run's charge has left: `left` is what may still come back. */
export class CompensationExceeded extends Domain.Rejection("CompensationExceeded", { left: Credits }) {}

/**
 * The operator gives back part of what a closed run charged. `commandId = compensate:<run>:<ref>`: one reason gives
 * back once.
 */
export class CompensateRun extends Domain.Command("CompensateRun", {
  input: {
    accountId: AccountId,
    runId: RunId,
    ref: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
    amount: Credits,
    reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
    by: Schema.Literals(["operator"]),
  },
  events: [RunCompensated, CreditsCompensated],
  rejects: [NotClosed, CompensationExceeded],
  reply: { compensated: Credits, left: Credits },
}) {}
