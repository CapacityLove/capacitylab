import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { handle } from "../src/app"
import { sha256Hex } from "../src/http"
import { eq, min } from "drizzle-orm"
import { InviteKey } from "../shared/credits"
import { accessKeys, invites, keys } from "../src/db"
import {
  balanceOf,
  call,
  db,
  fakeLauncher,
  issueOpenInvite,
  OPERATOR,
  ORIGIN,
  withCreditsDown,
  signedIn,
} from "./helpers"

// cabinet-layout, задача 4: выдача ключа из браузера, окно подключения, поток «агент подключился».

const t0 = 1_800_000_000_000

/** `inviteEmail`: почта инвайта, по умолчанию — почта сессии; `null` — инвайт без почты, как до #256. */
async function setup(name: string, email = `${name}@example.com`, inviteEmail: string | null = email) {
  const fake = fakeLauncher()
  let token: string
  if (inviteEmail === null)
    token = (
      await issueOpenInvite(fake, { label: "friends", maxRps: 30, maxDurationS: 60, credits: 50, maxUses: 5 }, t0)
    ).token
  else {
    const created = await call(fake, "POST", "/admin/invites", {
      token: OPERATOR,
      body: {
        label: "friends",
        email: inviteEmail,
        max_rps: 30,
        max_duration_s: 60,
        credits: 50,
        max_uses: 5,
        expires_in_days: 7,
      },
      now: t0,
    })
    expect(created.status).toBe(201)
    token = new URL(created.body.invite_url as string).pathname.slice("/i/".length)
  }
  const cookie = await signedIn(name, email)
  const send = (
    method: string,
    path: string,
    init: { body?: BodyInit; headers?: Record<string, string>; now?: number } = {},
  ) =>
    handle(
      new Request(`${ORIGIN}${path}`, {
        method,
        body: init.body,
        headers: { cookie, "accept-language": "ru", ...init.headers },
      }),
      env,
      fake,
      init.now ?? t0 + 1_000,
      fake.prove,
    )
  const claim = (headers: Record<string, string> = { origin: ORIGIN }, invite = token) => {
    const form = new FormData()
    form.set("invite", invite)
    return send("POST", "/account/claim", { body: form, headers })
  }
  return { fake, token, send, claim }
}

const keyOf = async (userId: string) =>
  (await db
    .select({ id: keys.id, label: keys.label, key_hint: keys.keyHint })
    .from(keys)
    .where(eq(keys.clerkUserId, userId))
    .get()) ?? null

const inviteOf = async (token: string) =>
  db
    .select({ id: invites.id, usedCount: invites.usedCount })
    .from(invites)
    .where(eq(invites.tokenHash, InviteKey.make(await sha256Hex(token))))
    .get()

