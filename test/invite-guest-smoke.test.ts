import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { handle } from "../src/app"
import { sha256Hex } from "../src/http"
import { InviteKey } from "../shared/credits"
import { count, eq } from "drizzle-orm"
import { accessKeys, keys, runs } from "../src/db"
import { balanceOf, call, db, fakeLauncher, issueOpenInvite, ORIGIN, summary, signedIn } from "./helpers"

// openspec invite-guest-smoke: адрес на странице инвайта без входа — гостевой счёт, строка подтверждения, smoke на его счёт.

const t0 = 1_800_000_000_000
const SITE = "shop.example.com"
const PROOF_URL = "https://shop.example.com/.well-known/capacitylab-verify.txt"

async function setup(name: string, maxUses = 1) {
  const fake = fakeLauncher()
  // Гостевой путь — только у инвайта без почты (выпущенного до #256).
  const { token } = await issueOpenInvite(fake, { label: name, maxRps: 30, maxDurationS: 60, credits: 50, maxUses }, t0)
  const send = async (
    method: string,
    path: string,
    init: { form?: Record<string, string>; cookie?: string; origin?: string; now?: number } = {},
  ) => {
    let body: FormData | undefined
    if (init.form !== undefined) {
      body = new FormData()
      for (const [k, v] of Object.entries(init.form)) body.set(k, v)
    }
    const headers: Record<string, string> = { accept: "text/html", "accept-language": "ru" }
    if (init.cookie !== undefined) headers.cookie = init.cookie
    if (method === "POST") headers.origin = init.origin ?? ORIGIN
    const res = await handle(
      new Request(`${ORIGIN}${path}`, { method, body, headers, redirect: "manual" }),
      env,
      fake,
      init.now ?? t0 + 1_000,
      fake.prove,
    )
    return { status: res.status, headers: res.headers, body: await res.text() }
  }
  const page = (cookie?: string) => send("GET", `/i/${token}`, cookie === undefined ? {} : { cookie })
  const smoke = (url: string, cookie?: string, origin?: string) =>
    send("POST", `/i/${token}/smoke`, {
      form: { host: url, d: url },
      ...(cookie === undefined ? {} : { cookie }),
      ...(origin === undefined ? {} : { origin }),
    })
  return { fake, token, send, page, smoke }
}

const guestCookieOf = (headers: Headers): string => {
  const [pair, ...attributes] = (headers.get("set-cookie") ?? "").split("; ")
  expect(pair).toMatch(/^capacitylab_guest=cl_[A-Za-z0-9_-]+$/)
  expect(attributes.sort()).toEqual(["HttpOnly", "Max-Age=2592000", "Path=/", "SameSite=Lax", "Secure"])
  return pair!
}

/** Счёт гостя по секрету из его cookie: в D1 лежит только хэш секрета. */
const secretHashOf = (cookie: string) => sha256Hex(cookie.slice("capacitylab_guest=".length))
const guestOf = async (cookie: string) =>
  db
    .select({
      id: keys.id,
      user_id: keys.clerkUserId,
      email: keys.email,
      label: keys.label,
      max_rps: keys.maxRps,
      max_duration_s: keys.maxDurationS,
    })
    .from(accessKeys)
    .innerJoin(keys, eq(keys.id, accessKeys.keyId))
    .where(eq(accessKeys.keyHash, await secretHashOf(cookie)))
    .get()
const accessOf = async (cookie: string) =>
  db
    .select({ scopes: accessKeys.scopes, is_main: accessKeys.isMain, revoked_at: accessKeys.revokedAt })
    .from(accessKeys)
    .where(eq(accessKeys.keyHash, await secretHashOf(cookie)))
    .get()
const runCount = async (keyId: string) =>
  (await db.select({ n: count() }).from(runs).where(eq(runs.keyId, keyId)).get())!.n
const keyOfUser = (userId: string) =>
  db.select({ id: keys.id, email: keys.email }).from(keys).where(eq(keys.clerkUserId, userId)).get()

