/** Secret values for a run: read from the environment or an .env file, never written into the spec. */
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Effect, Result } from "effect"
import { SecretsError } from "./errors.js"
import { findSecrets, type SecretSource } from "./secret-sources.js"

/** Parse a simple KEY=VALUE .env file (comments and blank lines ignored; quotes stripped). */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of text.replaceAll("\r\n", "\n").split("\n")) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const eq = line.indexOf("=")
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

/** Resolve required workload secrets from optional --secrets-file and process.env. Never logs values. */
export function resolveSecrets(
  secretSlots: Readonly<Record<string, string>>,
  secretsFile?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Result.Result<Record<string, string>, string> {
  let fileValues: Record<string, string> = {}
  if (secretsFile) {
    const resolved = resolve(secretsFile)
    if (!existsSync(resolved)) {
      return Result.fail(`Secrets file not found: ${resolved}`)
    }
    fileValues = parseEnvFile(readFileSync(resolved, "utf8"))
  }
  const slotEnv: Record<string, string> = {}
  const missing: string[] = []
  for (const [name, slot] of Object.entries(secretSlots)) {
    const value = fileValues[name] ?? env[name]
    if (value === undefined || value === "") {
      missing.push(name)
    } else {
      slotEnv[slot] = value
    }
  }
  if (missing.length > 0) {
    return Result.fail(
      `Missing required secrets: ${missing.join(", ")}. Pass them via --secrets-file or environment variables.`,
    )
  }
  return Result.succeed(slotEnv)
}

const resolveSlots = Effect.fnUntraced(function* (
  secretSlots: Readonly<Record<string, string>>,
  secretsFile?: string,
  env?: Readonly<Record<string, string | undefined>>,
  /** `--secret-source`: вместо файла и окружения. */
  sources: readonly SecretSource[] = [],
  /** Значения, которые уже есть (заголовки `--otel`): их в источниках не ищут. */
  ready: Readonly<Record<string, string>> = {},
): Effect.fn.Return<Record<string, string>, SecretsError> {
  if (sources.length > 0) {
    const names = Object.keys(secretSlots).filter((name) => ready[name] === undefined)
    const found = yield* findSecrets(names, sources, env ?? process.env)
    const missing = names.filter((name) => !found.has(name))
    if (missing.length > 0)
      return yield* new SecretsError({
        message: `Missing required secrets: ${missing.join(", ")}. No --secret-source has them.`,
      })
    return Object.fromEntries(
      Object.entries(secretSlots).map(([name, slot]) => [slot, ready[name] ?? found.get(name)!.value]),
    )
  }
  const resolved = resolveSecrets(secretSlots, secretsFile, env)
  if (Result.isFailure(resolved)) {
    return yield* new SecretsError({ message: resolved.failure })
  }
  return resolved.success
})

/** The value of every slot. `aliases`: an environment's name for a secret, the one its value is looked up under. */
export const resolveSecretsEffect = Effect.fnUntraced(function* (
  compiled: Readonly<{
    secretSlots: Readonly<Record<string, string>>
    secretAliases?: Readonly<Record<string, string>>
  }>,
  secretsFile?: string,
  env?: Readonly<Record<string, string | undefined>>,
  sources: readonly SecretSource[] = [],
  ready: Readonly<Record<string, string>> = {},
): Effect.fn.Return<Record<string, string>, SecretsError> {
  const { secretSlots, secretAliases = {} } = compiled
  const wanted = (name: string) => (Object.hasOwn(secretAliases, name) ? secretAliases[name]! : name)
  // By name first: two secrets of the scenario may be one value there.
  const names = Object.fromEntries(Object.keys(secretSlots).map((name) => [wanted(name), wanted(name)]))
  const values = yield* resolveSlots(names, secretsFile, env, sources, ready)
  return Object.fromEntries(Object.entries(secretSlots).map(([name, slot]) => [slot, values[wanted(name)]!]))
})
