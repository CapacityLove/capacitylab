/**
 * The CLI's own version (package.json) and the update check: every CapacityLab API answer names
 * the latest CLI in `x-capacitylab-cli-latest`, and the CLI asks to update when it is older.
 * Release rule: the deploy of main sets the version (scripts/deploy-release.sh: major.minor from
 * package.json, patch from git history), publishes the archive and raises CLI_LATEST_VERSION.
 */
// A JSON import, not a file read at run time: the bundler inlines it, so the version also works in the
// public one-file build and in the `bun build --compile` Enterprise binary, which carry no package.json.
import pkg from "./package.json" with { type: "json" }
import { CLI_UPDATE, compareVersions, isVersion } from "../shared/cli-version.js"
import { isStandalone } from "./release.js"

export {
  CLI_INSTALL,
  CLI_LATEST_HEADER,
  CLI_UPDATE,
  CLI_VERSION_HEADER,
  compareVersions,
} from "../shared/cli-version.js"

export const CLI_VERSION: string = pkg.version

/** How this very CLI is updated: a program replaces itself, the npm archive is installed again. */
export const UPDATE_COMMAND = isStandalone() ? "capacitylab-load update" : CLI_UPDATE

let latestSeen: string | undefined

/** Remember the latest CLI version an API answer named. */
export function noteLatestVersion(value: string | null): void {
  if (value !== null && isVersion(value)) latestSeen = value.trim()
}

/** The update request to print, when an API answer named a newer CLI than this one. */
export function updateNotice(current = CLI_VERSION): string | undefined {
  if (latestSeen === undefined) return undefined
  const order = compareVersions(current, latestSeen)
  if (order === undefined || order >= 0) return undefined
  return `Update available: capacitylab-load ${current} -> ${latestSeen}. Run: ${UPDATE_COMMAND}\n(Agents: tell your user and update before the next run; new versions fix bugs and add features.)`
}
