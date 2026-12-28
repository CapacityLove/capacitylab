// Атаки на вход: чужой счёт, перебор кода, поток писем, утечка в логи.
import { env } from "cloudflare:workers"
import { and, eq, like } from "drizzle-orm"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { handle } from "../src/app"
import { authAccounts, authCodeLimits, authSessions, authUsers, authVerifications, keys } from "../src/db"
import { authOf, SESSION_COOKIE } from "../src/sign-in/auth"
import { ipBucket } from "../src/sign-in/limits"
import { returnPathOf } from "../src/sign-in/person"
import { sweepSignIn } from "../src/sign-in/users"
import {
  call,
  db,
  fakeLauncher,
  issueKey,
  linkUser,
  OPERATOR,
  ORIGIN,
  person,
  signedIn,
  withCreditsDown,
} from "./helpers"

const DAY = 24 * 3_600_000
/** Свои сутки у каждого теста: счётчики кодов в D1 общие на файл. */
let day = Math.floor(Date.now() / DAY) * DAY
let ipSeed = 0
beforeEach(() => {
  day += DAY
})

type Letter = { to: string; text: string; subject: string }
/** Cookie «код запрошен здесь» последнего запроса кода на почту. */
const askedFor = new Map<string, string>()
const plain = (email: string) => email.trim().toLowerCase()

type Send = { method?: string; form?: Record<string, string>; cookie?: string; origin?: string | null; ip?: string }

function browser(over: Partial<Env> = {}, fake = fakeLauncher()) {
  const letters: Letter[] = []
  const site = {
    ...env,
    EMAIL: { send: async (letter: Letter) => void letters.push(letter) },
    ...over,
  } as unknown as Env
  const send = (path: string, { method, form, cookie, origin = ORIGIN, ip }: Send = {}) => {
    const post = method ?? (form === undefined ? "GET" : "POST")
    const body = new FormData()
    for (const [name, value] of Object.entries(form ?? {})) body.set(name, value)
    return handle(
      new Request(`${ORIGIN}${path}`, {
        method: post,
        ...(form === undefined ? {} : { body }),
        redirect: "manual",
        headers: {
          "accept-language": "en",
          // Без своего адреса каждый запрос — с нового: предел app.ts по IP проверяет rules.test.ts.
          "cf-connecting-ip": ip ?? `10.${ipSeed >> 16}.${(ipSeed >> 8) & 255}.${ipSeed++ & 255}`,
          ...(cookie === undefined ? {} : { cookie }),
          ...(post === "POST" && origin !== null ? { origin } : {}),
        },
      }),
      site,
      fake,
      day,
      fake.prove,
    )
  }
  const ask = async (email: string, ip?: string) => {
    const answer = await send("/sign-in/code", { form: { email }, ...(ip ? { ip } : {}) })
    const asked = answer.headers.get("set-cookie")?.split(";")[0]
    if (asked !== undefined) askedFor.set(plain(email), asked)
    return answer
  }
  const lastCode = () => /\b\d{8}\b/.exec(letters.at(-1)!.text)![0]
  const verify = (email: string, code: string, cookie?: string) =>
    send("/sign-in/verify", {
      form: { email, code },
      cookie: [askedFor.get(plain(email)), cookie].filter((part) => part !== undefined).join("; "),
    })
  return { site, fake, letters, send, ask, lastCode, verify }
}

