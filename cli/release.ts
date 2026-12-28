// What `version` says about this build.
declare const CAPACITYLAB_CLI_COMMIT: string | undefined
/** The commit of the last change of the CLI's sources, set by cli/build-cli.mjs; null when run from sources. */
export const CLI_COMMIT: string | null =
  typeof CAPACITYLAB_CLI_COMMIT === "string" && CAPACITYLAB_CLI_COMMIT !== "" ? CAPACITYLAB_CLI_COMMIT : null

const SYSTEMS: Readonly<Record<string, string>> = { darwin: "macos", win32: "windows" }
export const systemOf = () => ({ os: SYSTEMS[process.platform] ?? process.platform, arch: process.arch })