describe("страница инвайта без входа", () => {
  it("адрес и «Продолжить», без скриптов; форма входа для тех, у кого счёт уже есть", async () => {
    const { page, token } = await setup("guest1")
    const res = await page()
    expect(res.status).toBe(200)
    expect(res.headers.get("content-security-policy")).toContain("script-src 'none'")
    expect(res.headers.get("content-security-policy")).toContain("form-action 'self'")
    expect(res.body).not.toContain("<script")
    // Дизайн-система кабинета, своих стилей нет.
    expect(res.body).toContain('<link rel="stylesheet" href="/ui.css"/>')
    expect(res.body).not.toContain("<style")
    expect(res.headers.get("content-security-policy")).toContain("style-src 'self'")
    expect(res.body).toContain(`<form method="post" action="/i/${token}/check" class="invite-form">`)
    expect(res.body).toContain(">Продолжить<svg")
    expect(res.body).not.toContain("capacitylab-verify=")
    expect(res.body).toContain('<form method="post" action="/account/claim"')
    expect(res.body).toContain("50 кредитов")
  })

  it("плохой домен — 400 с причиной и без счёта; чужой Origin — 403", async () => {
    const { fake, smoke, token } = await setup("guest2")
    const plain = await smoke("shop")
    expect(plain.status).toBe(400)
    expect(plain.body).toContain("Нужен домен вида shop.example.com")
    expect(plain.headers.get("set-cookie")).toBeNull()
    expect((await smoke("https://user:pw@shop.example.com/")).body).toContain("Уберите логин и пароль")
    expect((await smoke(SITE, undefined, "https://evil.example")).status).toBe(403)
    // Инвайт не тронут: счёта под него не создавалось.
    expect((await fake.credits.inviteCard({ key: InviteKey.make(await sha256Hex(token)) }))?.used).toBe(0)
  })

  it("гость: счёт с кредитами инвайта, строка, отказ без строки, smoke после неё, итог на странице", async () => {
    const { fake, page, smoke, send: sendAs, token } = await setup("guest3")
    // «Продолжить»: счёт без пользователя с пределами и кредитами инвайта, секрет — только в cookie.
    const first = await smoke(SITE)
    expect(first.status).toBe(303)
    expect(first.headers.get("location")).toBe(`/i/${token}?d=${SITE}`)
    const cookie = guestCookieOf(first.headers)
    const guest = (await guestOf(cookie))!
    expect(guest).toMatchObject({
      user_id: null,
      email: null,
      label: "guest 2027-01-15",
      max_rps: 30,
      max_duration_s: 60,
    })
    expect(await balanceOf(guest.id)).toBe(50)
    // В cookie — не ключ main, а отдельный ключ доступа только на запуск прогонов.
    expect(await accessOf(cookie)).toMatchObject({ scopes: '["runs:write"]', is_main: false, revoked_at: null })
    expect(first.body).not.toContain("cl_")
    expect(fake.state.web.fetched).toEqual([])

    const withLine = (await sendAs("GET", `/i/${token}?d=${SITE}`, { cookie })).body
    expect(withLine).toContain(`<code>capacitylab-verify=${guest.id}</code>`)
    expect(withLine).toContain(`Файл ${PROOF_URL} или TXT _capacitylab-verify.shop.example.com`)
    expect(withLine).toContain(">Smoke</button>")
    expect(withLine).toContain(
      `name="d" aria-label="Домены 1" placeholder="shop.example.com" autocomplete="off" spellcheck="false" maxlength="253" value="${SITE}"`,
    )

    // Строки нет: прогона нет, кредиты те же, страница говорит, что ответили файл и DNS.
    const refused = await smoke(SITE, cookie)
    expect(refused.status).toBe(403)
    expect(refused.body).toContain("Не подтверждён")
    expect(refused.body).toContain(
      "Файл: the file answered HTTP 404. DNS: no TXT record _capacitylab-verify.shop.example.com.",
    )
    expect(await runCount(guest.id)).toBe(0)
    expect(await balanceOf(guest.id)).toBe(50)

    // Строка опубликована: smoke одного GET на счёт гостя, тем же путём, что POST /runs.
    fake.state.web.files.set(PROOF_URL, `capacitylab-verify=${guest.id}\n`)
    const launched = await smoke(SITE, cookie)
    expect(launched.status).toBe(303)
    expect(launched.headers.get("set-cookie")).toBeNull()
    expect(fake.state.started).toHaveLength(1)
    const job = fake.state.started[0]!
    expect(await balanceOf(guest.id)).toBe(49)
    const running = await page(cookie)
    expect(running.body).toContain('<meta http-equiv="refresh" content="3"/>')
    expect(running.body).toContain("Smoke shop.example.com идёт")
    // Итог проверки, с которой smoke запустился, переадресация не теряет; хостинг по нему не известен.
    const landed = (await sendAs("GET", launched.headers.get("location")!, { cookie })).body
    expect(landed).toContain("Подтверждён файлом")
    expect(landed).not.toContain("Не проверен")
    expect(landed).not.toContain("Хостинг не определён")

    // План — smoke: одна итерация одного GET по введённому пути.
    const plan = (await call(fake, "GET", `/runs/${job.runId}/job`, { token: job.runToken })).body.plan
    expect(plan.targets).toEqual({ target: "https://shop.example.com" })
    expect(plan.operations).toMatchObject([{ method: "GET", path: "/" }])
    expect(plan.workflows).toMatchObject([{ arrivals: { kind: "once" } }])

    expect(
      (
        await call(fake, "PUT", `/runs/${job.runId}/result`, {
          token: job.runToken,
          body: { ...summary, requests: 1, failed_rate: 0, statuses: { "2xx": 1 } },
        })
      ).status,
    ).toBeLessThan(300)
    const done = await page(cookie)
    expect(done.body).not.toContain("http-equiv")
    expect(done.body).toContain("Smoke shop.example.com: 2xx за 38 мс")
  })

  it("инвайт кончился: без cookie — 404, гость свою страницу видит, гость другого инвайта — нет", async () => {
    const { page, smoke } = await setup("guest4")
    const cookie = guestCookieOf((await smoke(SITE)).headers)
    expect((await page()).status).toBe(404)
    expect((await page(cookie)).status).toBe(200)
    // Второй браузер не берёт кончившийся инвайт: счёта не появляется.
    expect((await smoke(SITE)).status).toBe(404)
    // Гость чужого инвайта кончившуюся ссылку не открывает и smoke по ней не запускает.
    const other = await setup("guest4b")
    const otherCookie = guestCookieOf((await other.smoke(SITE)).headers)
    expect((await page(otherCookie)).status).toBe(404)
    expect((await smoke(SITE, otherCookie)).status).toBe(404)
  })
})