const sessionIn = (response: Response): string | undefined =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0]!)
    .find((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`) && cookie.length > SESSION_COOKIE.length + 1)

const userByEmail = (email: string) => db.select().from(authUsers).where(eq(authUsers.email, email)).get()
const usersLike = (pattern: string) => db.select().from(authUsers).where(like(authUsers.email, pattern))
const wrongCodes = (right: string, count: number) =>
  Array.from({ length: count }, (_, n) => String((Number(right) + n + 1) % 100_000_000).padStart(8, "0"))

/** Всё, что вход написал в консоль. */
const logged = () => {
  const lines: string[] = []
  for (const method of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, method).mockImplementation(
      (...args) => void lines.push(args.map((a) => String(a?.stack ?? a)).join(" ")),
    )
  return lines
}

/** D1, где падают запросы, чей текст подходит под `broken`. Ошибка, как настоящая, несёт параметры запроса. */
const failing = (broken: RegExp): D1Database =>
  new Proxy(env.DB, {
    get: (target, name) => {
      if (name === "prepare")
        return (query: string) => {
          if (!broken.test(query)) return target.prepare(query)
          const fail = (...params: ReadonlyArray<unknown>) => {
            throw new Error(`D1_ERROR: ${query} params: ${params.join()} secret@example.com`)
          }
          return { bind: fail, run: fail, all: fail, raw: fail, first: fail }
        }
      const value = Reflect.get(target, name) as unknown
      return typeof value === "function" ? value.bind(target) : value
    },
  })

afterEach(() => vi.restoreAllMocks())

describe("код на почту", () => {
  it("верный код входит один раз; письмо без ссылок, код только в нём", async () => {
    const b = browser()
    const asked = await b.ask(" Code1@Example.com ")
    expect(asked.status).toBe(200)
    expect(b.letters).toHaveLength(1)
    expect(b.letters[0]!.to).toBe("code1@example.com")
    expect(b.letters[0]!.text).not.toMatch(/https?:/)
    const code = b.lastCode()
    expect(await asked.text()).not.toContain(code)
    const stored = await db
      .select()
      .from(authVerifications)
      .where(like(authVerifications.identifier, "%code1@example.com"))
    expect(stored).toHaveLength(1)
    expect(stored[0]!.value).not.toContain(code)

    const entered = await b.verify("code1@example.com", `${code.slice(0, 4)} ${code.slice(4)}`)
    expect([entered.status, entered.headers.get("location")]).toEqual([303, "/account"])
    const cookie = sessionIn(entered)!
    expect((await b.send("/account/plans", { cookie })).status).toBe(200)
    const user = (await userByEmail("code1@example.com"))!
    expect(user).toMatchObject({ emailVerified: true, name: "", image: null })
    expect(user.id).toMatch(/^user_[0-9a-f]{32}$/)
    const [session] = await db.select().from(authSessions).where(eq(authSessions.userId, user.id))
    expect([session!.ipAddress, session!.userAgent]).toEqual([null, null])

    const again = await b.verify("code1@example.com", code)
    expect([again.status, sessionIn(again)]).toEqual([400, undefined])
  })

  it("прежний человек входит в прежний счёт, а не в новый", async () => {
    const b = browser()
    const { key_id } = await issueKey(b.fake)
    await linkUser(b.fake, key_id, "user_formerone")
    await b.ask("formerone@example.com")
    const cookie = sessionIn(await b.verify("formerone@example.com", b.lastCode()))!
    const plans = await (await b.send("/account/plans", { cookie })).text()
    expect(plans).not.toMatch(/CAPACITYLAB_KEY=cl_/)
    expect(await usersLike("formerone@%")).toHaveLength(1)
    expect(await db.select({ id: keys.id }).from(keys).where(eq(keys.clerkUserId, "user_formerone"))).toEqual([
      { id: key_id },
    ])
  })

  it("после трёх неверных кодов верный не подходит", async () => {
    const b = browser()
    await b.ask("tries@example.com")
    const code = b.lastCode()
    for (const wrong of wrongCodes(code, 3)) expect((await b.verify("tries@example.com", wrong)).status).toBe(400)
    const late = await b.verify("tries@example.com", code)
    expect([late.status, sessionIn(late)]).toEqual([400, undefined])
    expect(await userByEmail("tries@example.com")).toBeUndefined()
  })

  it("чужой браузер не сжигает код: без cookie запроса, с чужой и с истёкшей попытка не считается", async () => {
    const b = browser()
    await b.ask("burned@example.com")
    const code = b.lastCode()
    await b.ask("attacker@example.com")
    const own = askedFor.get("burned@example.com")!
    const forged = own.replace(/=\d+\./, `=${day + DAY}.`)
    for (const cookie of [undefined, askedFor.get("attacker@example.com")!, forged])
      for (const wrong of wrongCodes(code, 3))
        expect(
          (
            await b.send("/sign-in/verify", {
              form: { email: "burned@example.com", code: wrong },
              ...(cookie ? { cookie } : {}),
            })
          ).status,
        ).toBe(400)
    day += 11 * 60_000
    expect(sessionIn(await b.verify("burned@example.com", code))).toBeUndefined()
    day -= 11 * 60_000
    expect(sessionIn(await b.verify("burned@example.com", code))).toBeDefined()
  })

  it("40 параллельных неверных — ни одного входа; 20 параллельных верных — один", async () => {
    const b = browser()
    await b.ask("many@example.com")
    const wrong = await Promise.all(wrongCodes(b.lastCode(), 40).map((code) => b.verify("many@example.com", code)))
    expect(wrong.filter((answer) => sessionIn(answer) !== undefined)).toEqual([])
    await b.ask("many@example.com")
    const code = b.lastCode()
    const right = await Promise.all(Array.from({ length: 20 }, () => b.verify("many@example.com", code)))
    expect(right.filter((answer) => sessionIn(answer) !== undefined)).toHaveLength(1)
    const user = (await userByEmail("many@example.com"))!
    expect(await db.select().from(authSessions).where(eq(authSessions.userId, user.id))).toHaveLength(1)
  })

  it("чужая почта и истёкший код не входят", async () => {
    const b = browser()
    await b.ask("mine@example.com")
    const code = b.lastCode()
    await person("user_victimone", "victim@example.com")
    await b.ask("victim@example.com")
    expect(sessionIn(await b.verify("victim@example.com", code))).toBeUndefined()
    await db
      .update(authVerifications)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(like(authVerifications.identifier, "%mine@example.com"))
    expect(sessionIn(await b.verify("mine@example.com", code))).toBeUndefined()
  })

  it("не один адрес — 400 без письма и без счётчика", async () => {
    const b = browser()
    for (const email of ["a@x.com,b@evil.com", "a@x.com\nbcc: b@evil.com", "nobody", ""]) {
      expect((await b.ask(email)).status, JSON.stringify(email)).toBe(400)
      expect((await b.verify(email, "12345678")).status).toBe(400)
    }
    expect(b.letters).toEqual([])
    expect(await db.select().from(authCodeLimits).where(eq(authCodeLimits.windowStart, day))).toEqual([])
  })
})

describe("пределы кодов", () => {
  it("регистр и пробелы — один счётчик: шестой код за час не уходит, в следующий час уходит", async () => {
    const b = browser()
    for (const email of ["five@x.com", "FIVE@x.com", " five@x.com", "Five@X.com", "five@x.com "])
      expect((await b.ask(email)).status).toBe(200)
    expect((await b.ask("five@x.com")).status).toBe(429)
    expect(b.letters).toHaveLength(5)
    day += 3_600_000
    expect((await b.ask("five@x.com")).status).toBe(200)
    day -= 3_600_000
  })

  it("10 параллельных запросов — одна живая строка кода", async () => {
    const b = browser()
    await Promise.all(Array.from({ length: 10 }, () => b.ask("rows@example.com")))
    expect(b.letters.length).toBeLessThanOrEqual(5)
    expect(
      await db.select().from(authVerifications).where(like(authVerifications.identifier, "%rows@example.com")),
    ).toHaveLength(1)
  })

  it("21-й код с одного IP не уходит, и поток с него не тратит предел сервиса", async () => {
    const b = browser()
    const statuses: number[] = []
    // /64 одного человека: разные адреса внутри неё — один счётчик (а предел app.ts видит разные).
    for (let n = 0; n < 60; n++)
      statuses.push((await b.ask(`ip${n}@example.com`, `2001:db8:1:2::${(n + 1).toString(16)}`)).status)
    expect(statuses.slice(0, 20).every((status) => status === 200)).toBe(true)
    expect(statuses.slice(20).every((status) => status === 429)).toBe(true)
    expect(b.letters).toHaveLength(20)
    const [service] = await db
      .select()
      .from(authCodeLimits)
      .where(and(eq(authCodeLimits.key, "all"), eq(authCodeLimits.windowStart, day)))
    expect(service!.count).toBe(20)
    // Предел app.ts по IP закрывает поток с одного адреса раньше.
    const flood = await Promise.all(
      Array.from({ length: 60 }, (_, n) => b.ask(`flood${n}@example.com`, "198.51.100.9")),
    )
    expect(flood.filter((answer) => answer.status === 200).length).toBeLessThanOrEqual(20)
  })

  it("181-й код на сервис — 503 и событие в логе; письма нет", async () => {
    const b = browser()
    await db.insert(authCodeLimits).values({ key: "all", windowStart: day, count: 180 })
    const lines = logged()
    expect((await b.ask("last@example.com")).status).toBe(503)
    expect(b.letters).toEqual([])
    expect(lines.join("\n")).toContain("sign_in_codes_exhausted")
  })

  it("IPv6 считается сетью /64 в любой записи", () => {
    expect(ipBucket("203.0.113.7")).toBe("203.0.113.7")
    for (const ip of ["2001:db8::1", "2001:0DB8:0:0:ffff::", "2001:db8:0:0:1:2:3:4"])
      expect(ipBucket(ip)).toBe("2001:db8:0:0")
    expect(ipBucket("2001:db8:0:1::1")).toBe("2001:db8:0:1")
    expect(ipBucket("::1")).toBe("0:0:0:0")
  })
})

type Profile = { sub: string; email: string; email_verified?: boolean; hd?: string }
const b64 = (value: unknown) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")

/** Google отвечает этим профилем. Подпись id_token библиотека при обмене кода по TLS не проверяет. */
const googleSays = (profile: Profile) => {
  const now = Math.floor(Date.now() / 1000)
  const claims = {
    iss: "https://accounts.google.com",
    aud: env.GOOGLE_CLIENT_ID,
    iat: now,
    exp: now + 3600,
    email_verified: true,
    name: "Имя Из Google",
    picture: "https://lh3.googleusercontent.com/a/x",
    ...profile,
  }
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input)
    if (!url.startsWith("https://oauth2.googleapis.com/token"))
      throw new Error(`unexpected fetch: ${new URL(url).origin}`)
    return Response.json({
      access_token: "google-access",
      refresh_token: "google-refresh",
      id_token: `${b64({ alg: "RS256", kid: "k" })}.${b64(claims)}.c2ln`,
      token_type: "Bearer",
      expires_in: 3600,
      scope: "openid email profile",
    })
  })
}

const begin = async (b: ReturnType<typeof browser>) => {
  const started = await b.send("/sign-in/google", { form: {} })
  expect(started.status).toBe(303)
  const url = new URL(started.headers.get("location")!)
  expect([url.origin, url.searchParams.get("prompt")]).toEqual(["https://accounts.google.com", "select_account"])
  expect(url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback/google`)
  const cookies = started.headers.getSetCookie()
  // Cookie живёт столько же, сколько строка state: вход с 2FA в Google успевает.
  expect(cookies.join()).toContain("Max-Age=600")
  return { state: url.searchParams.get("state")!, cookies, cookie: cookies.map((c) => c.split(";")[0]).join("; ") }
}

