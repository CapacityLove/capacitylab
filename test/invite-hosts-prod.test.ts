import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { handle } from "../src/app"
import { sha256Hex } from "../src/http"
import { PLATFORMS, noticeLetter, platformOf } from "../src/hosting"
import { domainTargets } from "../src/guest"
import { eq } from "drizzle-orm"
import { accessKeys, keys, runs } from "../src/db"
import { call, db, fakeLauncher, issueOpenInvite, ORIGIN, signedIn, addAccessKey } from "./helpers"

// openspec invite-hosts-prod: список адресов, проверка хостов «Обновить», окна прода и правило хостинга на странице инвайта.

const t0 = 1_800_000_000_000
const SHOP = "shop.example.com"
const API = "api.example.com"
const LIST = [SHOP, API]
const QUERY = `d=${SHOP}&d=${API}`

async function setup(name: string) {
  const fake = fakeLauncher()
  // Гостевой путь — только у инвайта без почты (выпущенного до #256).
  const { token } = await issueOpenInvite(
    fake,
    { label: name, maxRps: 30, maxDurationS: 60, credits: 50, maxUses: 1 },
    t0,
  )
  const send = async (
    method: string,
    path: string,
    init: { form?: Record<string, string | string[]>; cookie?: string; origin?: string } = {},
  ) => {
    let body: FormData | undefined
    if (init.form !== undefined) {
      body = new FormData()
      for (const [k, v] of Object.entries(init.form))
        for (const item of Array.isArray(v) ? v : [v]) body.append(k, item)
    }
    const headers: Record<string, string> = { accept: "text/html", "accept-language": "ru" }
    if (init.cookie !== undefined) headers.cookie = init.cookie
    if (method === "POST") headers.origin = init.origin ?? ORIGIN
    const res = await handle(
      new Request(`${ORIGIN}${path}`, { method, body, headers, redirect: "manual" }),
      env,
      fake,
      t0 + 1_000,
      fake.prove,
    )
    return { status: res.status, headers: res.headers, body: await res.text() }
  }
  const check = (d: string | string[], cookie?: string) =>
    send("POST", `/i/${token}/check`, { form: { d }, ...(cookie === undefined ? {} : { cookie }) })
  const begin = async (d: string | string[] = LIST) => {
    const first = await check(d)
    expect(first.status).toBe(303)
    const cookie = (first.headers.get("set-cookie") ?? "").split("; ")[0]!
    const secret = await sha256Hex(cookie.slice("capacitylab_guest=".length))
    const guest = (await db
      .select({ id: keys.id })
      .from(accessKeys)
      .innerJoin(keys, eq(keys.id, accessKeys.keyId))
      .where(eq(accessKeys.keyHash, secret))
      .get())!
    return { cookie, guestId: guest.id, location: first.headers.get("location")! }
  }
  return { fake, token, send, check, begin }
}

describe("список доменов", () => {
  it("домен на строку без схемы; вставленный адрес обрезается до хоста; повтор и пустые строки пропускаются; не больше 10", () => {
    const parsed = domainTargets([
      SHOP,
      "",
      " https://shop.example.com/cart ",
      "http://api.example.com/v1/health",
      "Api.Example.com:8443",
    ])
    expect(Array.isArray(parsed) && parsed.map((url) => url.href)).toEqual([
      "https://shop.example.com/",
      "https://api.example.com/",
      "https://api.example.com:8443/",
    ])
    expect(domainTargets([SHOP, "shop"])).toEqual({ problem: "invalid", line: 2 })
    expect(domainTargets(["user:pw@shop.example.com"])).toEqual({ problem: "credentials", line: 1 })
    expect(domainTargets(["", " "])).toEqual({ problem: "missing", line: 1 })
    expect(domainTargets(Array.from({ length: 11 }, (_, n) => `h${n}.example.com`))).toEqual({
      problem: "too_many",
      line: 11,
    })
  })

  it("плохой список — 400 с причиной и без счёта", async () => {
    const { check } = await setup("hosts1")
    const res = await check([SHOP, "localhost"])
    expect(res.status).toBe(400)
    expect(res.body).toContain("Нужен домен вида shop.example.com, строка 2")
    expect(res.headers.get("set-cookie")).toBeNull()
  })

  it("«+» добавляет пустую строку: без счёта и без проверок; Enter отправляет основную кнопку, а не «+»", async () => {
    const { fake, send, token } = await setup("hosts1b")
    const res = await send("POST", `/i/${token}/check`, { form: { d: SHOP, add: "1" } })
    expect(res.status).toBe(200)
    expect(res.headers.get("set-cookie")).toBeNull()
    expect(fake.state.web.fetched).toEqual([])
    expect(res.body.match(/name="d" aria-label/g)).toHaveLength(2)
    expect(res.body).toContain(`value="${SHOP}"`)
    // Основная кнопка — первая кнопка отправки формы: её жмёт Enter.
    const form = res.body.slice(res.body.indexOf(`action="/i/${token}/check"`))
    expect(form.indexOf('class="invite-submit"')).toBeLessThan(form.indexOf('name="add"'))
  })
})

