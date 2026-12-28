import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { LoadAllowed, PartClaimed } from "./Run.events.ts"
import { RunId } from "./Run.id.ts"

/** No job: the run is not starting, a stop was asked, the claim is late, or the part does not fit the plan. */
export class JobUnavailable extends Domain.Rejection("JobUnavailable") {}

/**
 * A part's machine takes its job at its rate for the call `by`. `commandId = claim:<run>:<part>`: a part takes its job
 * once; the same call repeated gets its receipt again, another call is refused (`CommandIdReused`).
 */
export class ClaimPart extends Domain.Command("ClaimPart", {
  input: { runId: RunId, part: Schema.Int, rate: Schema.Int, at: Schema.Int, by: Schema.String },
  events: [PartClaimed, LoadAllowed],
  rejects: [JobUnavailable],
}) {}
