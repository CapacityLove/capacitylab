// login | logout | whoami (openspec cli-login): a key by a browser approval in the cabinet, kept in a 0600 file.
// The link opens in the default browser (cli/open-browser.ts) unless --no-browser or not a terminal.
import { addData } from "../output.js"
import { hostname } from "node:os"
import { Clock, Effect, Result } from "effect"
import { Command } from "effect/cli"
import { CloudRunnerError, FileWriteError, UsageError } from "../errors.js"
import { parsed, text, toggle } from "../run-options.js"
import {
  apiUrlOf,
  changeCloudKey,
  cloudLoginOpen,
  cloudLoginPoll,
  cloudMe,
  DEFAULT_CLOUD_POLL_MAX_INTERVAL_MS,
  transientRetry,
} from "../cloud-runner.js"
import {
  credentialsPath,
  readCredentials,
  removeCredentials,
  sameApi,
  writeCredentials,
  type Credentials,
} from "../credentials.js"
import { connect, connectionFlags, keyOf } from "./flags.js"
import { parseScopes } from "./keys.js"
import { openBrowser } from "../open-browser.js"
import { printCloudWarning } from "./print.js"
import { cliEnv } from "../env.js"

/** `--ttl 30d` or `2w` → whole days; hours and minutes are refused (a login key lives whole days). */
export function parseTtlDays(raw: string): Result.Result<number, string> {
  const match = /^(\d+)\s*([dw])$/u.exec(raw.trim())
  if (!match || Number(match[1]) === 0)
    return Result.fail(`Invalid --ttl "${raw}": whole days or weeks, e.g. 30d or 2w`)
  return Result.succeed(Number(match[1]) * (match[2] === "w" ? 7 : 1))
}

const describe = (c: Pick<Credentials, "id" | "label" | "scopes" | "expires_at">) =>
  `${c.id} (${c.label}): ${c.scopes.join(",")}, ${c.expires_at === null ? "no expiry" : `expires ${c.expires_at}`}`

const envKeyWarning = Effect.map(cliEnv, (env) => {
  if (env.CAPACITYLAB_KEY !== undefined)
    console.error("Note: CAPACITYLAB_KEY is set, and commands take the key from it before the login file.")
})

/** Is the saved key still good with this API? 401 (revoked, expired) — no; other failures stop the login. */
const savedKeyWorks = (apiUrl: string, saved: Credentials) =>
  cloudMe({ apiUrl, apiKey: saved.key }).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error: CloudRunnerError) => error.status === 401,
      () => Effect.succeed(false),
    ),
  )

export const login = Command.make(
  "login",
  {
    scope: parsed(
      "scope",
      "<a,b>",
      "Scopes of the key (default runs:read,runs:write,settings:write; keys:manage is not given by login)",
      parseScopes,
    ),
    ttl: parsed("ttl", "<d>", "How long the key lives: 30d, 2w (default 90d, at most 365d)", parseTtlDays),
    label: text("label", "<name>", "The key's name in the cabinet (default: cli <this machine>)"),
    noBrowser: toggle("no-browser", "Only print the link (for an agent: give it to your human)"),
    force: toggle("force", "Log in again even if the saved key works; the old key is revoked"),
    apiUrl: connectionFlags.apiUrl,
  },
  Effect.fnUntraced(function* ({ scope, ttl, label, noBrowser, force, apiUrl: apiUrlFlag }) {
    const apiUrl = apiUrlOf({ apiUrl: apiUrlFlag, env: yield* cliEnv })
    yield* envKeyWarning
    const saved = readCredentials()
    const previous =
      saved !== undefined && sameApi(saved.api_url, apiUrl) && (yield* savedKeyWorks(apiUrl, saved)) ? saved : undefined
    if (previous !== undefined && !force) {
      console.log(`Already logged in: ${describe(previous)}. Use --force for a new key.`)
      return
    }
    const name = (label ?? `cli ${hostname()}`).slice(0, 64)
    const opened = yield* cloudLoginOpen({
      apiUrl,
      label: name,
      ...(scope === undefined ? {} : { scopes: scope }),
      ...(ttl === undefined ? {} : { ttlDays: ttl }),
    })
    console.log(`Open this link and allow the login (code ${opened.user_code}):`)
    console.log(`  ${opened.verification_uri_complete}`)
    if (!noBrowser && process.stdout.isTTY) openBrowser(opened.verification_uri_complete)
    const expiresMs = opened.expires_in * 1000
    const deadline = (yield* Clock.currentTimeMillis) + expiresMs
    // A drop or a 5xx while the human is allowing the login is retried until the login expires.
    const retry = transientRetry({
      firstDelayMs: Math.max(1000, opened.interval * 1000),
      maxDelayMs: DEFAULT_CLOUD_POLL_MAX_INTERVAL_MS,
      outageMs: expiresMs,
      onWarning: printCloudWarning,
    })
    // slow_down: the service wants the polls 5 s further apart.
    let interval = opened.interval
    let issued: { key: string; id: string; label: string; scopes: readonly string[]; expires_at: string } | undefined
    while (issued === undefined) {
      if ((yield* Clock.currentTimeMillis) > deadline)
        return yield* new CloudRunnerError({
          code: "expired_token",
          message: "The login expired: run capacitylab-load login again.",
        })
      yield* Effect.sleep(interval * 1000)
      const polled = yield* cloudLoginPoll({ apiUrl, deviceCode: opened.device_code }).pipe(
        Effect.retry(retry),
        Effect.map((key) => ({ key })),
        Effect.catchIf(
          (error: CloudRunnerError) => error.code === "authorization_pending" || error.code === "slow_down",
          (error) => Effect.succeed({ wait: error.code! }),
        ),
      )
      if ("key" in polled) issued = polled.key
      else if (polled.wait === "slow_down") interval += 5
    }
    const credentials: Credentials = {
      api_url: apiUrl,
      key: issued.key,
      id: issued.id,
      label: issued.label,
      scopes: [...issued.scopes],
      expires_at: issued.expires_at,
    }
    // The service has issued the key: a file that cannot be written says which key to revoke (never its secret).
    yield* Effect.try({
      try: () => writeCredentials(credentials),
      catch: (cause) =>
        new FileWriteError({
          message: `The new key ${issued.id} (${issued.label}) could not be saved in ${credentialsPath()} (${cause instanceof Error ? cause.message : String(cause)}). Revoke it in the cabinet https://app.capacitylab.dev/account/settings?tab=connect and run capacitylab-load login again.`,
        }),
    })
    const { key: _key, api_url: _url, ...issuedKey } = credentials
    addData({ access_key: issuedKey })
    console.log(`Logged in: ${describe(credentials)}`)
    console.log(`The key is saved in ${credentialsPath()} (only you can read it).`)
    if (previous !== undefined) {
      yield* changeCloudKey({ apiUrl, apiKey: previous.key, keyId: previous.id, action: "revoke" }).pipe(
        Effect.tap(() =>
          Effect.sync(() => console.log(`The previous key ${previous.id} (${previous.label}) is revoked.`)),
        ),
        Effect.catch(() =>
          Effect.sync(() =>
            console.error(
              `Could not revoke the previous key ${previous.id} (${previous.label}): revoke it in the cabinet https://app.capacitylab.dev/account/settings?tab=connect`,
            ),
          ),
        ),
      )
    }
  }),
).pipe(Command.withDescription("Get a key by allowing this login in the cabinet; the key is saved for later commands"))

