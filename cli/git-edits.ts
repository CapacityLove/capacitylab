import { spawnSync } from "node:child_process"

/** Git that waits for a lock or a slow disk must not hold the run. */
const GIT_TIMEOUT_MS = 5000

/**
 * Whether LOAD/ differs from its commit, new files included; undefined when git cannot say. Only the runner on your own
 * machine asks: the public CLI may not start programs (cli/public-bundle.ts).
 */
export function gitEdits(loadDir: string): boolean | undefined {
  // `--no-optional-locks`: only a look. No fsmonitor: it would start a program the repository names.
  const args = ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain", "--", "."]
  const { status, stdout } = spawnSync("git", args, { cwd: loadDir, encoding: "utf8", timeout: GIT_TIMEOUT_MS })
  return status === 0 ? stdout !== "" : undefined
}
