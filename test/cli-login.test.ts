import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { handle } from "../src/app"
import { and, count, eq, isNull } from "drizzle-orm"
import { accessKeys } from "../src/db"
import {
  addAccessKey,
  call,
  db,
  fakeLauncher,
  issueKey,
  mainAccessKeyId,
  OPERATOR,
  ORIGIN,
  withCreditsDown,
  signedIn,
  linkUser,
} from "./helpers"

// openspec cli-login: вход CLI через подтверждение в кабинете.

async function setup(name: string) {
  const fake = fakeLauncher()
  const issued = await issueKey(fake)
  await linkUser(fake, issued.key_id, `user_${name}`)
  const now = Date.now()
  const cookie = await signedIn(name, `${name}@example.com`)
  const page = (
    method: string,
    path: string,
    init: { form?: Record<string, string>; headers?: Record<string, string>; at?: number } = {},
  ) => {
    let body: FormData | undefined
    if (init.form !== undefined) {
      body = new FormData()
      for (const [k, v] of Object.entries(init.form)) body.set(k, v)
    }
    return handle(
      new Request(`${ORIGIN}${path}`, { method, body, headers: { cookie, "accept-language": "en", ...init.headers } }),
      env,
      fake,
      init.at ?? now + 1_000,
      fake.prove,
    )
  }
  const open = async (body: unknown = {}, at = now) => {
    const opened = await call(fake, "POST", "/cli/login", {
      body,
      now: at,
      headers: { "cf-connecting-ip": `10.0.0.${name.length}` },
    })
    return opened
  }
  const poll = (device_code: string, at: number) =>
    call(fake, "POST", "/cli/login/token", { body: { device_code }, now: at })
  const allow = (code: string, at = now + 1_000) =>
    page("POST", "/account/cli/approve", { form: { code }, headers: { origin: ORIGIN }, at })
  const deny = (code: string, at = now + 1_000) =>
    page("POST", "/account/cli/deny", { form: { code }, headers: { origin: ORIGIN }, at })
  const liveKeys = async () =>
    (await db
      .select({ n: count() })
      .from(accessKeys)
      .where(and(eq(accessKeys.keyId, issued.key_id), isNull(accessKeys.revokedAt)))
      .get())!.n
  return { fake, issued, now, page, open, poll, allow, deny, liveKeys }
}

