import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { Credits } from "../Credits.ts"
import { PartFinished, PartOutcome } from "./Run.events.ts"
import { RunId } from "./Run.id.ts"

/** The run is closed, or no part still going has this rate. */
export class ResultNotExpected extends Domain.Rejection("ResultNotExpected") {}

/**
 * A part ended at its rate: its result came (`done`) or it was lost. `commandId = end:<run>:<part>`: a part ends once;
 * the same end repeated gets its answer again, another end of the part is refused (`CommandIdReused`).
 */
export class EndPart extends Domain.Command("EndPart", {
  input: { runId: RunId, part: Schema.Int, rate: Schema.Int, outcome: PartOutcome, at: Schema.Int },
  events: [PartFinished],
  rejects: [ResultNotExpected],
  reply: { remaining: Schema.Int, done: Schema.Int, charge: Credits },
}) {}