describe("вход гостя", () => {
  it("без своего счёта: гостевой счёт со smoke и кредитами становится его; страница его гостем больше не считает", async () => {
    const { smoke, send: sendAs, token } = await setup("guest5", 2)
    const cookie = guestCookieOf((await smoke(SITE)).headers)
    const guest = (await guestOf(cookie))!
    const session = await signedIn("guest5", "guest5@example.com")
    const cabinet = await sendAs("GET", "/account/plans", { cookie: `${session}; ${cookie}` })
    expect(cabinet.status).toBe(200)
    // Счёт не новый: ключ main не показывается, его секрет так и остался только в cookie.
    expect(cabinet.body).not.toMatch(/CAPACITYLAB_KEY=cl_[A-Za-z0-9_-]{8}/)
    const bound = await keyOfUser("user_guest5")
    expect(bound).toEqual({ id: guest.id, email: "guest5@example.com" })
    expect(await balanceOf(guest.id)).toBe(50)
    // Ключ гостя отозван: cookie больше ничего не запускает, страница его гостем не считает.
    expect((await accessOf(cookie))?.revoked_at).toEqual(expect.any(Number))
    const after = await sendAs("GET", `/i/${token}`, { cookie })
    expect(after.body).not.toContain("capacitylab-verify=")
  })

  it("со своим счётом: гость не привязывается, у пользователя прежний счёт", async () => {
    const { smoke, send: sendAs } = await setup("guest6", 2)
    const session = await signedIn("guest6", "guest6@example.com")
    expect((await sendAs("GET", "/account/plans", { cookie: session })).status).toBe(200)
    const own = await keyOfUser("user_guest6")
    const cookie = guestCookieOf((await smoke(SITE)).headers)
    const guest = (await guestOf(cookie))!
    expect((await sendAs("GET", "/account/plans", { cookie: `${session}; ${cookie}` })).status).toBe(200)
    expect(await keyOfUser("user_guest6")).toEqual(own)
    expect(await guestOf(cookie)).toMatchObject({ id: guest.id, user_id: null })
  })
})
