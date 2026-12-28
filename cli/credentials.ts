// The key from `capacitylab-load login`: $XDG_CONFIG_HOME/capacitylab/credentials (default ~/.config),
// mode 0600 in a 0700 folder, written atomically. Used only for the API it was issued by.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { Schema } from "effect"

export const Credentials = Schema.Struct({
  api_url: Schema.String,
  key: Schema.String,
  id: Schema.String,
  label: Schema.String,
  scopes: Schema.Array(Schema.String),
  expires_at: Schema.NullOr(Schema.String),
})
export type Credentials = typeof Credentials.Type

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Credentials))

export function credentialsPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const base = env["XDG_CONFIG_HOME"] || join(env["HOME"] || homedir(), ".config")
  return join(base, "capacitylab", "credentials")
}

/** The saved login, or undefined when there is none or it does not parse. */
export function readCredentials(path = credentialsPath()): Credentials | undefined {
  if (!existsSync(path)) return undefined
  const parsed = decode(readFileSync(path, "utf8"))
  return parsed._tag === "Some" ? parsed.value : undefined
}

export function writeCredentials(credentials: Credentials, path = credentialsPath()): void {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 })
  chmodSync(temporary, 0o600)
  renameSync(temporary, path)
}

export function removeCredentials(path = credentialsPath()): void {
  rmSync(path, { force: true })
}

/** One API: scheme and host without case, no trailing slash. */
export function sameApi(a: string, b: string): boolean {
  const norm = (url: string) => {
    try {
      const parsed = new URL(url)
      return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/u, "")}`.toLowerCase()
    } catch {
      return url.replace(/\/+$/u, "").toLowerCase()
    }
  }
  return norm(a) === norm(b)
}
