// Access keys of the account: keys create|list|revoke|rotate (needs a key with keys:manage).
import { Clock, Effect, Result } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { UsageError } from "../errors.js"
import { parsed, repeated } from "../run-options.js"
import { changeCloudKey, createCloudKey, listCloudKeys, type CloudAccessKey } from "../cloud-runner.js"
import { SCOPES } from "../../shared/scopes.js"
import { addData } from "../output.js"
import { creditsText, parseCredits } from "../price.js"
import { connectionFlags, connect } from "./flags.js"

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 } as const

/** `--ttl 30d` → milliseconds; m, h, d, w. The API takes only a time: the CLI turns the ttl into expires_at. */
export function parseTtl(raw: string): Result.Result<number, string> {
  const match = /^(\d+)\s*([mhdw])$/u.exec(raw.trim())
  if (!match || Number(match[1]) === 0) return Result.fail(`Invalid --ttl "${raw}": use e.g. 90m, 12h, 30d or 2w`)
  return Result.succeed(Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS])
}

/** `--scope runs:write,runs:read` → the scopes, each one known. */
export function parseScopes(raw: string): Result.Result<string[], string> {
  const scopes = [
    ...new Set(
      raw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ]
  const unknown = scopes.filter((scope) => !(SCOPES as readonly string[]).includes(scope))
  if (scopes.length === 0 || unknown.length > 0)
    return Result.fail(`Invalid --scope "${raw}": a comma-separated list of ${SCOPES.join(", ")}`)
  return Result.succeed(scopes)
}

/** `--expires 2027-01-31` (or a full ISO time) → the ISO time. */
export function parseExpires(raw: string): Result.Result<string, string> {
  const ms = Date.parse(raw.trim())
  return Number.isNaN(ms)
    ? Result.fail(`Invalid --expires "${raw}": use a date like 2027-01-31 or an ISO time`)
    : Result.succeed(new Date(ms).toISOString())
}

/** expires_at of a new key: --ttl from now, or --expires, or none (no expiry). */
export function expiresAtOf(ttlMs: number | undefined, expires: string | undefined, now: number): string | undefined {
  if (ttlMs !== undefined) return new Date(now + ttlMs).toISOString()
  return expires
}

/** A limit of the new key: at least 1, as the service takes it. */
const budget = (raw: string): Result.Result<number, string> =>
  Result.flatMap(parseCredits(raw), (credits) =>
    credits >= 1 ? Result.succeed(credits) : Result.fail(`"${raw}": a limit is at least 1 credit`),
  )

const wholeRate = (raw: string): Result.Result<number, string> =>
  /^[1-9]\d*$/u.test(raw.trim()) ? Result.succeed(Number(raw)) : Result.fail(`"${raw}": a whole number from 1`)

/** The key's own limits in words; none for a key that has only the account's. */
export function describeLimits(limits: CloudAccessKey["limits"]): string | undefined {
  if (limits === null || limits === undefined) return undefined
  return [
    limits.max_run_credits === null ? [] : [`${creditsText(limits.max_run_credits)} a run`],
    limits.max_day_credits === null ? [] : [`${creditsText(limits.max_day_credits)} a day`],
    limits.max_month_credits === null ? [] : [`${creditsText(limits.max_month_credits)} a month`],
    limits.max_rps === null ? [] : [`${limits.max_rps} rps`],
    limits.allowed_hosts === null ? [] : [`only ${limits.allowed_hosts.join(", ")}`],
  ]
    .flat()
    .join(", ")
}

/** One line per key: id, label, scopes, expiry and state. */
export function describeKey(key: CloudAccessKey, now: number): string {
  const state =
    key.revoked_at !== null
      ? `revoked ${key.revoked_at}`
      : key.expires_at !== null && Date.parse(key.expires_at) <= now
        ? `expired ${key.expires_at}`
        : key.expires_at !== null
          ? `expires ${key.expires_at}`
          : "no expiry"
  const used = key.last_used_at === null ? "never used" : `last used ${key.last_used_at}`
  const limits = describeLimits(key.limits)
  return `${key.id}  ${key.label}${key.main ? " (main)" : ""}  ${key.scopes.join(",")}  ${state}  …${key.hint ?? "????"}  ${used}${limits === undefined ? "" : `  limits: ${limits}`}`
}

const withoutSecret = <Key extends object>(key: Key & Readonly<{ key?: unknown }>) => {
  const { key: _secret, ...rest } = key
  return rest
}

const keyIdArgument = Argument.String("key-id").pipe(
  Argument.withDescription("The key (ak_...), from capacitylab-load keys list"),
)

const create = Command.make(
  "create",
  {
    label: Flag.String("label").pipe(
      Flag.withMetavar("<name>"),
      Flag.withDescription("What the key is for, e.g. ci or staging-bot (1-64 characters)"),
    ),
    scope: parsed(
      "scope",
      "<a,b>",
      `The key's scopes, comma-separated: ${SCOPES.join(", ")} (runs:write includes runs:read)`,
      parseScopes,
    ),
    ttl: parsed("ttl", "<d>", "How long the key lives: 90m, 12h, 30d, 2w (at most a year)", parseTtl),
    expires: parsed(
      "expires",
      "<date>",
      "When the key stops working: 2027-01-31 or an ISO time (instead of --ttl)",
      parseExpires,
    ),
    maxRun: parsed("max-run", "<credits>", "The key's limit for one run: credits (10) or dollars (0.5usd)", budget),
    maxDay: parsed("max-day", "<credits>", "The key's limit for a UTC day, running runs included", budget),
    maxMonth: parsed("max-month", "<credits>", "The key's limit for a UTC month, running runs included", budget),
    maxRps: parsed("max-rps", "<n>", "The highest rate of a run started with the key", wholeRate),
    host: repeated(
      "host",
      "<name>",
      "The key may load only this host: stage.example.com or '*.example.com'; repeatable, up to 20",
    ),
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* ({ label, scope, ttl, expires, maxRun, maxDay, maxMonth, maxRps, host, connection }) {
    if (scope === undefined)
      return yield* new UsageError({ message: `Missing --scope: e.g. --scope runs:write (${SCOPES.join(", ")})` })
    if (ttl !== undefined && expires !== undefined)
      return yield* new UsageError({ message: "Use either --ttl or --expires." })
    const expiresAt = expiresAtOf(ttl, expires, yield* Clock.currentTimeMillis)
    const issued = yield* createCloudKey({
      ...(yield* connect(connection)),
      label,
      scopes: scope,
      ...(expiresAt === undefined ? {} : { expiresAt }),
      limits: {
        ...(maxRun === undefined ? {} : { max_run_credits: maxRun }),
        ...(maxDay === undefined ? {} : { max_day_credits: maxDay }),
        ...(maxMonth === undefined ? {} : { max_month_credits: maxMonth }),
        ...(maxRps === undefined ? {} : { max_rps: maxRps }),
        ...(host.length === 0 ? {} : { allowed_hosts: host }),
      },
    })
    // The secret is not in `data`: it goes to a person, on stderr with --json.
    addData({ access_key: withoutSecret(issued) })
    console.log(
      `Key ${issued.id} (${issued.label}): ${issued.scopes.join(",")}, ${issued.expires_at === null ? "no expiry" : `expires ${issued.expires_at}`}`,
    )
    const limits = describeLimits(issued.limits)
    if (limits !== undefined) console.log(`Limits: ${limits}; a person changes them in the account page`)
    console.log(issued.key)
    console.error("The secret is shown once: put it into your CI secrets (CAPACITYLAB_KEY) now.")
  }),
).pipe(Command.withDescription("Issue a key of this account: no wider and no longer than the key you call with"))

const list = Command.make(
  "list",
  { connection: connectionFlags },
  Effect.fnUntraced(function* ({ connection }) {
    const now = yield* Clock.currentTimeMillis
    const listed = yield* listCloudKeys(yield* connect(connection))
    addData({ access_keys: listed })
    for (const key of listed) console.log(describeKey(key, now))
  }),
).pipe(Command.withDescription("List the keys of this account, without secrets"))

const revoke = Command.make(
  "revoke",
  { id: keyIdArgument, connection: connectionFlags },
  Effect.fnUntraced(function* ({ id, connection }) {
    const revoked = yield* changeCloudKey({ ...(yield* connect(connection)), keyId: id, action: "revoke" })
    addData({ access_key: withoutSecret(revoked) })
    console.log(
      `Revoked ${revoked.id} (${revoked.label})${revoked.stopped_runs?.length ? `; stopped runs: ${revoked.stopped_runs.join(", ")}` : ""}`,
    )
    console.log("Its scheduled runs and the next steps of its programs are cancelled.")
  }),
).pipe(Command.withDescription("Revoke a key: it stops working, its runs stop and what it scheduled is cancelled"))

const rotate = Command.make(
  "rotate",
  { id: keyIdArgument, connection: connectionFlags },
  Effect.fnUntraced(function* ({ id, connection }) {
    const rotated = yield* changeCloudKey({ ...(yield* connect(connection)), keyId: id, action: "rotate" })
    addData({ access_key: withoutSecret(rotated) })
    console.log(
      `New secret of ${rotated.id} (${rotated.label}); the old one no longer works${rotated.stopped_runs?.length ? `; stopped runs: ${rotated.stopped_runs.join(", ")}` : ""}`,
    )
    console.log(rotated.key)
    console.error(
      "The secret is shown once. The key's scheduled runs and program steps are cancelled: schedule them again with the new secret.",
    )
  }),
).pipe(
  Command.withDescription(
    "New secret for a leaked key (same scopes and expiry): its runs stop and its scheduled runs are cancelled",
  ),
)

export const keys = Command.make("keys").pipe(
  Command.withDescription("Access keys of this account: create, list, revoke, rotate (needs a key with keys:manage)"),
  Command.withSubcommands([create, list, revoke, rotate]),
)
