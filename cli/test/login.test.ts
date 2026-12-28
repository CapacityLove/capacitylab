import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { parseTtlDays } from "../commands/login"
import { credentialsPath, readCredentials, sameApi, writeCredentials, type Credentials } from "../credentials"

// openspec cli-login: the saved key, its source order, login and logout against a fake API.

const CLI = join(import.meta.dir, "..", "cli.ts")
const KEY_A = "cl_saved_aaaaaaaaaaaaaaaaaaaaaaaa"
const KEY_B = "cl_env_bbbbbbbbbbbbbbbbbbbbbbbbbbb"

type Seen = { method: string; path: string; auth: string | null; body: unknown }
let server: ReturnType<typeof Bun.serve>
let seen: Seen[] = []
/** Revoke answers: ok, 401 or 503. */
let revokeMode: "ok" | "401" | "503" = "ok"
let polls = 0
const api = () => `http://127.0.0.1:${server.port}`

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = request.method === "POST" ? await request.json().catch(() => null) : null
      seen.push({ method: request.method, path: url.pathname, auth: request.headers.get("authorization"), body })
      const json = (status: number, value: unknown) =>
        Response.json(value, { status, headers: { "cache-control": "no-store" } })
      const me = (key: string) => ({
        key_id: "k_acc",
        label: "acc",
        balance: 10,
        allowed_hosts: [],
        host_proof: {
          line: "capacitylab-verify=k_acc",
          file_path: "/.well-known/capacitylab-verify.txt",
          dns_name: "_capacitylab-verify",
        },
        max_rps: 1,
        max_duration_s: 1,
        max_concurrent_runs: 1,
        single_run_max_rps: 1,
        static_egress: false,
        private_reports: false,
        max_request_bytes: 1_000_000,
        max_workflows: 16,
        max_secrets: 8,
        active_runs: 0,
        active_rps: 0,
        baselines: [],
        windows: [],
        runs: [],
        schedules: [],
        ledger: [],
        access_key: {
          id: key === KEY_B ? "ak_env" : "ak_saved",
          label: key === KEY_B ? "env" : "cli box",
          main: false,
          scopes: ["runs:read"],
          expires_at: null,
          expires_soon: false,
        },
      })
      if (url.pathname === "/me") {
        const key = (request.headers.get("authorization") ?? "").replace("Bearer ", "")
        if (key === "cl_revoked") return json(401, { error: { code: "key_revoked", message: "This key is revoked." } })
        return json(200, me(key))
      }
      if (url.pathname === "/cli/login") {
        return json(201, {
          device_code: "dev",
          user_code: "BCDF-GHJK",
          verification_uri_complete: `${api()}/account/cli?code=BCDF-GHJK`,
          interval: 0,
          expires_in: 600,
        })
      }
      if (url.pathname === "/cli/login/token") {
        polls++
        if (polls < 2) return json(400, { error: { code: "authorization_pending", message: "wait" } })
        return json(200, {
          key: "cl_new_key",
          id: "ak_new",
          label: "cli box",
          scopes: ["runs:read", "runs:write", "settings:write"],
          expires_at: "2027-03-13T00:00:00.000Z",
        })
      }
      const revoke = /^\/keys\/([^/]+)\/revoke$/.exec(url.pathname)
      if (revoke) {
        if (revokeMode === "401") return json(401, { error: { code: "key_revoked", message: "This key is revoked." } })
        if (revokeMode === "503") return json(503, { error: { code: "unavailable", message: "down" } })
        return json(200, {
          id: revoke[1],
          label: "cli box",
          hint: "aaaa",
          main: false,
          scopes: ["runs:read"],
          expires_at: null,
          revoked_at: "2026-12-13T00:00:00.000Z",
          last_used_at: null,
          created_at: "2026-12-13T00:00:00.000Z",
          stopped_runs: ["run_1"],
        })
      }
      return json(404, { error: { code: "not_found", message: "no" } })
    },
  })
})
afterAll(() => server.stop(true))

function home(): string {
  return mkdtempSync(join(tmpdir(), "cl-login-"))
}

const saved = (overrides: Partial<Credentials> = {}): Credentials => ({
  api_url: api(),
  key: KEY_A,
  id: "ak_saved",
  label: "cli box",
  scopes: ["runs:read"],
  expires_at: null,
  ...overrides,
})

// Async spawn: the fake API runs in this process and must keep answering while the CLI waits.
async function cli(dir: string, args: string[], env: Record<string, string> = {}) {
  seen = []
  const child = Bun.spawn(["bun", CLI, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: dir,
      XDG_CONFIG_HOME: join(dir, "config"),
      CAPACITYLAB_API_URL: api(),
      ...env,
    },
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { code, out, err }
}

describe("login helpers", () => {
  it("--ttl takes whole days or weeks only", () => {
    expect(parseTtlDays("30d")).toEqual(Result.succeed(30))
    expect(parseTtlDays("2w")).toEqual(Result.succeed(14))
    expect(Result.isFailure(parseTtlDays("12h"))).toBe(true)
    expect(Result.isFailure(parseTtlDays("90m"))).toBe(true)
    expect(Result.isFailure(parseTtlDays("0d"))).toBe(true)
  })

  it("one API: host case and a trailing slash do not matter", () => {
    expect(sameApi("https://API.capacitylab.dev/", "https://api.capacitylab.dev")).toBe(true)
    expect(sameApi("https://api.capacitylab.dev", "http://127.0.0.1:8787")).toBe(false)
  })

  it("the file is 0600 in a 0700 folder, also when it was wider before", async () => {
    const dir = home()
    const path = credentialsPath({ XDG_CONFIG_HOME: join(dir, "config") })
    writeCredentials(saved(), path)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(join(dir, "config", "capacitylab")).mode & 0o777).toBe(0o700)
    expect(readCredentials(path)?.key).toBe(KEY_A)
  })
})

