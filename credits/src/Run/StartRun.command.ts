import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { LoadAllowed, RunStarted } from "./Run.events.ts"
import { RunId } from "./Run.id.ts"

/** Not every part has claimed its job, the run is not starting, or the stop came before `t0`. */
export class NotReady extends Domain.Rejection("NotReady") {}

/**
 * The load starts at `t0`: the coordinator's barrier (which also allows the load), or one part's first progress.
 * `commandId = start:<run>:<t0>`: another t0 for a started run is refused.
 */
export class StartRun extends Domain.Command("StartRun", {
  input: { runId: RunId, t0: Schema.Int },
  events: [RunStarted, LoadAllowed],
  rejects: [NotReady],
}) {}
