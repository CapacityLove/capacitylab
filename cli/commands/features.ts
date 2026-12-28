// The features command: what is in preview and what was removed.
import { Effect } from "effect"
import { Command } from "effect/cli"
import { FEATURES } from "../../shared/features.js"
import { addData } from "../output.js"
import { featureLine } from "../preview.js"

export const features = Command.make(
  "features",
  {},
  Effect.fnUntraced(function* () {
    yield* Effect.void
    addData({ features: FEATURES })
    for (const feature of FEATURES) console.log(featureLine(feature))
    console.log("Any other capability is stable. A preview one works when the folder names it: preview: [<id>].")
  }),
).pipe(Command.withDescription("List the capabilities in preview, whose format may still change, and the removed ones"))
