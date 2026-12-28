import { env } from "cloudflare:workers"
import { Context } from "effect"
import { describe, expect, it } from "vitest"
import { Api } from "../shared/api"
import { Authorization, RequiredScope } from "../shared/auth"
import type { Scope } from "../shared/scopes"
import { keyOfToken } from "../src/api/context"
import { dbOf } from "../src/db"
import { addAccessKey, balanceOf, call, fakeLauncher, issueKey, startRun, linkUser, signedIn } from "./helpers"

const scopedKey = async (keyId: string, scopes: ReadonlyArray<Scope>) => (await addAccessKey(keyId, scopes)).secret

describe("middleware Authorization", () => {
  it("каждый эндпоинт за Authorization называет нужное право", () => {
    const missing: string[] = []
    let guarded = 0
    for (const group of Object.values(Api.groups)) {
      for (const endpoint of Object.values(group.endpoints)) {
        if (!endpoint.middlewares.has(Authorization)) continue
        guarded++
        if (Context.get(endpoint.annotations, RequiredScope) === undefined)
          missing.push(`${endpoint.method} ${endpoint.path}`)
      }
    }
    expect(guarded).toBeGreaterThanOrEqual(13)
    expect(missing).toEqual([])
  })

  it("каждый адрес описания, кроме группы service, без токена отвечает 401", async () => {
    const fake = fakeLauncher()
    const code: Record<string, string> = { generator: "run_token_required", admin: "operator_only" }
    const wrong: unknown[] = []
    for (const [group, { endpoints }] of Object.entries(Api.groups)) {
      if (group === "service") continue
      for (const { method, path } of Object.values(endpoints)) {
        const { status, body } = await call(fake, method, path.replaceAll(/:\w+/g, "x"))
        if (status !== 401 || body.error.code !== (code[group] ?? "invalid_key"))
          wrong.push([method, path, status, body.error?.code])
      }
    }
    expect(wrong).toEqual([])
  })

  it("без аннотации права — 500, а не открытая дверь", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const refused = await keyOfToken({ db: dbOf(env.DB), now: Date.now() }, key, undefined).catch((error: any) => error)
    expect([refused.status, refused.code]).toEqual([500, "internal_error"])
  })

  it("ключ runs:read не запускает: 403 missing_scope до разбора тела и списания", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake)
    const reader = await scopedKey(key_id, ["runs:read"])
    const before = await balanceOf(key_id)
    const refused = await startRun(fake, reader, "read-only")
    expect([refused.status, refused.body.error.code, refused.body.error.scope]).toEqual([
      403,
      "missing_scope",
      "runs:write",
    ])
    // Тело не разбиралось: даже пустое — тот же 403, а не 400.
    const empty = await call(fake, "POST", "/runs", {
      token: reader,
      body: {},
      rawBody: true,
      headers: { "idempotency-key": "x" },
    })
    expect(empty.status).toBe(403)
    expect(await balanceOf(key_id)).toBe(before)
    expect(fake.state.started).toHaveLength(0)
    expect((await call(fake, "GET", "/runs", { token: reader })).status).toBe(200)
  })

  it("runs:write запускает и читает, но окна — 403", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake)
    const writer = await scopedKey(key_id, ["runs:write"])
    expect((await call(fake, "GET", "/runs", { token: writer })).status).toBe(200)
    const windows = await call(fake, "PUT", "/me/windows/shop.example.com", {
      token: writer,
      body: { tz: "UTC", windows: [{ days: "mon-fri", from: "09:00", to: "18:00" }] },
    })
    expect([windows.status, windows.body.error.code, windows.body.error.scope]).toEqual([
      403,
      "missing_scope",
      "settings:write",
    ])
    expect((await call(fake, "DELETE", "/me/windows/shop.example.com", { token: writer })).status).toBe(403)
  })

  it("settings:write видит /me без прогонов, расписаний и баз; main видит всё", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake)
    expect((await startRun(fake, key, "visible")).status).toBe(202)
    const settings = await scopedKey(key_id, ["settings:write"])
    const narrow = await call(fake, "GET", "/me", { token: settings })
    expect(narrow.status).toBe(200)
    expect([narrow.body.key_id, narrow.body.runs, narrow.body.schedules, narrow.body.baselines]).toEqual([
      key_id,
      [],
      [],
      [],
    ])
    expect((await call(fake, "GET", "/runs", { token: settings })).status).toBe(403)
    expect((await call(fake, "GET", "/feedback", { token: settings })).status).toBe(200)
    const me = await call(fake, "GET", "/me", { token: key })
    expect(me.body.runs).toHaveLength(1)
    // Метки журнала — ISO-строки, как остальные метки API.
    expect(me.body.ledger.length).toBeGreaterThan(0)
    for (const entry of me.body.ledger)
      expect(entry.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  })

  it("сессия человека — только для страниц: ни cookie, ни токен в Authorization JSON API не открывают", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake)
    expect((await linkUser(fake, key_id, "user_ownerowner")).status).toBe(200)
    const cookie = await signedIn("ownerowner")
    const signed = decodeURIComponent(cookie.slice(cookie.indexOf("=") + 1))
    for (const token of [signed, signed.split(".")[0]!]) {
      const run = await startRun(fake, token, "by-session")
      expect([run.status, run.body.error.code]).toEqual([401, "invalid_key"])
      for (const path of ["/me", "/runs", "/keys"])
        expect((await call(fake, "GET", path, { token })).status, path).toBe(401)
    }
    for (const path of ["/me", "/runs", "/keys"]) {
      const refused = await call(fake, "GET", path, { headers: { cookie } })
      expect([refused.status, refused.body.error.code], path).toEqual([401, "invalid_key"])
    }
  })

  it("схема Bearer без учёта регистра; пустой и чужой токен — 401 invalid_key", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    expect((await call(fake, "GET", "/me", { headers: { authorization: `bearer ${key}` } })).status).toBe(200)
    expect((await call(fake, "GET", "/me", { headers: { authorization: `BEARER   ${key}  ` } })).status).toBe(200)
    for (const authorization of [undefined, "Bearer ", "Bearer cl_nope", `Basic ${key}`]) {
      const refused = await call(fake, "GET", "/me", { headers: authorization === undefined ? {} : { authorization } })
      expect([refused.status, refused.body.error.code]).toEqual([401, "invalid_key"])
    }
  })

  it("отчёт по ключу требует runs:read", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake)
    const started = await startRun(fake, key, "report")
    const settings = await scopedKey(key_id, ["settings:write"])
    const refused = await call(fake, "GET", `/reports/${started.body.id}`, { token: settings })
    expect([refused.status, refused.body.error.code]).toEqual([403, "missing_scope"])
    expect((await call(fake, "GET", `/reports/${started.body.id}`, { token: key })).status).toBe(200)
  })

  it("share/unshare требуют runs:write: ключ с runs:read получает 403 missing_scope", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake)
    const started = await startRun(fake, key, "share-scope")
    const reader = await scopedKey(key_id, ["runs:read"])
    const post = await call(fake, "POST", `/runs/${started.body.id}/share`, { token: reader, body: {} })
    expect([post.status, post.body.error.code, post.body.error.scope]).toEqual([403, "missing_scope", "runs:write"])
    const del = await call(fake, "DELETE", `/runs/${started.body.id}/share`, { token: reader })
    expect([del.status, del.body.error.code, del.body.error.scope]).toEqual([403, "missing_scope", "runs:write"])
  })
})