describe("«Обновить»", () => {
  it("«Продолжить» без гостя создаёт счёт и ничего не проверяет; «Обновить» проверяет каждый хост", async () => {
    const { fake, token, send, check, begin } = await setup("hosts2")
    const { cookie, guestId, location } = await begin()
    expect(location).toBe(`/i/${token}?${QUERY}`)
    expect(fake.state.web.fetched).toEqual([])

    const before = await send("GET", location, { cookie })
    // Один список: у каждой строки домена — статус, Smoke той же формой и «Прод»; отдельной таблицы нет.
    expect(before.body).toContain('value="shop.example.com"/><span class="invite-state muted">')
    expect(before.body).toContain(`formaction="/i/${token}/smoke" name="host" value="api.example.com"`)
    expect(before.body).not.toContain("<table")
    expect(before.body).toContain("Не проверен")
    expect(before.body).toContain("Обновить</button>")

    fake.state.web.files.set(
      "https://shop.example.com/.well-known/capacitylab-verify.txt",
      `capacitylab-verify=${guestId}\n`,
    )
    const after = await check(LIST, cookie)
    expect(after.status).toBe(200)
    expect(after.body).toContain("Подтверждён файлом")
    expect(after.body).toContain("Не подтверждён")
    expect(after.body).toContain(
      "Файл: the file answered HTTP 404. DNS: no TXT record _capacitylab-verify.api.example.com.",
    )
    // Ничего не запущено и не списано: проверка — не прогон.
    expect(await db.select().from(runs).where(eq(runs.keyId, guestId)).all()).toEqual([])
  })

  it("чужой Origin — 403", async () => {
    const { send, token } = await setup("hosts3")
    expect(
      (await send("POST", `/i/${token}/check`, { form: { d: LIST }, origin: "https://evil.example" })).status,
    ).toBe(403)
  })
})

describe("окна прода", () => {
  it("гость сохраняет окна хоста — те же, что PUT /me/windows; пустые строки снимают их", async () => {
    const { send, token, begin } = await setup("hosts4")
    const { cookie, guestId } = await begin()
    const saved = await send("POST", `/i/${token}/windows`, {
      cookie,
      form: {
        d: LIST,
        host: "shop.example.com",
        tz: "Europe/Moscow",
        days: ["mon-fri", ""],
        from: ["01:00", ""],
        to: ["05:00", ""],
      },
    })
    expect(saved.status).toBe(303)
    expect(saved.headers.get("location")).toBe(`/i/${token}?${QUERY}`)
    const page = await send("GET", saved.headers.get("location")!, { cookie })
    expect(page.body).toContain("mon,tue,wed,thu,fri 01:00–05:00 · Europe/Moscow")
    expect(page.body).toContain('value="Europe/Moscow"')

    const bad = await send("POST", `/i/${token}/windows`, {
      cookie,
      form: { d: LIST, host: "shop.example.com", tz: "Mars/Base", days: "daily", from: "01:00", to: "05:00" },
    })
    expect(bad.status).toBe(400)
    expect(bad.body).toContain("Unknown time zone")

    const cleared = await send("POST", `/i/${token}/windows`, {
      cookie,
      form: { d: LIST, host: "shop.example.com", tz: "UTC", days: "", from: "", to: "" },
    })
    expect(cleared.status).toBe(303)
    expect((await send("GET", cleared.headers.get("location")!, { cookie })).body).not.toContain("01:00–05:00")
    expect(guestId).toMatch(/^k_/)
  })

  it("окна гостя остаются за счётом после входа: GET /me их видит, строка подтверждения та же", async () => {
    const { fake, send, token, begin } = await setup("hosts8")
    const { cookie, guestId } = await begin(SHOP)
    await send("POST", `/i/${token}/windows`, {
      cookie,
      form: { d: SHOP, host: "shop.example.com", tz: "UTC", days: "sat,sun", from: "00:00", to: "24:00" },
    })
    const session = await signedIn("hosts8", "hosts8@example.com")
    expect((await send("GET", "/account/plans", { cookie: `${session}; ${cookie}` })).status).toBe(200)
    const [own] = await db.select({ id: keys.id }).from(keys).where(eq(keys.clerkUserId, "user_hosts8"))
    const { secret } = await addAccessKey(own!.id, ["runs:read", "settings:write"])
    const me = await call(fake, "GET", "/me", { now: t0, token: secret })
    expect(me.body.key_id).toBe(guestId)
    expect(me.body.windows).toMatchObject([
      { host: "shop.example.com", tz: "UTC", windows: [{ days: "sun,sat", from: "00:00", to: "24:00" }] },
    ])
  })

  it("без гостя — 403 и ничего не сохранено", async () => {
    const { send, token } = await setup("hosts5")
    const res = await send("POST", `/i/${token}/windows`, {
      form: { d: LIST, host: "shop.example.com", tz: "UTC", days: "daily", from: "01:00", to: "05:00" },
    })
    expect(res.status).toBe(403)
  })
})