const google = async (b: ReturnType<typeof browser>, profile: Profile) => {
  googleSays(profile)
  const { state, cookie } = await begin(b)
  return b.send(`/api/auth/callback/google?code=ok&state=${encodeURIComponent(state)}`, { cookie })
}

describe("Google", () => {
  it("новый человек с Gmail: один пользователь без имени и картинки, токены Google не сохранены; второй вход — тот же", async () => {
    const b = browser()
    const first = await google(b, { sub: "g-new-1", email: "New1@gmail.com" })
    expect([first.status, first.headers.get("location")]).toEqual([303, "/sign-in"])
    const cookie = sessionIn(first)!
    const onward = await b.send("/sign-in", { cookie })
    expect([onward.status, onward.headers.get("location")]).toEqual([303, "/account"])
    const user = (await userByEmail("new1@gmail.com"))!
    expect(user).toMatchObject({ name: "", image: null, emailVerified: true })
    const [account] = await db.select().from(authAccounts).where(eq(authAccounts.userId, user.id))
    expect(account).toMatchObject({
      accountId: "g-new-1",
      accessToken: null,
      refreshToken: null,
      idToken: null,
      scope: null,
    })
    // Почта в Google сменилась: человек тот же, почта у нас прежняя.
    expect(sessionIn(await google(b, { sub: "g-new-1", email: "renamed@elsewhere.com" }))).toBeDefined()
    expect((await db.select().from(authUsers).where(eq(authUsers.id, user.id)))[0]).toMatchObject({
      email: "new1@gmail.com",
      name: "",
      image: null,
    })
  })

  it("перенесённый человек с Gmail или Workspace попадает в прежний счёт; код на почту открывает тот же", async () => {
    const b = browser()
    for (const [name, email, hd] of [
      ["movedgmail", "moved@gmail.com", undefined],
      ["movedwork", "moved@work.example", "work.example"],
    ] as const) {
      const { key_id } = await issueKey(b.fake)
      await person(`user_${name}`, email)
      const linked = await call(b.fake, "POST", `/admin/keys/${key_id}/user`, {
        token: OPERATOR,
        body: { user_id: `user_${name}` },
      })
      expect(linked.status).toBe(200)
      const cookie = sessionIn(await google(b, { sub: `g-${name}`, email, ...(hd ? { hd } : {}) }))!
      expect(await (await b.send("/account/plans", { cookie })).text()).not.toMatch(/CAPACITYLAB_KEY=cl_/)
      await b.ask(email)
      await b.verify(email, b.lastCode())
      expect(await usersLike(email)).toHaveLength(1)
      expect(
        await db
          .select()
          .from(authAccounts)
          .where(eq(authAccounts.userId, `user_${name}`)),
      ).toHaveLength(1)
    }
  })

  it.each([
    ["непроверенная почта Gmail", { sub: "g-bad-1", email: "bad1@gmail.com", email_verified: false }],
    ["чужой домен без hd", { sub: "g-bad-2", email: "bad2@corp.example" }],
    ["поддельный хвост gmail.com", { sub: "g-bad-3", email: "bad3@gmail.com.evil.example" }],
  ])("%s: ни новый, ни существующий человек не входит", async (_, profile) => {
    const b = browser()
    const refuse = async () => {
      const refused = await google(b, profile)
      expect(sessionIn(refused)).toBeUndefined()
      const to = new URL(refused.headers.get("location")!, ORIGIN)
      expect([to.origin, to.pathname]).toEqual([ORIGIN, "/sign-in"])
      expect(to.searchParams.get("error")).toBeTruthy()
      expect(to.search).not.toContain("example")
    }
    await refuse()
    expect(await userByEmail(profile.email)).toBeUndefined()
    await person(`user_${profile.sub.replaceAll("-", "")}`, profile.email)
    await refuse()
    expect(await db.select().from(authAccounts).where(eq(authAccounts.accountId, profile.sub))).toEqual([])
  })

  it("чужой state и state без своей cookie не входят", async () => {
    const b = browser()
    googleSays({ sub: "g-state", email: "state@gmail.com" })
    const attacker = await begin(b)
    const victim = await begin(b)
    const callback = (state: string, cookie?: string) =>
      b.send(`/api/auth/callback/google?code=ok&state=${encodeURIComponent(state)}`, cookie ? { cookie } : {})
    for (const [state, cookie] of [
      [attacker.state, undefined],
      [attacker.state, victim.cookie],
      ["made-up", victim.cookie],
    ] as const) {
      const refused = await callback(state, cookie)
      expect([refused.status, sessionIn(refused)]).toEqual([303, undefined])
    }
    expect(await userByEmail("state@gmail.com")).toBeUndefined()
  })

  it("5 параллельных первых входов — один пользователь и одна привязка", async () => {
    const b = browser()
    googleSays({ sub: "g-race", email: "race@gmail.com" })
    const starts = [await begin(b), await begin(b), await begin(b), await begin(b), await begin(b)]
    await Promise.all(
      starts.map(({ state, cookie }) =>
        b.send(`/api/auth/callback/google?code=ok&state=${encodeURIComponent(state)}`, { cookie }),
      ),
    )
    expect(await usersLike("race@gmail.com")).toHaveLength(1)
    expect(await db.select().from(authAccounts).where(eq(authAccounts.accountId, "g-race"))).toHaveLength(1)
    // Кто проиграл гонку, входит со второй попытки.
    expect(sessionIn(await google(b, { sub: "g-race", email: "race@gmail.com" }))).toBeDefined()
  })

  it("текст ошибки из адреса на странице не показан", async () => {
    const page = await (await browser().send("/sign-in?error=Call+%2B7+900&error_description=EVILTEXT")).text()
    expect(page).toContain('role="alert"')
    expect(page).not.toMatch(/EVILTEXT|\+7 900/)
  })
})

