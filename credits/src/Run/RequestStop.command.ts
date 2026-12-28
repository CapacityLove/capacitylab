import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { StopRequested } from "./Run.events.ts"
import { RunId } from "./Run.id.ts"

/**
 * The client asks to stop an open run and lets its started iterations run for `graceMs`; a second ask is recorded only
 * if it ends the load sooner. `commandId = stop:<run>:<at>`.
 */
export class RequestStop extends Domain.Command("RequestStop", {
  input: { runId: RunId, at: Schema.Int, graceMs: Schema.optionalKey(Schema.Int) },
  events: [StopRequested],
}) {}