describe("login commands", () => {
  it("The environment overrides the saved key", async () => {
    const dir = home()
    writeCredentials(saved(), credentialsPath({ XDG_CONFIG_HOME: join(dir, "config") }))
    const fromEnv = await cli(dir, ["whoami"], { CAPACITYLAB_KEY: KEY_B })
    expect(fromEnv.code, fromEnv.err).toBe(0)
    expect(fromEnv.out).toContain("key from CAPACITYLAB_KEY")
    expect(seen[0]!.auth).toBe(`Bearer ${KEY_B}`)
    const fromFile = await cli(dir, ["whoami"])
    expect(fromFile.out).toContain("key from login")
    expect(seen[0]!.auth).toBe(`Bearer ${KEY_A}`)
  }, 30_000)

  it("A saved key does not go to another API", async () => {
    const dir = home()
    writeCredentials(
      saved({ api_url: "https://api.capacitylab.dev" }),
      credentialsPath({ XDG_CONFIG_HOME: join(dir, "config") }),
    )
    const result = await cli(dir, ["me"])
    expect(result.code).not.toBe(0)
    expect(result.err + result.out).toContain("capacitylab-load login")
    expect(seen).toEqual([])
  }, 30_000)

  it("login saves the allowed key; a working saved key is kept without --force", async () => {
    const dir = home()
    polls = 0
    const first = await cli(dir, ["login", "--no-browser"])
    expect(first.code, first.err).toBe(0)
    expect(first.out).toContain("BCDF-GHJK")
    expect(first.out).toContain("Logged in: ak_new")
    const path = credentialsPath({ XDG_CONFIG_HOME: join(dir, "config") })
    expect(readCredentials(path)).toMatchObject({ key: "cl_new_key", id: "ak_new", api_url: api() })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect((seen.find((r) => r.path === "/cli/login")!.body as { label: string }).label).toMatch(/^cli /)
    const again = await cli(dir, ["login", "--no-browser"])
    expect(again.out).toContain("Already logged in")
    expect(seen.some((r) => r.path === "/cli/login")).toBe(false)
  }, 30_000)

  it("A revoked saved key is replaced without --force; --force revokes the previous working key", async () => {
    const dir = home()
    const path = credentialsPath({ XDG_CONFIG_HOME: join(dir, "config") })
    writeCredentials(saved({ key: "cl_revoked" }), path)
    polls = 0
    expect((await cli(dir, ["login", "--no-browser"])).code).toBe(0)
    expect(readCredentials(path)?.key).toBe("cl_new_key")
    expect(seen.some((r) => r.path.endsWith("/revoke"))).toBe(false)
    polls = 0
    revokeMode = "ok"
    const forced = await cli(dir, ["login", "--no-browser", "--force"])
    expect(forced.out).toContain("previous key ak_new")
    expect(seen.find((r) => r.path === "/keys/ak_new/revoke")?.auth).toBe("Bearer cl_new_key")
  }, 30_000)

  it("Logout revokes the key it saved and nothing else", async () => {
    const dir = home()
    const path = credentialsPath({ XDG_CONFIG_HOME: join(dir, "config") })
    writeCredentials(saved(), path)
    revokeMode = "ok"
    const result = await cli(dir, ["logout"], { CAPACITYLAB_KEY: KEY_B })
    expect(result.code, result.err).toBe(0)
    expect(result.err).toContain("CAPACITYLAB_KEY is set")
    expect(result.out).toContain("stopped runs: run_1")
    expect(seen.map((r) => [r.path, r.auth])).toEqual([["/keys/ak_saved/revoke", `Bearer ${KEY_A}`]])
    expect(existsSync(path)).toBe(false)
    const none = await cli(dir, ["logout"])
    expect([none.code, none.out.trim()]).toEqual([0, "Not logged in: there is no saved key."])
  }, 30_000)

  it("Logout without network keeps the file; an already revoked key logs out", async () => {
    const dir = home()
    const path = credentialsPath({ XDG_CONFIG_HOME: join(dir, "config") })
    writeCredentials(saved(), path)
    revokeMode = "503"
    const down = await cli(dir, ["logout"])
    expect(down.code).not.toBe(0)
    expect(down.err + down.out).toContain("ak_saved (cli box) is still saved")
    expect(readFileSync(path, "utf8")).toContain(KEY_A)
    revokeMode = "401"
    expect((await cli(dir, ["logout"])).code).toBe(0)
    expect(existsSync(path)).toBe(false)
    revokeMode = "ok"
  }, 30_000)
})
