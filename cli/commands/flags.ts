// Flags and arguments the commands share: where a cloud command goes, and what follows a run.
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Effect, Redacted } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { parseEnvFile } from "../secrets.js"
import { CLOUD_ENGINE, ENGINES, type EngineId } from "../../shared/requirements.js"
import { optional, secretsFile, text, toggle } from "../run-options.js"
import { apiUrlOf, DEFAULT_CLOUD_API_URL } from "../cloud-runner.js"
import { credentialsPath, readCredentials, sameApi } from "../credentials.js"
import { cliEnv, type CliEnv } from "../env.js"

/** Where a cloud command goes and with which key. */
export const connectionFlags = {
  apiUrl: text("api-url", "<url>", `Cloud API base URL (default: $CAPACITYLAB_API_URL or ${DEFAULT_CLOUD_API_URL})`),
  // Redacted: the key never shows in a parse error or a printed flag value.
  apiKey: optional(
    Flag.Redacted("api-key").pipe(
      Flag.withMetavar("<key>"),
      Flag.withDescription(
        "Cloud API key; `ps`, the shell history and CI logs show it, so prefer the defaults: $CAPACITYLAB_KEY, else CAPACITYLAB_KEY in --secrets-file, else the key from capacitylab-load login",
      ),
    ),
  ),
  secretsFile,
}
export type ConnectionFlags = Command.Command.Config.Infer<typeof connectionFlags>

/** Where the key comes from, in this order; the login file only for the API it was issued by. */
export type KeySource = "--api-key" | "CAPACITYLAB_KEY" | "--secrets-file" | "login"

/**
 * The API key: --api-key, else $CAPACITYLAB_KEY, else CAPACITYLAB_KEY in --secrets-file (the key and the
 * scenario's secrets can live in one ignored env file), else the key from `capacitylab-load login` when it
 * was issued by this API. Never sent as a scenario secret.
 */
export function keyOf(flags: ConnectionFlags, env: CliEnv): { key: string; source: KeySource } | undefined {
  if (flags.apiKey !== undefined) return { key: Redacted.value(flags.apiKey), source: "--api-key" }
  const fromEnv = env.CAPACITYLAB_KEY
  if (fromEnv) return { key: fromEnv, source: "CAPACITYLAB_KEY" }
  if (flags.secretsFile !== undefined && existsSync(resolve(flags.secretsFile))) {
    const fromFile = parseEnvFile(readFileSync(resolve(flags.secretsFile), "utf8"))["CAPACITYLAB_KEY"]
    if (fromFile) return { key: fromFile, source: "--secrets-file" }
  }
  const saved = readCredentials(credentialsPath())
  if (saved !== undefined && sameApi(saved.api_url, apiUrlOf({ apiUrl: flags.apiUrl, env })))
    return { key: saved.key, source: "login" }
  return undefined
}

/** Where a cloud command goes and with which key: the flags and the CLI's variables (cliEnv). */
export const connect = (flags: ConnectionFlags) =>
  Effect.map(cliEnv, (env) => ({ apiUrl: apiUrlOf({ apiUrl: flags.apiUrl, env }), apiKey: keyOf(flags, env)?.key }))

/** What happens after a followed run: pinning it, the Markdown summary and a local HTML report. */
export const afterRunFlags = {
  pinBaseline: toggle("pin-baseline", "Pin this run as the baseline when it finished (and passed the gate, if any)"),
  markdown: text(
    "markdown",
    "<path>",
    "Write a Markdown summary (gate, baseline vs this run, failing steps, report link) for a pull request or release",
  ),
  report: text("report", "<path>", "Write a standalone HTML report locally (also works with private_reports keys)"),
}
export type AfterRunFlags = Command.Command.Config.Infer<typeof afterRunFlags>

/** The engine a scenario is checked and compiled for; a cloud run always takes the cloud one. */
export const engineFlag = Flag.Literals("engine", Object.keys(ENGINES) as readonly EngineId[]).pipe(
  Flag.withDescription(
    "The generator engine to check the scenario against: go runs in the cloud, blood locally and for the keys it was turned on for",
  ),
  Flag.withDefault(CLOUD_ENGINE),
)

export const summaryFlag = text("summary", "<path>", "Write the JSON summary to this file")
export const runIdArgument = Argument.String("run-id").pipe(
  Argument.withDescription("A run (run_...) or a scheduled run (sch_...)"),
)
export const loadDir = Argument.String("LOAD-dir").pipe(Argument.withDescription("The LOAD/ folder"))
