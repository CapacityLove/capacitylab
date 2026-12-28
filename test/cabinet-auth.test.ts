import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { handle } from "../src/app"
import { requireSameOrigin } from "../src/api/context"
import { cookieOf } from "../src/sign-in/person"
import { HttpError } from "../src/http"
import { call, fakeLauncher, issueKey, OPERATOR, ORIGIN, startRun, signedIn, linkUser } from "./helpers"

describe("вход в кабинет по cookie сессии", () => {
  it("отчёт по cookie владельца — с первого ответа; без cookie или с чужой подписью — вход; чужой — 404", async () => {
    const fake = fakeLauncher()
    const now = Date.now()
    const { key_id, key } = await issueKey(fake)
    await linkUser(fake, key_id, "user_ownerone1")
    const id = (await startRun(fake, key, "cookie-report")).body.id as string
    const report = (cookie?: string) =>
      handle(
        new Request(`${ORIGIN}/reports/${id}`, { headers: cookie === undefined ? {} : { cookie } }),
        env,
        fake,
        now,
        fake.prove,
      )

    const owned = await report(`theme=dark; ${await signedIn("ownerone1")}; other=1`)
    expect(owned.status).toBe(200)
    expect(await owned.text()).toContain(`/account/runs/${id}`)
    expect(owned.headers.get("vary")).toContain("cookie")

    for (const cookie of [undefined, `${(await signedIn("ownerone1")).slice(0, -12)}AAAAAAAA%3D%3D`]) {
      const refused = await report(cookie)
      expect([refused.status, refused.headers.get("location")]).toEqual([303, "/sign-in"])
      expect(refused.headers.get("set-cookie")).toContain(encodeURIComponent(`/reports/${id}`))
    }

    const stranger = await issueKey(fake)
    await linkUser(fake, stranger.key_id, "user_strangerone1")
    expect((await report(await signedIn("strangerone1"))).status).toBe(404)
  })

  it("JSON API cookie не читает", async () => {
    const fake = fakeLauncher()
    const now = Date.now()
    const { key_id } = await issueKey(fake)
    await linkUser(fake, key_id, "user_jsonapione1")
    const me = await handle(
      new Request(`${ORIGIN}/me`, { headers: { cookie: await signedIn("jsonapione1") } }),
      env,
      fake,
      now,
      fake.prove,
    )
    expect(me.status).toBe(401)
    expect(((await me.json()) as { error: { code: string } }).error.code).toBe("invalid_key")
  })

  it("cookie разбирается по имени, POST с чужим Origin — 403", () => {
    const cookieIn = (cookie: string) => cookieOf(new Request(ORIGIN, { headers: { cookie } }), "a.token")
    expect(cookieIn("a.token_x=x; a.token=tok")).toBe("tok")
    expect(cookieIn("a.token_x=x")).toBeNull()
    expect(cookieIn("a.token=")).toBeNull()
    expect(() =>
      requireSameOrigin(new Request(ORIGIN, { method: "POST", headers: { origin: "https://evil.example" } }), ORIGIN),
    ).toThrow(HttpError)
    expect(() => requireSameOrigin(new Request(ORIGIN, { method: "POST" }), ORIGIN)).toThrow(HttpError)
    expect(() =>
      requireSameOrigin(new Request(ORIGIN, { method: "POST", headers: { origin: ORIGIN } }), ORIGIN),
    ).not.toThrow()
  })
})

describe("страницы /account", () => {
  it("/account ведёт на Планы; Планы по cookie, без неё — вход, без счёта — счёт создаётся при первом входе", async () => {
    const fake = fakeLauncher()
    const now = Date.now()
    const get = (path: string, cookie?: string) =>
      handle(
        new Request(`${ORIGIN}${path}`, { headers: cookie === undefined ? {} : { cookie } }),
        env,
        fake,
        now,
        fake.prove,
      )

    const root = await get("/account", await signedIn("plansone1"))
    expect(root.status).toBe(302)
    expect(root.headers.get("location")).toBe("/account/plans")

    const anonymous = await get("/account/plans")
    expect([anonymous.status, anonymous.headers.get("location")]).toEqual([303, "/sign-in"])

    const fresh = await get("/account/plans", await signedIn("plansnew1"))
    expect(fresh.status).toBe(200)
    expect(await fresh.text()).toMatch(/CAPACITYLAB_KEY=cl_/)

    const { key_id, key } = await issueKey(fake)
    await linkUser(fake, key_id, "user_plansone1")
    const id = (await startRun(fake, key, "plans-run")).body.id as string
    const plans = await get("/account/plans", await signedIn("plansone1"))
    expect(plans.status).toBe(200)
    const body = await plans.text()
    expect(body).toContain(`/account/runs/${id}`)
    expect(body).not.toContain(key)

    await call(fake, "POST", `/admin/keys/${key_id}/revoke`, { token: OPERATOR })
    const revoked = await get("/account/plans", await signedIn("plansone1"))
    expect(revoked.status).toBe(403)
    // Со страницы отозванного счёта можно выйти и удалить аккаунт.
    const page = await revoked.text()
    expect(page).toContain('action="/account/sign-out"')
    expect(page).toContain('action="/account/delete"')
  })
})
