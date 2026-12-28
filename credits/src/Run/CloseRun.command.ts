import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { Credits } from "../Credits.ts"
import { RunClosed } from "./Run.events.ts"
import { RunId } from "./Run.id.ts"

/**
 * Why the run is closed. The model picks the outcome, the error's code and the charge from it and the run's state:
 * - `result` — a part's summary came; `no_result` — every part ended without one;
 * - `setup` — the leader's setup failed; `stop` — a stop, gentle or immediate;
 * - `launch` — Fly refused a machine; `key_revoked` — the key was revoked while launching;
 * - `barrier` — the coordinator's start did not reach the parts, even if the model gave it:
 *   no load, no pay; `expired` — an armed run waited its whole time for the client's start; `reconcile` — the cron found it past a deadline.
 */
export const ClosePath = Schema.Literals([
  "result",
  "no_result",
  "setup",
  "stop",
  "launch",
  "key_revoked",
  "barrier",
  "expired",
  "reconcile",
])
export type ClosePath = typeof ClosePath.Type

/** The deadline of the reconciliation has not come. */
export class NotOverdue extends Domain.Rejection("NotOverdue") {}

/** The run cannot close this way: not this account's, or the path's condition does not hold. */
export class NotClosable extends Domain.Rejection("NotClosable") {}

/**
 * Close the run once. It pays nothing back: the rest goes back once the machines are gone (`ConfirmMachinesGone`), so no
 * caller has to know whether they are. `detail` follows the error's code:
 * the region and Fly's reason, the regions missing at the barrier. `commandId = close:<run>:<path>:<at>`.
 */
export class CloseRun extends Domain.Command("CloseRun", {
  input: {
    accountId: AccountId,
    runId: RunId,
    path: ClosePath,
    at: Schema.Int,
    detail: Schema.NullOr(Schema.String),
  },
  events: [RunClosed],
  rejects: [NotOverdue, NotClosable],
  reply: { closed: Schema.Boolean, charge: Credits },
}) {}