describe("сессия", () => {
  const plans = async (b: ReturnType<typeof browser>, cookie: string) =>
    (await b.send("/account/plans", { cookie })).status

  it("изменённая, истёкшая, после выхода и после user:sign-out не открывает ничего", async () => {
    const b = browser()
    const cookie = await signedIn("sessone")
    expect(await plans(b, cookie)).toBe(200)
    const value = decodeURIComponent(cookie.slice(SESSION_COOKIE.length + 1))
    const [token, signature] = [value.slice(0, value.indexOf(".")), value.slice(value.indexOf(".") + 1)]
    for (const forged of [
      token,
      `${token}.`,
      `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}.${signature}`,
      `${token}.${"A".repeat(43)}=`,
    ])
      expect(await plans(b, `${SESSION_COOKIE}=${encodeURIComponent(forged)}`), "подделка").toBe(303)
    // Имя без `__Host-` подложил бы другой поддомен.
    expect(await plans(b, `capacitylab.session_token=${encodeURIComponent(value)}`)).toBe(303)

    const out = await b.send("/account/sign-out", { form: {}, cookie })
    expect([out.status, out.headers.get("location")]).toEqual([303, "/sign-in"])
    expect(out.headers.get("set-cookie")).toMatch(/^__Host-capacitylab\.session_token=;.*Max-Age=0/)
    expect(await plans(b, cookie)).toBe(303)

    const second = await signedIn("sessone")
    const third = await signedIn("sessone")
    const ended = await call(b.fake, "POST", "/admin/users/user_sessone/sign-out", { token: OPERATOR })
    expect(ended.body).toEqual({ user_id: "user_sessone", sessions_ended: 2 })
    expect([await plans(b, second), await plans(b, third)]).toEqual([303, 303])

    const expired = await signedIn("sessone")
    await db
      .update(authSessions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(authSessions.userId, "user_sessone"))
    expect(await plans(b, expired)).toBe(303)
  })

  it("все cookie входа — __Host-, HttpOnly, Secure", async () => {
    const b = browser()
    const askedCookies = (await b.ask("cookies@example.com")).headers.getSetCookie()
    const all = [
      askedCookies.at(0)!,
      ...(await b.verify("cookies@example.com", b.lastCode())).headers.getSetCookie(),
      ...(await begin(b)).cookies,
      ...(await b.send("/account/plans")).headers.getSetCookie(),
      ...(await b.send("/account/sign-out", { form: {} })).headers.getSetCookie(),
    ]
    expect(all.length).toBeGreaterThanOrEqual(5)
    for (const cookie of all) {
      expect(cookie).toMatch(/^__Host-/)
      expect(cookie).toMatch(/; ?Path=\/(;|$)/i)
      expect(cookie).toMatch(/; ?HttpOnly/i)
      expect(cookie).toMatch(/; ?Secure/i)
      expect(cookie).toMatch(/; ?SameSite=Lax/i)
      expect(cookie).not.toMatch(/; ?Domain=/i)
    }
  })

  it("D1 не удалила сессию при выходе — 503, а не «вы вышли»", async () => {
    const cookie = await signedIn("outfail")
    const lines = logged()
    const out = await browser({ DB: failing(/^delete from "auth_sessions"/i) }).send("/account/sign-out", {
      form: {},
      cookie,
    })
    expect([out.status, out.headers.get("set-cookie")]).toEqual([503, null])
    expect(lines.join("\n")).not.toContain("secret@example.com")
  })

  it("неподтверждённая почта — не вход", async () => {
    const cookie = await signedIn("unproven")
    await db.update(authUsers).set({ emailVerified: false }).where(eq(authUsers.id, "user_unproven"))
    expect(await plans(browser(), cookie)).toBe(303)
  })
})

