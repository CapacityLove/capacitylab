// The share command: create, show, rotate or revoke an unlisted public link for one run (openspec run-share).
import { Effect } from "effect"
import { Argument, Command } from "effect/cli"
import { UsageError } from "../errors.js"
import { aboutRun, addData } from "../output.js"
import { toggle } from "../run-options.js"
import { revokeCloudShare, shareCloudRun } from "../cloud-runner.js"
import { connect, connectionFlags } from "./flags.js"

const shareRunIdArgument = Argument.String("run-id").pipe(Argument.withDescription("A run id (run_...)"))

export const share = Command.make(
  "share",
  {
    runId: shareRunIdArgument,
    rotate: toggle("rotate", "Replace the current public link with a new one (revokes the previous link immediately)"),
    notes: toggle("notes", "Show the name, the note and the marks of the run behind the link too (hidden without it)"),
    revoke: toggle("revoke", "Revoke the public link for this run immediately"),
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* ({ runId, rotate, notes, revoke, connection }) {
    if (rotate && revoke) {
      return yield* new UsageError({ message: "Use either --rotate or --revoke, not both." })
    }
    if (runId.startsWith("sch_")) {
      return yield* new UsageError({
        message: `A scheduled run (${runId}) cannot be shared before it starts: wait until it has a run_id, then run capacitylab-load share <run-id>.`,
      })
    }
    aboutRun(runId)
    if (revoke) {
      const revoked = yield* revokeCloudShare({ runId, ...(yield* connect(connection)) })
      addData({ revoked: true })
      console.log(`Share link revoked for ${revoked.run_id}.`)
      return
    }
    const shared = yield* shareCloudRun({
      runId,
      ...(rotate ? { rotate: true } : {}),
      ...(notes ? { notes: true } : {}),
      ...(yield* connect(connection)),
    })
    addData({ share: shared })
    if (rotate) {
      console.log(`Share:  ${shared.url}  (previous link revoked)`)
      console.log(`Report: ${shared.report_url}`)
      return
    }
    console.log(`Share:  ${shared.url}`)
    console.log(`Report: ${shared.report_url}`)
    console.log(`Revoke: capacitylab-load share ${shared.run_id} --revoke`)
  }),
).pipe(
  Command.withDescription(
    "Create, rotate or revoke a public unlisted link for a live or finished run (no account needed to view)",
  ),
)
