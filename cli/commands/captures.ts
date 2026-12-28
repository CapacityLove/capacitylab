// The captures command: the files a run wrote from the answers (`save` on a step), from the service.
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { Argument, Command } from "effect/cli"
import { getCloudCapture, getCloudRun } from "../cloud-runner.js"
import { UsageError } from "../errors.js"
import { addData } from "../output.js"
import { writePrivateFile } from "../result-file.js"
import { text } from "../run-options.js"
import { connect, connectionFlags } from "./flags.js"

export const captures = Command.make(
  "captures",
  {
    runId: Argument.String("run-id").pipe(Argument.withDescription("A run id (run_...)")),
    dir: text("dir", "<folder>", "Where to write the files (default: the current folder)"),
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* ({ runId, dir = ".", connection }) {
    const options = { ...(yield* connect(connection)), runId }
    const run = yield* getCloudRun(options)
    const files = run.summary?.captures ?? []
    if (files.length === 0)
      return yield* new UsageError({
        message: `${runId} has no files: a step writes them with \`save\` in the LOAD/ folder, and they appear when the run finishes.`,
      })
    mkdirSync(dir, { recursive: true })
    const written: string[] = []
    for (const { name, format, rows, error } of files) {
      if (error !== undefined) {
        console.error(`${name}: ${error}`)
        continue
      }
      const path = join(dir, `${name}.${format}`)
      if (!(yield* writePrivateFile(path, yield* getCloudCapture({ ...options, name })))) continue
      written.push(path)
      console.log(`${path}  ${rows} rows`)
    }
    addData({ files: written })
  }),
).pipe(Command.withDescription("Write the files a run saved from the answers (`save` on a step)"))