describe("адрес возврата", () => {
  it.each([
    "//evil.example",
    "https://evil.example",
    "/\\evil.example",
    "/account/../admin",
    "/accounting",
    `/account/${"x".repeat(10_000)}`,
    "",
    "javascript:alert(1)",
    "/%2e%2e/admin",
  ])("%j ведёт в кабинет", async (raw) => {
    const b = browser()
    const cookie = `${await signedIn("backone")}; __Host-capacitylab.next=${encodeURIComponent(raw)}`
    expect((await b.send("/sign-in", { cookie })).headers.get("location")).toBe("/account")
    expect(returnPathOf(raw, ORIGIN)).toBeUndefined()
  })

  it("своя страница открывается после входа, cookie возврата стирается", async () => {
    const b = browser()
    const refused = await b.send("/account/runs?page=2")
    expect([refused.status, refused.headers.get("location")]).toEqual([303, "/sign-in"])
    const next = refused.headers.get("set-cookie")!.split(";")[0]!
    await b.ask("back2@example.com")
    const entered = await b.verify("back2@example.com", b.lastCode(), next)
    expect(entered.headers.get("location")).toBe("/account/runs?page=2")
    expect(entered.headers.getSetCookie().join()).toMatch(/__Host-capacitylab\.next=;[^,]*Max-Age=0/)
  })
})

describe("закрытые двери", () => {
  it("POST входа и выхода без Origin и с чужим — 403", async () => {
    const b = browser()
    for (const path of ["/sign-in/code", "/sign-in/verify", "/sign-in/google", "/sign-in/github", "/account/sign-out"])
      for (const origin of [null, "https://evil.example", "null"])
        expect((await b.send(path, { form: { email: "a@example.com" }, origin })).status, path).toBe(403)
    expect(b.letters).toEqual([])
  })

  it("из всех адресов библиотеки открыт только возврат из Google и GitHub", async () => {
    const b = browser()
    const cookie = await signedIn("routes")
    const paths = Object.values(authOf(b.site)!.api as unknown as Record<string, { path?: string }>)
      .map((endpoint) => endpoint.path)
      .filter((path): path is string => typeof path === "string")
    expect(paths.length).toBeGreaterThan(20)
    for (const path of new Set([...paths, "/ok", "/error", "/callback/gitlab"])) {
      const at = `/api/auth${path.replace(/:\w+/g, "x")}`
      expect((await b.send(at, { cookie })).status, `GET ${at}`).toBe(404)
      expect((await b.send(at, { cookie, form: {} })).status, `POST ${at}`).toBe(404)
    }
    for (const provider of ["google", "github"])
      expect((await b.send(`/api/auth/callback/${provider}`, { cookie, form: {} })).status).toBe(404)
  })

  it.each(["AUTH_SECRET", "GOOGLE_CLIENT_SECRET", "GITHUB_CLIENT_SECRET"] as const)(
    "без %s входа нет: 503, и cookie ничего не открывает",
    async (name) => {
      const cookie = await signedIn("nosecret")
      const b = browser({ [name]: "" })
      expect((await b.send("/sign-in")).status).toBe(503)
      expect((await b.ask("nosecret@example.com")).status).toBe(503)
      expect((await b.send("/sign-in/google", { form: {} })).status).toBe(503)
      expect((await b.send("/account/plans", { cookie })).status).toBe(303)
      expect(b.letters).toEqual([])
    },
  )

  it("страница входа: без скриптов, форма пускает только к себе, в Google и GitHub", async () => {
    const policy = (await browser().send("/sign-in")).headers.get("content-security-policy")!
    expect(policy).toContain("script-src 'none'")
    expect(policy).toContain("form-action 'self' https://accounts.google.com https://github.com;")
    expect(policy).toContain("frame-ancestors 'none'")
  })
})

