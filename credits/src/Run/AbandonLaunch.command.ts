import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { RunAbandoned } from "./Run.events.ts"
import { RunId } from "./Run.id.ts"

/** The run was launched already: the reconciliation closes it instead. */
export class AlreadyLaunched extends Domain.Rejection("AlreadyLaunched") {}

/**
 * The reconciliation gives up a request that was never launched, so a late launch of it is refused and no charge
 * comes without a run. `commandId = abandon:<run>`.
 */
export class AbandonLaunch extends Domain.Command("AbandonLaunch", {
  input: { runId: RunId, at: Schema.Int },
  events: [RunAbandoned],
  rejects: [AlreadyLaunched],
}) {}
