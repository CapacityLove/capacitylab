import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { RunWaiting } from "./Run.events.ts"
import { RunId } from "./Run.id.ts"
import { NotReady } from "./StartRun.command.ts"

/**
 * The machines of an armed run are ready and wait for the client's start: the machines' minutes count from here.
 * `commandId = await:<run>`.
 */
export class AwaitStart extends Domain.Command("AwaitStart", {
  input: { runId: RunId, at: Schema.Int },
  events: [RunWaiting],
  rejects: [NotReady],
}) {}