describe("cli-login", () => {
  it("An agent logs in through its human: Allow, then one poll gets a working key", async () => {
    const s = await setup("clilogin1")
    const opened = await s.open({ label: "cli laptop" })
    expect(opened.status).toBe(201)
    expect(opened.body).toMatchObject({ interval: 2, expires_in: 600 })
    expect(opened.body.user_code).toMatch(/^[A-Z]{4}-[A-Z]{4}$/)
    expect(opened.body.verification_uri_complete).toBe(`${ORIGIN}/account/cli?code=${opened.body.user_code}`)
    const pending = await s.poll(opened.body.device_code, s.now + 2_000)
    expect([pending.status, pending.body.error.code]).toEqual([400, "authorization_pending"])
    const shown = await (await s.page("GET", `/account/cli?code=${opened.body.user_code}`)).text()
    expect(shown).toContain("cli laptop")
    expect(shown).toContain("runs:read, runs:write, settings:write")
    expect(shown).toContain("Allow only if you started")
    const allowed = await s.allow(opened.body.user_code)
    expect(allowed.status).toBe(200)
    expect(await allowed.text()).toContain("go back to your terminal")
    const issued = await s.poll(opened.body.device_code, s.now + 4_000)
    expect(issued.status).toBe(200)
    expect(issued.headers.get("cache-control")).toBe("no-store")
    expect(issued.body).toMatchObject({ label: "cli laptop", scopes: ["runs:read", "runs:write", "settings:write"] })
    expect(issued.body.key).toMatch(/^cl_/)
    expect(Date.parse(issued.body.expires_at) - (s.now + 4_000)).toBe(90 * 24 * 60 * 60 * 1000)
    expect((await call(s.fake, "GET", "/runs", { token: issued.body.key })).status).toBe(200)
    expect((await call(s.fake, "GET", "/keys", { token: issued.body.key })).status).toBe(403)
  })

  it("A poll the model did not answer leaves the login approved: the next poll gets the key", async () => {
    const s = await setup("cliloginfiveoh")
    const opened = await s.open({ label: "cli laptop" })
    expect((await s.allow(opened.body.user_code)).status).toBe(200)
    const down = await call(withCreditsDown(s.fake), "POST", "/cli/login/token", {
      body: { device_code: opened.body.device_code },
      now: s.now + 4_000,
    })
    expect([down.status, down.body.error.code]).toEqual([503, "credits_unavailable"])
    expect(await s.liveKeys()).toBe(1)
    const issued = await s.poll(opened.body.device_code, s.now + 6_000)
    expect(issued.status).toBe(200)
    expect((await call(s.fake, "GET", "/runs", { token: issued.body.key })).status).toBe(200)
    expect((await s.poll(opened.body.device_code, s.now + 8_000)).body.error.code).toBe("expired_token")
  })

  it("The key is handed out once, even to two polls at the same time", async () => {
    const s = await setup("clilogin2")
    const opened = await s.open()
    await s.allow(opened.body.user_code)
    const before = await s.liveKeys()
    const [a, b] = await Promise.all([
      s.poll(opened.body.device_code, s.now + 3_000),
      s.poll(opened.body.device_code, s.now + 3_000),
    ])
    expect([a.status, b.status].sort()).toEqual([200, 400])
    const third = await s.poll(opened.body.device_code, s.now + 6_000)
    expect([third.status, third.body.error.code]).toEqual([400, "expired_token"])
    expect(await s.liveKeys()).toBe(before + 1)
  })

  it("A denied, late or unknown login gets no key; a denied login cannot be approved later", async () => {
    const s = await setup("clilogin3")
    const denied = await s.open()
    const late = await s.open()
    const before = await s.liveKeys()
    expect(await (await s.deny(denied.body.user_code)).text()).toContain("denied")
    const approveAfter = await s.allow(denied.body.user_code)
    expect(approveAfter.status).toBe(404)
    expect((await s.poll(denied.body.device_code, s.now + 3_000)).body.error.code).toBe("access_denied")
    expect((await s.poll(late.body.device_code, s.now + 601_000)).body.error.code).toBe("expired_token")
    expect((await s.allow(late.body.user_code, s.now + 601_000)).status).toBe(404)
    expect((await s.poll("no-such-device-code", s.now + 3_000)).body.error.code).toBe("expired_token")
    expect(await s.liveKeys()).toBe(before)
  })

  it("slow_down for a too-fast poll, without moving the last poll", async () => {
    const s = await setup("clilogin4")
    const opened = await s.open()
    expect((await s.poll(opened.body.device_code, s.now + 2_000)).body.error.code).toBe("authorization_pending")
    expect((await s.poll(opened.body.device_code, s.now + 2_500)).body.error.code).toBe("slow_down")
    // Джиттер: 1,98 s после прошлого принятого опроса — не slow_down.
    expect((await s.poll(opened.body.device_code, s.now + 3_980)).body.error.code).toBe("authorization_pending")
  })

  it("A login cannot ask for keys:manage; ttl and label are checked", async () => {
    const s = await setup("clilogin5")
    const manage = await s.open({ scopes: ["runs:read", "keys:manage"] })
    expect([manage.status, manage.body.error.code]).toEqual([400, "invalid_key_request"])
    expect((await s.open({ scopes: ["nope"] })).body.error.code).toBe("invalid_key_request")
    expect((await s.open({ label: "" })).body.error.code).toBe("invalid_key_request")
    expect((await s.open({ ttl_days: 0 })).body.error.code).toBe("invalid_expiry")
    expect((await s.open({ ttl_days: 1.5 })).body.error.code).toBe("invalid_expiry")
    expect((await s.open({ ttl_days: 366 })).body.error.code).toBe("invalid_expiry")
    expect((await s.open({ scopes: ["runs:read"], ttl_days: 7 })).status).toBe(201)
  })

  it("The approval form needs Origin and a live session", async () => {
    const s = await setup("clilogin6")
    const opened = await s.open()
    const code = opened.body.user_code
    const noOrigin = await s.page("POST", "/account/cli/approve", { form: { code } })
    expect(noOrigin.status).toBe(403)
    const foreign = await s.page("POST", "/account/cli/deny", {
      form: { code },
      headers: { origin: "https://evil.example" },
    })
    expect(foreign.status).toBe(403)
    const stale = await s.page("POST", "/account/cli/approve", {
      form: { code },
      headers: { origin: ORIGIN, cookie: "__session=expired" },
    })
    expect(stale.status).toBe(401)
    expect(await stale.text()).toContain(`/account/cli?code=${code}`)
    expect((await s.poll(opened.body.device_code, s.now + 3_000)).body.error.code).toBe("authorization_pending")
  })

  it("A full account is told before Allow; a revoked account gets access_denied", async () => {
    const s = await setup("clilogin7")
    const opened = await s.open()
    for (let n = 0; n < 19; n++) await addAccessKey(s.issued.key_id, ["runs:read"])
    const shown = await (await s.page("GET", `/account/cli?code=${opened.body.user_code}`)).text()
    expect(shown).toContain("20 live keys")
    expect(shown).not.toContain("/account/cli/approve")
    const other = await setup("clilogin8")
    const login = await other.open()
    await other.allow(login.body.user_code)
    await call(other.fake, "POST", `/admin/keys/${other.issued.key_id}/revoke`, { token: OPERATOR })
    expect((await other.poll(login.body.device_code, other.now + 3_000)).body.error.code).toBe("access_denied")
    expect((await other.poll(login.body.device_code, other.now + 6_000)).body.error.code).toBe("expired_token")
  })

  it("A narrow key revokes only itself", async () => {
    const fake = fakeLauncher()
    const { key_id, key: main } = await issueKey(fake)
    const cli = await addAccessKey(key_id, ["runs:read", "runs:write"])
    const mainId = await mainAccessKeyId(key_id)
    const other = await call(fake, "POST", `/keys/${mainId}/revoke`, { token: cli.secret })
    expect([other.status, other.body.error.code]).toEqual([403, "missing_scope"])
    const missing = await call(fake, "POST", "/keys/ak_nosuchkey/revoke", { token: cli.secret })
    expect([missing.status, missing.body.error.code]).toEqual([403, "missing_scope"])
    const self = await call(fake, "POST", `/keys/${cli.id}/revoke`, { token: cli.secret })
    expect(self.status).toBe(200)
    expect(self.body.stopped_runs).toEqual([])
    expect((await call(fake, "GET", "/me", { token: cli.secret })).body.error.code).toBe("key_revoked")
    expect((await call(fake, "GET", "/me", { token: main })).status).toBe(200)
  })
})
