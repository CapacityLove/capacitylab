import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { RunId } from "./Run.id.ts"
import { Runs } from "./Runs.projection.ts"

/**
 * Whether the Runs projection has written a command's events into `runs`: asked with `atLeast`, it answers once it
 * has. The edge reads the row itself.
 */
export class RunProjected extends Domain.Query("RunProjected", {
  input: { runId: RunId },
  success: Schema.Boolean,
  waitsFor: [Runs],
}) {}

export const RunProjectedLive = RunProjected.toLayer(
  Effect.succeed(
    Effect.fn("RunProjected")(function* () {
      return true
    }),
  ),
)