describe("хостинг и письмо", () => {
  it("по заголовку ответа узнаём Vercel: правило со ссылкой и черновик письма", async () => {
    const { fake, check, begin } = await setup("hosts6")
    const { cookie } = await begin(SHOP)
    fake.state.web.served.set("https://shop.example.com", { "x-vercel-id": "fra1::abc", server: "Vercel" })
    const page = (await check(SHOP, cookie)).body
    expect(page).toContain("<p><strong>Vercel</strong></p>")
    expect(page).toContain("только на тарифе Enterprise")
    expect(page).toContain(
      'href="https://vercel.com/kb/guide/what-s-vercel-s-policy-regarding-load-testing-deployments"',
    )
    expect(page).toContain("<summary>Письмо хостингу</summary>")
    expect(page).toContain("We plan a load test of our own application shop.example.com")
    expect(page).toContain('popovertarget="prod-0"')
    expect(page).not.toContain("<script")
  })

  it("без признаков — общий совет и русский черновик; до проверки — таблица платформ", async () => {
    const { send, check, begin } = await setup("hosts7")
    const { cookie, location } = await begin(SHOP)
    const before = (await send("GET", location, { cookie })).body
    expect(before).toContain("<summary>Правила хостингов</summary>")
    for (const platform of PLATFORMS) expect(before).toContain(`<strong>${platform.name}</strong>`)
    const after = (await check(SHOP, cookie)).body
    expect(after).toContain("Хостинг не определён")
    expect(after).toContain("Планируем нагрузочное тестирование своего приложения shop.example.com")
  })

  it("*.fly.dev — Fly.io, хотя отвечает прокси Cloudflare", async () => {
    const { fake, check, begin } = await setup("hosts9")
    const { cookie } = await begin("shop.fly.dev")
    fake.state.web.served.set("https://shop.fly.dev", { "cf-ray": "abc-FRA", server: "cloudflare" })
    const page = (await check("shop.fly.dev", cookie)).body
    expect(page).toContain("<p><strong>Fly.io</strong></p>")
    expect(page).not.toContain("<strong>Cloudflare</strong>")
  })

  it("у каждой платформы — источник и дата проверки; Cloudflare письма не просит", () => {
    for (const platform of PLATFORMS) {
      expect(platform.source).toMatch(/^https:\/\//)
      expect(platform.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    }
    expect(platformOf("shop.example.com", { "cf-ray": "abc-FRA" })?.id).toBe("cloudflare")
    expect(platformOf("shop.example.com", { server: "nginx" })).toBeUndefined()
    expect(noticeLetter(undefined, { host: "a.example", windows: ["mon-fri 01:00-05:00"], tz: "UTC" }, "en")).toContain(
      "When: mon-fri 01:00-05:00 (UTC)",
    )
  })
})