export const logout = Command.make(
  "logout",
  {},
  Effect.fnUntraced(function* () {
    yield* envKeyWarning
    const saved = readCredentials()
    if (saved === undefined) {
      addData({ revoked: null, stopped_runs: [] })
      console.log("Not logged in: there is no saved key.")
      return
    }
    console.error("Revoking the key stops its running runs and cancels its scheduled runs and program steps.")
    const revoked = yield* changeCloudKey({
      apiUrl: saved.api_url,
      apiKey: saved.key,
      keyId: saved.id,
      action: "revoke",
    }).pipe(
      Effect.map((key) => ({ stopped: key.stopped_runs ?? [] })),
      // 401: the key is already revoked or expired — logging out is done.
      Effect.catchIf(
        (error: CloudRunnerError) => error.status === 401,
        () => Effect.succeed({ stopped: [] as readonly string[] }),
      ),
      Effect.mapError(
        (error: CloudRunnerError) =>
          new CloudRunnerError({
            ...(error.code === undefined ? {} : { code: error.code }),
            message: `${error.message}\nThe key ${saved.id} (${saved.label}) is still saved: run capacitylab-load logout again, or revoke it in the cabinet.`,
          }),
      ),
    )
    removeCredentials()
    addData({ revoked: saved.id, stopped_runs: revoked.stopped })
    console.log(
      `Logged out: ${saved.id} (${saved.label}) is revoked${revoked.stopped.length ? `; stopped runs: ${revoked.stopped.join(", ")}` : ""}.`,
    )
  }),
).pipe(
  Command.withDescription("Revoke the key saved by login and delete it (never touches --api-key or CAPACITYLAB_KEY)"),
)

export const whoami = Command.make(
  "whoami",
  { connection: connectionFlags },
  Effect.fnUntraced(function* ({ connection }) {
    const found = keyOf(connection, yield* cliEnv)
    if (found === undefined)
      return yield* new UsageError({
        message:
          "No key: run capacitylab-load login, set CAPACITYLAB_KEY or keep it in the file given with --secrets-file.",
      })
    const me = yield* cloudMe(yield* connect(connection))
    addData({
      account: { id: me.key_id, label: me.label },
      key_source: found.source,
      ...(me.access_key ? { access_key: me.access_key } : {}),
    })
    const source = found.source === "login" ? `login (${credentialsPath()})` : found.source
    console.log(`Account ${me.key_id} (${me.label}), key from ${source}`)
    if (me.access_key) console.log(`  key ${describe(me.access_key)}`)
  }),
).pipe(Command.withDescription("Which key the commands use, where it comes from, and its account, scopes and expiry"))
