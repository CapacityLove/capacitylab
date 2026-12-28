// The update command: replaces this program by a published version, only when a person or a script asks for it.
import { renameSync, rmSync, writeFileSync } from "node:fs"
import { Effect } from "effect"
import { Command } from "effect/cli"
import { isVersion } from "../../shared/cli-version.js"
import { CloudRunnerError, UsageError } from "../errors.js"
import { addData } from "../output.js"
import { downloadRelease, isStandalone, latestRelease } from "../release.js"
import { text } from "../run-options.js"
import { CLI_UPDATE, CLI_VERSION, compareVersions } from "../version.js"

/** The new file appears under the old name at once. A running Windows program can be renamed but not replaced. */
export function replaceProgram(path: string, bytes: Uint8Array, windows = process.platform === "win32"): void {
  const next = `${path}.new-${process.pid}`
  try {
    writeFileSync(next, bytes, { mode: 0o755, flag: "wx" })
    if (windows) {
      rmSync(`${path}.old`, { force: true })
      renameSync(path, `${path}.old`)
    }
    renameSync(next, path)
  } catch (error) {
    rmSync(next, { force: true })
    throw error
  }
}

const failed = (error: unknown) =>
  new CloudRunnerError({ message: `Not updated: ${error instanceof Error ? error.message : String(error)}` })

export const update = Command.make(
  "update",
  { version: text("version", "<x.y.z>", "This version instead of the latest one; an older one too") },
  Effect.fnUntraced(function* (flags) {
    if (flags.version !== undefined && !isVersion(flags.version))
      return yield* new UsageError({ message: `--version ${flags.version}: a version such as 1.8.2.` })
    if (!isStandalone())
      return yield* new UsageError({
        message: `This CLI runs on the machine's own Bun and does not replace itself. Update: ${CLI_UPDATE}`,
      })
    const wanted = flags.version ?? (yield* Effect.tryPromise({ try: () => latestRelease(), catch: failed }))
    const order = compareVersions(CLI_VERSION, wanted) ?? 0
    const updated = flags.version === undefined ? order < 0 : order !== 0
    addData({ version: updated ? wanted : CLI_VERSION, previous: CLI_VERSION, updated })
    if (!updated) {
      console.log(`capacitylab-load ${CLI_VERSION} is up to date`)
      return
    }
    const bytes = yield* Effect.tryPromise({ try: () => downloadRelease(wanted), catch: failed })
    yield* Effect.try({ try: () => replaceProgram(process.execPath, bytes), catch: failed })
    console.log(`capacitylab-load ${CLI_VERSION} -> ${wanted} (${process.execPath})`)
  }),
).pipe(Command.withDescription("Replace this program by the latest version, or by --version; its signature is checked"))
