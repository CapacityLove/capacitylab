import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Credits } from "../Credits.ts"
import { Run } from "./Run.aggregate.ts"
import { RunId } from "./Run.id.ts"

/**
 * The run as the model holds it, for `op run:check` against its row in `runs` and its parts' rows in `run_parts`: an
 * open run's ended parts (`ended`, `done` of them with a result) and what they paid.
 */
export class RunState extends Domain.Query("RunState", {
  input: { runId: RunId },
  success: Schema.Struct({
    state: Schema.Literals(["None", "Abandoned", "Starting", "Running", "Closed"]),
    /** Paid back: a closed run's `owed` once its machines are gone. */
    refunded: Credits,
    machinesGone: Schema.Boolean,
    /** What the operator gave back of a closed run's charge. */
    compensated: Credits,
    /** An open run's ended parts' charge (`endedCharge`), a closed run's whole charge. */
    charge: Credits,
    /** An open run's ended parts and those of them with a result; 0 for any other. */
    ended: Schema.Int,
    done: Schema.Int,
  }),
}) {}

export const RunStateLive = RunState.toLayer(
  Effect.gen(function* () {
    const runs = yield* Run
    return Effect.fn("RunState")(function* ({ runId }) {
      const run = yield* runs.get(Run.ref(runId))
      if (run._tag === "Closed") {
        return {
          state: run._tag,
          refunded: run.machinesGone ? run.owed : 0,
          machinesGone: run.machinesGone,
          compensated: run.compensated ?? 0,
          charge: run.charge,
          ended: 0,
          done: 0,
        }
      }
      if (run._tag === "Starting" || run._tag === "Running") {
        return {
          state: run._tag,
          refunded: 0,
          machinesGone: false,
          compensated: 0,
          charge: run.endedCharge,
          ended: run.ended,
          done: run.done,
        }
      }
      return { state: run._tag, refunded: 0, machinesGone: false, compensated: 0, charge: 0, ended: 0, done: 0 }
    })
  }),
)
