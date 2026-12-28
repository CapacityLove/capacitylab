import { Effect, Result } from "effect"
import { Command } from "effect/cli"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { shareCloudPlan } from "../cloud-runner.js"
import { describeHtml, describeMarkdown, describePlan, describeText } from "../describe.js"
import { withEnvironment } from "../environments.js"
import { FileWriteError } from "../errors.js"
import { importResult } from "../import/limits.js"
import { IMPORT_REPORT_FILE, importStatus } from "../import/status.js"
import { addData, jsonOutput, writeStdout } from "../output.js"
import { writeResultFile } from "../result-file.js"
import { compileFlags, text, toggle } from "../run-options.js"
import { estimateTargets } from "../spec.js"
import { connect, connectionFlags, loadDir } from "./flags.js"
import { compileFolder, readFolder } from "./folder.js"

/** Open items of the import that made the folder; a folder without a report has none to name. */
function openImportItems(dir: string): number | undefined {
  if (!existsSync(join(dir, IMPORT_REPORT_FILE))) return undefined
  const status = importResult(() => importStatus(dir))
  if (Result.isSuccess(status)) return status.success.open.length
  console.error(`warnings: ${status.failure.message}`)
  return undefined
}

export const describe = Command.make(
  "describe",
  {
    dir: loadDir,
    html: text("html", "<path>", "Also write the description as one HTML page without scripts and links"),
    markdown: text("markdown", "<path>", "Also write the description as Markdown"),
    price: toggle(
      "price",
      "Ask the service for the price: sends the plan without its secrets and needs a key; without this flag nothing leaves the computer",
    ),
    compile: compileFlags,
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* ({ dir, html, markdown, price, compile: flags, connection }) {
    const whole = yield* readFolder(dir, flags)
    // What the steps do does not depend on the target: any address stands for a missing one.
    const { target: known } = withEnvironment(whole, flags)
    const target =
      known.length > 0 ? known : Object.entries(estimateTargets(whole)).map(([name, url]) => `${name}=${url}`)
    // Which engine runs it is a question for `check`: words are the same for both.
    const { compiled, folder, profile } = yield* compileFolder(whole, { ...flags, target }, "blood")
    const shared = price
      ? yield* shareCloudPlan({
          ...(yield* connect(connection)),
          compiled,
          ...(folder.regions !== undefined
            ? { regions: folder.regions }
            : folder.region !== undefined
              ? { region: folder.region }
              : {}),
        })
      : undefined
    const importOpen = openImportItems(dir)
    const description = describePlan(compiled.plan, {
      title: compiled.plan.title ?? folder.manifest.application,
      loadName: profile?.name ?? (compiled.smoke ? "smoke" : "load"),
      durationS: compiled.totalDurationSeconds,
      switchedOff: folder.disabled,
      ...(importOpen === undefined ? {} : { importOpen }),
      ...(shared === undefined ? {} : { price: shared.price }),
    })
    addData({ description })
    for (const [path, content] of [
      [html, () => describeHtml(description)],
      [markdown, () => describeMarkdown(description)],
    ] as const)
      if (path !== undefined && !(yield* writeResultFile(path, content())))
        return yield* new FileWriteError({ message: `Could not write ${path}` })
    if (jsonOutput()) return
    const grey = process.stdout.isTTY ? (line: string) => `\u001b[90m${line}\u001b[0m` : undefined
    yield* writeStdout(describeText(description, grey))
  }),
).pipe(
  Command.withDescription(
    "Tell a LOAD/ folder in words: what each step sends and expects, how much load it makes. No network unless --price",
  ),
)
