// The failures command: the failed requests a run kept whole (`capture` on a step), from the service.
import { Effect } from "effect"
import { Argument, Command } from "effect/cli"
import { UsageError } from "../errors.js"
import { failuresView } from "../debug-view.js"
import { writePrivateFile } from "../result-file.js"
import { addData } from "../output.js"
import { text } from "../run-options.js"
import { getCloudDebug } from "../cloud-runner.js"
import { connect, connectionFlags } from "./flags.js"

export const failures = Command.make(
  "failures",
  {
    runId: Argument.String("run-id").pipe(Argument.withDescription("A run id (run_...)")),
    step: text("step", "<stepId>", "Show one step"),
    file: text("file", "<path.jsonl>", "Also write every captured request to this file, readable by you alone"),
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* ({ runId, step, file, connection }) {
    const samples = yield* getCloudDebug({ ...(yield* connect(connection)), runId, kind: "failures" })
    if (samples === undefined)
      return yield* new UsageError({
        message: `${runId} has no captured failures: they are kept for 7 days when a step has \`capture\` in the LOAD/ folder.`,
      })
    const lines = failuresView(samples, step)
    if (lines.length === 0)
      console.log(
        step === undefined ? "No request of a step with `capture` failed." : `No captured failures at ${step}.`,
      )
    for (const line of lines) console.log(line)
    const written = file !== undefined && (yield* writePrivateFile(file, samples))
    addData({ lines, ...(written ? { file } : {}) })
    if (written) console.log(`Written: ${file}`)
  }),
).pipe(Command.withDescription("Show the failed requests a run captured: what was sent and what came back"))