describe("первый вход", () => {
  it("форма инвайта ведёт на POST /account/claim; CSP разрешает только свою форму", async () => {
    const { fake, token } = await setup("form1")
    const page = await call(fake, "GET", `/i/${token}`, { headers: { accept: "text/html" }, now: t0 })
    expect(page.body).toContain('<form method="post" action="/account/claim"')
    expect(page.body).toContain(`name="invite" value="${token}"`)
    expect(page.headers.get("content-security-policy")).toContain("form-action 'self'")
    // С no-referrer браузер шлёт форму с Origin: null — и /account/claim отказывает cross_origin.
    expect(page.headers.get("referrer-policy")).toBe("same-origin")
    expect(page.body).toContain('<meta name="referrer" content="same-origin"/>')
  })

  it("без сессии — 401 с формой входа, который вернёт на инвайт; use не потрачен, токена в странице нет", async () => {
    const { fake, token } = await setup("claim0")
    const claimAnonymously = (form: FormData) =>
      handle(
        new Request(`${ORIGIN}/account/claim`, { method: "POST", body: form, headers: { origin: ORIGIN } }),
        env,
        fake,
        t0 + 1_000,
        fake.prove,
      )
    const form = new FormData()
    form.set("invite", token)
    const res = await claimAnonymously(form)
    const body = await res.text()
    expect(res.status).toBe(401)
    // С no-referrer форма входа ушла бы с Origin: null и получила cross_origin.
    expect(res.headers.get("referrer-policy")).toBe("same-origin")
    expect(res.headers.get("content-security-policy")).toContain(
      "form-action 'self' https://accounts.google.com https://github.com;",
    )
    expect(body).toContain('action="/sign-in/code"')
    expect(body).not.toContain(token)
    expect(res.headers.get("set-cookie")).toContain(`__Host-capacitylab.next=${encodeURIComponent(`/i/${token}`)};`)
    expect((await inviteOf(token))?.usedCount).toBe(0)
    const bare = await claimAnonymously(new FormData())
    expect(bare.status).toBe(401)
    expect(bare.headers.get("set-cookie")).toContain("__Host-capacitylab.next=%2Faccount;")
  })

  it("выдача: Планы с окном и ключом внутри, no-store, замена адреса; метка — почта; повтор — 409 без ключа", async () => {
    const { claim, send } = await setup("claim1")
    const res = await claim()
    const body = await res.text()
    expect(res.status, body.slice(0, 300)).toBe(200)
    expect(res.headers.get("cache-control")).toContain("no-store")
    // С no-referrer форма выхода с этой страницы ушла бы с Origin: null и получила cross_origin.
    expect(res.headers.get("referrer-policy")).toBe("same-origin")
    expect(body).toContain('data-replace-url="/account/plans"')
    const key = await keyOf("user_claim1")
    expect(key?.label).toBe("claim1@example.com")
    // Полный ключ — только в атрибутах для «глаза» и копирования; на экране — маска.
    const secret = /CAPACITYLAB_KEY=(cl_[A-Za-z0-9_-]+)/.exec(body)?.[1]
    expect(secret).toBeDefined()
    expect(secret!.slice(-4)).toBe(key!.key_hint)
    expect(body).toContain(`>Use CapacityLab with CAPACITYLAB_KEY=cl_••••${key!.key_hint}.`)
    expect(body).toContain("https://capacitylab.dev/docs/onboard.md")
    expect(body).toContain("claude plugin install capacitylab-load")
    expect(body).toContain("/account/connect/live")

    const again = await claim()
    const againBody = await again.text()
    expect(again.status).toBe(409)
    expect(againBody).not.toContain("cl_")
    expect(againBody).toContain("/account/plans")

    // Обновление страницы — GET /account/plans: полного ключа там нет, блок подключения с маской.
    const plans = await (await send("GET", "/account/plans")).text()
    expect(plans).not.toContain(secret!)
    expect(plans).toContain(`cl_••••${key!.key_hint}`)
  })

  it("без cookie — страница входа без выдачи; чужой Origin — 403; плохой инвайт — 404", async () => {
    const { claim, fake, token } = await setup("claim3")
    const form = new FormData()
    form.set("invite", token)
    const anonymous = await handle(
      new Request(`${ORIGIN}/account/claim`, { method: "POST", body: form, headers: { origin: ORIGIN } }),
      env,
      fake,
      t0,
      fake.prove,
    )
    expect(anonymous.status).toBe(401)
    expect(await anonymous.text()).not.toContain("cl_")
    expect((await claim({ origin: "https://evil.example" })).status).toBe(403)
    expect((await claim({ origin: ORIGIN }, "x".repeat(40))).status).toBe(404)
    expect(await keyOf("user_claim3")).toBeNull()
  })

  it("поток подключения: после первого запроса ключа — промпт плана и путь с готовым «Подключением»", async () => {
    const { claim, send } = await setup("claim4")
    const body = await (await claim()).text()
    const secret = /CAPACITYLAB_KEY=(cl_[A-Za-z0-9_-]+)/.exec(body)![1]!
    const stream = await send("GET", "/account/connect/live")
    expect(stream.headers.get("content-type")).toBe("text/event-stream")
    const reader = stream.body!.getReader()
    // Агент делает первый запрос ключом — last_used_at его ключа.
    const me = await handle(
      new Request(`${ORIGIN}/me`, { headers: { authorization: `Bearer ${secret}` } }),
      env,
      fakeLauncher(),
      t0 + 3_000,
    )
    expect(me.status).toBe(200)
    let text = ""
    while (!text.includes('id="journey"')) {
      const { value, done } = await reader.read()
      if (done) break
      text += new TextDecoder().decode(value)
    }
    expect(text).toContain("datastar-patch-elements")
    expect(text).toContain("capacitylab-load check --share")
    expect(text).toMatch(/<li class="done"[^>]*>.*Подключение/s)
    const claimed = await keyOf("user_claim4")
    expect(
      (
        await db
          .select({ t: min(accessKeys.lastUsedAt) })
          .from(accessKeys)
          .where(eq(accessKeys.keyId, claimed!.id))
          .get()
      )?.t,
    ).not.toBeNull()

    // Подключён, прогонов нет — на Планах промпт плана вместо блока.
    const plans = await (await send("GET", "/account/plans")).text()
    expect(plans).toContain("capacitylab-load check --share")
    expect(plans).not.toContain("/account/connect/live")
  })

  it("первый вход без инвайта: счёт с 0 кредитов и окно с ключом один раз; две вкладки сразу — один счёт", async () => {
    const { send } = await setup("first1")
    const [one, two] = await Promise.all([send("GET", "/account/plans"), send("GET", "/account/runs")])
    const bodies = [await one.text(), await two.text()]
    expect([one.status, two.status]).toEqual([200, 200])
    // Ключ main показан ровно в одном ответе: второй запрос нашёл уже созданный счёт.
    expect(bodies.filter((b) => /CAPACITYLAB_KEY=cl_/.test(b))).toHaveLength(1)
    const rows = await db
      .select({
        id: keys.id,
        maxRps: keys.maxRps,
        maxDurationS: keys.maxDurationS,
        maxConcurrentRuns: keys.maxConcurrentRuns,
        email: keys.email,
      })
      .from(keys)
      .where(eq(keys.clerkUserId, "user_first1"))
    expect(rows).toEqual([
      { id: expect.any(String), maxRps: 50, maxDurationS: 600, maxConcurrentRuns: 1, email: "first1@example.com" },
    ])
    expect(await balanceOf(rows[0]!.id)).toBe(0)
    const again = await (await send("GET", "/account/plans")).text()
    expect(again).not.toMatch(/CAPACITYLAB_KEY=cl_[A-Za-z0-9_-]{8}/)
  })

  it("инвайт к уже созданному счёту: кредиты прибавлены, пределы подняты, 303 на Планы; повтор — 409 без траты use", async () => {
    const { send, claim, token } = await setup("topup1")
    expect((await send("GET", "/account/plans")).status).toBe(200)
    const res = await claim()
    expect(res.status).toBe(303)
    expect(res.headers.get("location")).toBe("/account/plans")
    const row = await db
      .select({
        id: keys.id,
        maxRps: keys.maxRps,
        maxDurationS: keys.maxDurationS,
        maxConcurrentRuns: keys.maxConcurrentRuns,
      })
      .from(keys)
      .where(eq(keys.clerkUserId, "user_topup1"))
      .get()
    expect(row).toEqual({ id: expect.any(String), maxRps: 50, maxDurationS: 600, maxConcurrentRuns: 5 })
    expect(await balanceOf(row!.id)).toBe(50)
    const again = await claim()
    expect(again.status).toBe(409)
    expect(await again.text()).toContain("уже добавлено")
    expect((await inviteOf(token))?.usedCount).toBe(1)
  })

  it("двойной клик инвайта: кредиты и use — один раз, один ответ 409", async () => {
    const { send, claim, token } = await setup("double1")
    expect((await send("GET", "/account/plans")).status).toBe(200)
    const statuses = (await Promise.all([claim(), claim()])).map((res) => res.status).sort()
    expect(statuses).toEqual([303, 409])
    const id = (await keyOf("user_double1"))!.id
    expect(await balanceOf(id)).toBe(50)
    expect((await inviteOf(token))?.usedCount).toBe(1)
  })

  it("модель счёта не ответила: 503, ничего не записано; повтор начисляет и тратит use один раз", async () => {
    const { fake, send, claim, token } = await setup("retry1")
    expect((await send("GET", "/account/plans")).status).toBe(200)
    const form = new FormData()
    form.set("invite", token)
    const cookie = await signedIn("retry1", "retry1@example.com")
    const down = await handle(
      new Request(`${ORIGIN}/account/claim`, {
        method: "POST",
        body: form,
        headers: { cookie, origin: ORIGIN, "accept-language": "ru" },
      }),
      env,
      withCreditsDown(fake),
      t0 + 1_000,
      fake.prove,
    )
    expect(down.status).toBe(503)
    expect(await down.text()).toContain("Сервис кредитов не ответил")
    const usedCount = async () => (await inviteOf(token))?.usedCount
    // Use, кредиты и причину пишет одна команда модели: без модели — ничего.
    expect(await usedCount()).toBe(0)
    const id = (await keyOf("user_retry1"))!.id
    expect(await balanceOf(id)).toBe(0)

    expect((await claim()).status).toBe(303)
    expect(await balanceOf(id)).toBe(50)
    expect(await usedCount()).toBe(1)
    expect((await claim()).status).toBe(409)
  })

  it("кредиты инвайта уже в журнале (получен до модели или оператор начислил с этим ref): 409 без траты use", async () => {
    const { fake, send, claim, token } = await setup("ledger1")
    expect((await send("GET", "/account/plans")).status).toBe(200)
    const id = (await keyOf("user_ledger1"))!.id
    const invite = await inviteOf(token)
    const credit = await call(fake, "POST", `/admin/keys/${id}/credit`, {
      token: OPERATOR,
      body: { amount: 50, kind: "grant", ref: `invite:${invite!.id}` },
    })
    expect(credit.body).toMatchObject({ applied: true, balance: 50 })
    expect((await claim()).status).toBe(409)
    expect(
      (await db.select({ usedCount: invites.usedCount }).from(invites).where(eq(invites.id, invite!.id)).get())
        ?.usedCount,
    ).toBe(0)
    // Счёт инвайт уже взял: пределы поднимаются до инвайта, как при повторе после потерянного ответа.
    expect(
      (await db.select({ maxConcurrentRuns: keys.maxConcurrentRuns }).from(keys).where(eq(keys.id, id)).get())
        ?.maxConcurrentRuns,
    ).toBe(5)
  })
})
