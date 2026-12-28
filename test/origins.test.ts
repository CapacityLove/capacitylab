import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { handle } from "../src/app"
import { fakeLauncher, issueKey, issueOpenInvite, spec, wireBodyOf } from "./helpers"

// openspec app-host: страницы для людей и API — на разных адресах одного Worker.
const API = "https://api.example.test"
const APP = "https://app.example.test"
const split = { ...env, API_ORIGIN: API, APP_ORIGIN: APP } as unknown as typeof env

const send = (url: string, init: RequestInit = {}, fake = fakeLauncher()) =>
  handle(new Request(url, { redirect: "manual", ...init }), split, fake, undefined, fake.prove)

describe("два адреса", () => {
  it.each(["/account?tab=1", "/account/cli?code=ABCD", "/sign-in", "/reports/r1", "/s/tok/report", "/i/tok.md"])(
    "страница %s на адресе API ведёт на адрес страниц",
    async (path) => {
      const response = await send(API + path)
      expect([response.status, response.headers.get("location")]).toEqual([301, APP + path])
    },
  )

  it("чужой адрес в пути остаётся путём", async () => {
    const to = (await send(`${API}//account//evil.example`)).headers.get("location")!
    expect(new URL(to).origin).toBe(APP)
  })

  it("форма страницы на адресе API не действует, API на адресе страниц нет", async () => {
    expect((await send(`${API}/account/sign-out`, { method: "POST", headers: { origin: API } })).status).toBe(404)
    for (const path of ["/runs", "/me", "/admin/keys", "/access-requests"])
      expect((await send(APP + path)).status, path).toBe(404)
    const root = await send(`${APP}/`)
    expect([root.status, root.headers.get("location")]).toEqual([302, `${APP}/account`])
  })

  it("форма кабинета принимается только со своего адреса", async () => {
    const post = (origin: string) => send(`${APP}/account/sign-out`, { method: "POST", headers: { origin } })
    expect((await post(APP)).status).toBe(303)
    expect((await post(API)).status).toBe(403)
  })

  it("API называет страницы на их адресе, а машине даёт адрес API", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const headers = { authorization: `Bearer ${key}`, "idempotency-key": "split-1" }
    const body = JSON.stringify(wireBodyOf(spec()))
    const started = await send(`${API}/runs`, { method: "POST", headers, body }, fake)
    const run = (await started.json()) as { id: string; status_url: string; report_url: string }
    expect([run.status_url, run.report_url]).toEqual([`${API}/runs/${run.id}`, `${APP}/reports/${run.id}`])
    expect(new URL(fake.state.started[0]!.jobUrl).origin).toBe(API)
    // Отчёт по ключу отдаёт и API: при переходе на другой хост curl ключ не передаёт.
    expect((await send(`${API}/reports/${run.id}`, { headers: { authorization: `Bearer ${key}` } }, fake)).status).toBe(
      200,
    )
    const login = await send(`${API}/cli/login`, { method: "POST", body: JSON.stringify({ label: "cli x" }) }, fake)
    expect(((await login.json()) as { verification_uri_complete: string }).verification_uri_complete).toMatch(
      new RegExp(`^${APP}/account/cli\\?code=`),
    )
  })

  it("прогон со страницы инвайта тоже даёт машине адрес API", async () => {
    const fake = fakeLauncher()
    const terms = { label: "split", maxRps: 30, maxDurationS: 60, credits: 50, maxUses: 1 }
    const { token } = await issueOpenInvite(fake, terms, Date.now())
    const page = "https://shop.example.com"
    const smoke = (cookie = "") => {
      const body = new FormData()
      for (const name of ["host", "d"]) body.set(name, page)
      const headers = { accept: "text/html", origin: APP, cookie }
      return send(`${APP}/i/${token}/smoke`, { method: "POST", headers, body }, fake)
    }
    const guest = (await smoke()).headers.get("set-cookie")!.split(";")[0]!
    const shown = await send(
      `${APP}/i/${token}?d=shop.example.com`,
      { headers: { accept: "text/html", cookie: guest } },
      fake,
    )
    const line = /capacitylab-verify=[\w-]+/.exec(await shown.text())![0]
    fake.state.web.files.set(`${page}/.well-known/capacitylab-verify.txt`, line)
    expect((await smoke(guest)).status).toBe(303)
    expect(new URL(fake.state.started[0]!.jobUrl).origin).toBe(API)
  })
})