type GitHubEmail = { email: string; primary: boolean; verified: boolean }

/** GitHub отвечает этим человеком; `shown` — почта, открытая в профиле, `emails: null` — список почт не отдан. */
const github = async (
  b: ReturnType<typeof browser>,
  { id, shown = null, emails }: { id: number; shown?: string | null; emails: GitHubEmail[] | null },
) => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url === "https://github.com/login/oauth/access_token")
      return Response.json({ access_token: "github-access", token_type: "bearer", scope: "read:user,user:email" })
    if (url === "https://api.github.com/user")
      return Response.json({
        id,
        login: "octo",
        name: "Имя Из GitHub",
        avatar_url: "https://x.example/a",
        email: shown,
      })
    if (url === "https://api.github.com/user/emails")
      return emails === null ? new Response("{}", { status: 403 }) : Response.json(emails)
    throw new Error(`unexpected fetch: ${new URL(url).origin}`)
  })
  const started = await b.send("/sign-in/github", { form: {} })
  const url = new URL(started.headers.get("location")!)
  expect([started.status, url.origin]).toEqual([303, "https://github.com"])
  expect(url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback/github`)
  const cookie = started.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ")
  const state = encodeURIComponent(url.searchParams.get("state")!)
  return b.send(`/api/auth/callback/github?code=ok&state=${state}`, { cookie })
}
const primary = (email: string, verified = true): GitHubEmail => ({ email, primary: true, verified })

describe("GitHub", () => {
  it("новый человек со скрытой почтой: основная почта, без имени, картинки и токенов; смена почты его не меняет", async () => {
    const b = browser()
    const other = { email: "gh-other@example.com", primary: false, verified: true }
    expect(sessionIn(await github(b, { id: 7001, emails: [other, primary("gh-new@example.com")] }))).toBeDefined()
    const user = (await userByEmail("gh-new@example.com"))!
    expect(user).toMatchObject({ name: "", image: null, emailVerified: true })
    expect(await db.select().from(authAccounts).where(eq(authAccounts.userId, user.id))).toMatchObject([
      { providerId: "github", accountId: "7001", accessToken: null, refreshToken: null, idToken: null, scope: null },
    ])
    expect(sessionIn(await github(b, { id: 7001, emails: [primary("gh-renamed@example.com")] }))).toBeDefined()
    expect(await userByEmail("gh-renamed@example.com")).toBeUndefined()
    expect(await userByEmail("gh-new@example.com")).toMatchObject({ id: user.id })
  })

  it("в профиле открыта другая подтверждённая почта: вход ведёт в счёт основной, второго человека нет", async () => {
    await person("user_ghwork", "gh-work@example.com")
    const personal = { email: "gh-personal@example.com", primary: false, verified: true }
    const emails = [personal, primary("gh-work@example.com")]
    expect(sessionIn(await github(browser(), { id: 7006, shown: personal.email, emails }))).toBeDefined()
    expect(await userByEmail(personal.email)).toBeUndefined()
    expect(await db.select().from(authAccounts).where(eq(authAccounts.accountId, "7006"))).toMatchObject([
      { userId: "user_ghwork" },
    ])
  })

  it("подтверждённая почта ведёт к тому же человеку, что код", async () => {
    await person("user_ghlinked", "gh-linked@example.com")
    expect(sessionIn(await github(browser(), { id: 7002, emails: [primary("gh-linked@example.com")] }))).toBeDefined()
    expect(await db.select().from(authAccounts).where(eq(authAccounts.userId, "user_ghlinked"))).toHaveLength(1)
  })

  it.each([
    ["основная почта не подтверждена", { id: 7003, emails: [primary("gh-bad3@example.com", false)] }],
    [
      "основная не подтверждена, а другая подтверждена",
      {
        id: 7004,
        emails: [
          primary("gh-bad4@example.com", false),
          { email: "gh-mine4@example.com", primary: false, verified: true },
        ],
      },
    ],
    ["список почт не отдан", { id: 7005, shown: "gh-bad5@example.com", emails: null }],
  ])("%s: ни новый, ни существующий человек не входит", async (_, profile) => {
    const b = browser()
    const email = `gh-bad${profile.id - 7000}@example.com`
    const refuse = async () => {
      const refused = await github(b, profile)
      expect(sessionIn(refused)).toBeUndefined()
      const to = new URL(refused.headers.get("location")!, ORIGIN)
      expect([to.origin, to.pathname]).toEqual([ORIGIN, "/sign-in"])
      expect(to.search).not.toContain("example")
    }
    await refuse()
    expect(await userByEmail(email)).toBeUndefined()
    await person(`user_ghbad${profile.id}`, email)
    await refuse()
    expect(
      await db
        .select()
        .from(authAccounts)
        .where(eq(authAccounts.accountId, String(profile.id))),
    ).toEqual([])
  })
})

describe("сбои и логи", () => {
  it("письмо не ушло — 503, в логе только код ошибки", async () => {
    const lines = logged()
    const sent: Letter[] = []
    const b = browser({
      EMAIL: {
        send: async (letter: Letter) => {
          sent.push(letter)
          throw Object.assign(new Error(`cannot deliver to ${letter.to}: ${letter.text}`), { code: "E_RATE_LIMIT" })
        },
      },
    } as unknown as Partial<Env>)
    expect((await b.ask("nomail@example.com")).status).toBe(503)
    const log = lines.join("\n")
    expect(log).toContain("E_RATE_LIMIT")
    expect(log).not.toContain("nomail")
    expect(log).not.toContain(/\b\d{8}\b/.exec(sent[0]!.text)![0])
  })

  it.each([
    { name: "счётчик", mail: "d1down0@example.com", broken: /auth_code_limits/i, asked: 503, code: true, google: true },
    {
      name: "коды",
      mail: "d1down1@example.com",
      broken: /auth_verifications/i,
      asked: 503,
      code: false,
      google: false,
    },
    {
      name: "пользователи",
      mail: "d1down2@example.com",
      broken: /auth_users/i,
      asked: 200,
      code: false,
      google: false,
    },
    {
      name: "сессии",
      mail: "d1down3@example.com",
      broken: /insert into "auth_sessions"/i,
      asked: 200,
      code: false,
      google: false,
    },
    {
      name: "привязки",
      mail: "d1down4@example.com",
      broken: /insert into "auth_accounts"/i,
      asked: 200,
      code: true,
      google: false,
    },
  ])("D1 падает ($name): вход закрыт там, где нужна строка; в логах нет почты, кода и токена", async (row) => {
    const good = browser()
    const { mail } = row
    await good.ask(mail)
    const codes = [good.lastCode()]
    const lines = logged()
    const b = browser({ DB: failing(row.broken) })
    expect((await b.ask(mail)).status).toBe(row.asked)
    if (row.asked === 503) expect(b.letters).toEqual([])
    else codes.push(b.lastCode())
    const entered = sessionIn(await b.verify(mail, codes.at(-1)!))
    expect(entered !== undefined).toBe(row.code)
    googleSays({ sub: `g-${mail}`, email: mail.replace("example", "gmail") })
    const start = await begin(good)
    const back = await b.send(`/api/auth/callback/google?code=ok&state=${encodeURIComponent(start.state)}`, {
      cookie: start.cookie,
    })
    expect(sessionIn(back) !== undefined).toBe(row.google)
    const log = lines.join("\n")
    if (!row.code || !row.google) expect(log).toMatch(/"sign_in_(failed|library)"/)
    expect(log).not.toMatch(/d1down|secret@example|google-access|google-refresh/)
    // Токен сессии и id запросов: в логе нет ни одной длинной случайной строки.
    expect(log).not.toMatch(/[A-Za-z0-9]{32}/)
    for (const secret of [...codes, start.state]) expect(log).not.toContain(secret)
  })
})

describe("инвайт на почту", () => {
  it("другой человек — 403 без счёта; тот, кому выписан, — кредиты один раз", async () => {
    const b = browser()
    const created = await call(b.fake, "POST", "/admin/invites", {
      token: OPERATOR,
      body: {
        label: "i",
        email: "invited@example.com",
        max_rps: 30,
        max_duration_s: 60,
        credits: 50,
        max_uses: 3,
        expires_in_days: 7,
      },
      now: day,
    })
    const invite = new URL(created.body.invite_url as string).pathname.slice("/i/".length)
    const enter = async (email: string) => {
      const refused = await b.send("/account/claim", { form: { invite } })
      expect(refused.status).toBe(401)
      const next = refused.headers.get("set-cookie")!.split(";")[0]!
      await b.ask(email)
      const entered = await b.verify(email, b.lastCode(), next)
      expect(entered.headers.get("location")).toBe(`/i/${invite}`)
      return sessionIn(entered)!
    }
    const stranger = await enter("stranger@example.com")
    expect((await b.send("/account/claim", { form: { invite }, cookie: stranger })).status).toBe(403)
    const strangerId = (await userByEmail("stranger@example.com"))!.id
    expect(await db.select().from(keys).where(eq(keys.clerkUserId, strangerId))).toEqual([])
    const guest = await enter("invited@example.com")
    expect((await b.send("/account/claim", { form: { invite }, cookie: guest })).status).toBe(200)
    expect((await b.send("/account/claim", { form: { invite }, cookie: guest })).status).toBe(409)
    const [account] = await db
      .select()
      .from(keys)
      .where(eq(keys.clerkUserId, (await userByEmail("invited@example.com"))!.id))
    expect(await b.fake.credits.balance({ keyId: account!.id as never })).toBe(50)
  })
})

describe("удаление аккаунта", () => {
  const linked = async (name: string) => {
    const b = browser()
    const { key_id } = await issueKey(b.fake)
    await linkUser(b.fake, key_id, `user_${name}`)
    return { b, keyId: key_id, cookie: await signedIn(name) }
  }
  const remove = (b: ReturnType<typeof browser>, name: string, cookie: string) =>
    b.send("/account/delete", { form: { email: `${name}@example.com` }, cookie })
  const userOf = (name: string) =>
    db
      .select()
      .from(authUsers)
      .where(eq(authUsers.id, `user_${name}`))
      .get()

  it("человек и привязка Google удалены; вторая вкладка не открывает новый счёт", async () => {
    const { b, cookie } = await linked("deleted1one")
    const tab = await signedIn("deleted1one")
    await db.insert(authAccounts).values({
      id: "acc_deleted1one",
      accountId: "g-deleted1one",
      providerId: "google",
      userId: "user_deleted1one",
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    expect((await remove(b, "deleted1one", cookie)).status).toBe(200)
    expect(await userOf("deleted1one")).toBeUndefined()
    expect(await db.select().from(authAccounts).where(eq(authAccounts.id, "acc_deleted1one"))).toEqual([])
    for (const old of [cookie, tab]) expect((await b.send("/account/plans", { cookie: old })).status).toBe(303)
    expect(await db.select().from(keys).where(eq(keys.clerkUserId, "user_deleted1one"))).toEqual([])
  })

  it("обрыв после закрытия счёта: человека доудаляет cron", async () => {
    const { b, cookie } = await linked("deleted2one")
    logged()
    const broken = browser({ DB: failing(/^delete from "auth_users"/i) }, b.fake)
    expect((await remove(broken, "deleted2one", cookie)).status).toBe(200)
    expect((await userOf("deleted2one"))?.deleteRequestedAt).toBe(day)
    await sweepSignIn(db, day + 60_000)
    expect(await userOf("deleted2one")).toBeUndefined()
  })

  it("модель не закрыла счёт: повторный вход видит прежний счёт, и cron вошедшего не удаляет", async () => {
    const { b, keyId, cookie } = await linked("deleted3one")
    logged()
    expect((await remove(browser({}, withCreditsDown(b.fake)), "deleted3one", cookie)).status).toBeGreaterThanOrEqual(
      500,
    )
    expect((await b.send("/account/plans", { cookie })).status).toBe(303)
    expect((await userOf("deleted3one"))?.deleteRequestedAt).toBe(day)
    // Отметка есть, но счёт открыт: cron человека не трогает.
    await sweepSignIn(db, day + 60_000)
    expect(await userOf("deleted3one")).toBeDefined()
    await b.ask("deleted3one@example.com")
    const again = sessionIn(await b.verify("deleted3one@example.com", b.lastCode()))!
    expect((await b.send("/account/plans", { cookie: again })).status).toBe(200)
    expect(await db.select({ id: keys.id }).from(keys).where(eq(keys.clerkUserId, "user_deleted3one"))).toEqual([
      { id: keyId },
    ])
    expect((await userOf("deleted3one"))?.deleteRequestedAt).toBeNull()
  })

  it("отметка об удалении не снялась — входа нет", async () => {
    await person("user_deleted4one")
    await db.update(authUsers).set({ deleteRequestedAt: day }).where(eq(authUsers.id, "user_deleted4one"))
    const good = browser()
    await good.ask("deleted4one@example.com")
    logged()
    const b = browser({ DB: failing(/^update "auth_users"/i) })
    expect(sessionIn(await b.verify("deleted4one@example.com", good.lastCode()))).toBeUndefined()
    expect(await db.select().from(authSessions).where(eq(authSessions.userId, "user_deleted4one"))).toEqual([])
  })

  it("отозванный счёт: со страницы отказа можно выйти и удалить аккаунт", async () => {
    const { b, keyId, cookie } = await linked("deleted5one")
    await call(b.fake, "POST", `/admin/keys/${keyId}/revoke`, { token: OPERATOR })
    expect((await b.send("/account/plans", { cookie })).status).toBe(403)
    expect((await remove(b, "deleted5one", cookie)).status).toBe(200)
    expect(await userOf("deleted5one")).toBeUndefined()
  })
})

describe("cron и оператор", () => {
  it("cron не трогает неотмеченного без счёта, а истёкшее убирает", async () => {
    await person("user_noaccount")
    const live = await signedIn("noaccount")
    await signedIn("noaccount")
    const [old] = await db.select().from(authSessions).where(eq(authSessions.userId, "user_noaccount"))
    await db
      .update(authSessions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(authSessions.id, old!.id))
    await sweepSignIn(db, Date.now())
    expect(await db.select().from(authUsers).where(eq(authUsers.id, "user_noaccount"))).toHaveLength(1)
    expect(await db.select().from(authSessions).where(eq(authSessions.userId, "user_noaccount"))).toHaveLength(1)
    expect(live).toContain(SESSION_COOKIE)
  })

  it("оператор находит человека по почте; удаляет только без счёта; привязать можно лишь существующего", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake)
    await linkUser(fake, key_id, "user_helpedone")
    const found = await call(fake, "POST", "/admin/users/find", {
      token: OPERATOR,
      body: { email: "Helpedone@example.com" },
    })
    expect(found.body).toMatchObject({ user_id: "user_helpedone", key_id, delete_requested_at: null })
    const remove = () => call(fake, "DELETE", "/admin/users/user_helpedone", { token: OPERATOR })
    const held = await remove()
    expect([held.status, held.body.error.code]).toEqual([409, "user_linked"])
    const link = (user_id: string | null) =>
      call(fake, "POST", `/admin/keys/${key_id}/user`, { token: OPERATOR, body: { user_id } })
    expect((await link("user_nobodyhere")).body.error.code).toBe("user_not_found")
    expect((await link(null)).status).toBe(200)
    expect((await remove()).status).toBe(200)
    expect((await remove()).status).toBe(404)
    for (const [method, path] of [
      ["POST", "/admin/users/find"],
      ["POST", "/admin/users/user_helpedone/sign-out"],
      ["DELETE", "/admin/users/user_helpedone"],
    ] as const)
      expect(
        (await call(fake, method, path, { body: method === "POST" ? { email: "x@y.com" } : undefined })).status,
      ).toBe(401)
  })

  it("customers:check называет счёт, чьего пользователя нет", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake)
    await linkUser(fake, key_id, "user_missing1")
    const missing = async () => {
      const found: string[] = []
      for (let after: string | null = ""; after !== null; ) {
        const { body } = await call(fake, "GET", `/admin/customers/check?after=${encodeURIComponent(after)}`, {
          token: OPERATOR,
        })
        found.push(...body.users_missing)
        after = body.next
      }
      return found
    }
    expect(await missing()).not.toContain(key_id)
    await db.delete(authUsers).where(eq(authUsers.id, "user_missing1"))
    expect(await missing()).toContain(key_id)
  })
})
