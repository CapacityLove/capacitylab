import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { eq } from "drizzle-orm"
import { handle } from "../src/app"
import { invites, keys } from "../src/db"
import { call, db, fakeLauncher, OPERATOR, ORIGIN, signedIn } from "./helpers"

// #256: инвайт — одному человеку. Ключ и кредиты по нему получает только вошедший с подтверждённой почтой
// инвайта; другой почте, сессии без почты и гостю он ничего не даёт.

const t0 = 1_800_000_000_000

async function setup(name: string) {
  const fake = fakeLauncher()
  const created = await call(fake, "POST", "/admin/invites", {
    token: OPERATOR,
    body: {
      label: name,
      email: ` ${name.toUpperCase()}@Example.com `,
      max_rps: 30,
      max_duration_s: 60,
      credits: 50,
      max_uses: 3,
      expires_in_days: 7,
    },
    now: t0,
  })
  expect(created.status).toBe(201)
  const token = new URL(created.body.invite_url as string).pathname.slice("/i/".length)
  const claimAs = async (user: string, email: string) => {
    const form = new FormData()
    form.set("invite", token)
    const cookie = await signedIn(user, email)
    return handle(
      new Request(`${ORIGIN}/account/claim`, {
        method: "POST",
        body: form,
        headers: { cookie, origin: ORIGIN, "accept-language": "en" },
      }),
      env,
      fake,
      t0 + 1_000,
      fake.prove,
    )
  }
  const used = async () =>
    (await db.select({ used: invites.usedCount }).from(invites).where(eq(invites.id, created.body.invite_id)).get())!
      .used
  return { fake, token, created, claimAs, used }
}

const accountOf = async (user: string) =>
  (await db
    .select({ id: keys.id })
    .from(keys)
    .where(eq(keys.clerkUserId, `user_${user}`))
    .get()) ?? null

describe("инвайт с почтой", () => {
  it("без почты оператор инвайт не выпускает; выпущенный называет почту и в списке помечен", async () => {
    const fake = fakeLauncher()
    const refused = await call(fake, "POST", "/admin/invites", {
      token: OPERATOR,
      body: { label: "x", max_rps: 30, max_duration_s: 60, credits: 5, max_uses: 1 },
      now: t0,
    })
    expect(refused.status).toBe(400)
    const { fake: f, created } = await setup("bind1")
    expect(created.body.email).toBe("bind1@example.com")
    const listed = (await call(f, "GET", "/admin/invites", { token: OPERATOR })).body.invites as Array<{
      invite_id: string
      email_bound: boolean
    }>
    expect(listed.find((i) => i.invite_id === created.body.invite_id)?.email_bound).toBe(true)
  })

  it("другая почта: 403, счёт не открыт, use не потрачен", async () => {
    const { claimAs, used } = await setup("bind2")
    const other = await claimAs("bind2other", "someone@example.com")
    expect(other.status).toBe(403)
    expect(await other.text()).toContain("another email")
    expect(await accountOf("bind2other")).toBeNull()
    expect(await used()).toBe(0)
  })

  it("та же почта (регистр и пробелы не важны): ключ и кредиты; второй аккаунт с другой почтой — нет", async () => {
    const { fake, claimAs, used } = await setup("bind3")
    const taken = await claimAs("bind3", "Bind3@example.com")
    expect(taken.status).toBe(200)
    const account = await accountOf("bind3")
    expect(account).not.toBeNull()
    expect(await fake.credits.balance({ keyId: account!.id as never })).toBe(50)
    expect(await used()).toBe(1)
    expect((await claimAs("bind3b", "bind3b@example.com")).status).toBe(403)
    expect(await used()).toBe(1)
  })

  it("гостю инвайт с почтой не даётся: страница — только вход, без доменов; POST гостя — 403 без счёта", async () => {
    const { fake, token } = await setup("bind4")
    const page = await call(fake, "GET", `/i/${token}`, {
      headers: { accept: "text/html", "accept-language": "en" },
      now: t0,
    })
    expect(page.body).toContain("This invite is for one person: sign in with the email it was sent to.")
    expect(page.body).toContain('action="/account/claim"')
    expect(page.body).not.toContain(`/i/${token}/check`)
    const md = await call(fake, "GET", `/i/${token}.md`, { now: t0 })
    expect(md.body).toContain("This invite is for one person")
    expect(md.body).not.toContain("Without signing in")
    const form = new FormData()
    form.append("d", "shop.example.com")
    const guest = await handle(
      new Request(`${ORIGIN}/i/${token}/check`, { method: "POST", body: form, headers: { origin: ORIGIN } }),
      env,
      fake,
      t0,
      fake.prove,
    )
    expect(guest.status).toBe(403)
    expect(guest.headers.get("set-cookie") ?? "").not.toContain("capacitylab_guest")
  })
})
