import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { handle } from "../src/app"
import { and, eq } from "drizzle-orm"
import { scheduledRuns } from "../src/db"
import { call, db, fakeLauncher, issueKey, ORIGIN, signedIn, linkUser } from "./helpers"
import { plan } from "./plan-fixture"

// schedule-timeline, задача 4: запланировать из слота через ту же постановку, что POST /runs с start_at.
const at = (iso: string) => Date.parse(iso)
const now = at("2026-12-05T20:00:00Z")

async function setup(name: string) {
  const fake = fakeLauncher()
  const issued = await issueKey(fake, { credits: 64, max_duration_s: 600 })
  await linkUser(fake, issued.key_id, `user_${name}`)
  await call(fake, "PUT", "/me/windows/shop.example.com", {
    token: issued.key,
    body: { tz: "UTC", windows: [{ days: "daily", from: "00:00", to: "12:00" }] },
    now,
  })
  const cookie = await signedIn(name, `${name}@example.com`)
  const send = (method: string, path: string, form?: Record<string, string>, origin = ORIGIN) => {
    let body: FormData | undefined
    if (form !== undefined) {
      body = new FormData()
      for (const [k, v] of Object.entries(form)) body.set(k, v)
    }
    return handle(
      new Request(`${ORIGIN}${path}`, {
        method,
        body,
        headers: { cookie, "accept-language": "ru", ...(method === "POST" ? { origin } : {}) },
      }),
      env,
      fake,
      now + 1_000,
      fake.prove,
    )
  }
  const preview = (body: unknown) => call(fake, "POST", "/plans/preview", { token: issued.key, body, now })
  return { fake, issued, send, preview }
}

const scheduledOf = (keyId: string) =>
  db
    .select({ startAt: scheduledRuns.startAt, hosts: scheduledRuns.hosts, status: scheduledRuns.status })
    .from(scheduledRuns)
    .where(eq(scheduledRuns.keyId, keyId))

describe("запланировать из слота", () => {
  it("в окне — отложенный прогон и редирект на неделю; повтор той же формы не ставит второй", async () => {
    const { issued, send, preview } = await setup("schedslot1")
    expect((await preview({ spec: plan(), region: "fra" })).body.request_kept).toBe(true)
    const week = await (await send("GET", "/account/schedule?slot=1")).text()
    expect(week).toContain('<dialog id="slot" class="slot" open=""')
    expect(week).toContain('<option value="digest-preview-v1" selected="" data-duration=')
    // Поповер по макету: план с длительностью, хост плана.
    expect(week).toMatch(/>Shop · \d+ (мин|ч)[^<]*<\/option>/)
    expect(week).toMatch(/<output data-slot-hosts="true">[^<]*shop\.example\.com/)
    const form = { digest: "digest-preview-v1", start: "2026-12-06T02:00", week: "2026-W49", view: "week" }
    const done = await send("POST", "/account/schedule", form)
    expect(done.status, await done.clone().text()).toBe(303)
    expect(done.headers.get("location")).toBe("/account/schedule")
    const rows = await scheduledOf(issued.key_id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      startAt: at("2026-12-06T02:00:00Z"),
      status: "scheduled",
      hosts: '["shop.example.com"]',
    })
    expect((await send("POST", "/account/schedule", form)).status).toBe(303)
    expect(await scheduledOf(issued.key_id)).toHaveLength(1)
  })

  it("после отмены тот же план на то же время ставится заново, а двойной клик — нет", async () => {
    const { issued, send, preview } = await setup("schedslot5")
    await preview({ spec: plan(), region: "fra" })
    const form = { digest: "digest-preview-v1", start: "2026-12-06T02:00", week: "2026-W49", view: "week" }
    const statuses = async () => (await scheduledOf(issued.key_id)).map((row) => row.status).sort()
    for (const expected of [["scheduled"], ["cancelled", "scheduled"], ["cancelled", "cancelled", "scheduled"]]) {
      expect((await send("POST", "/account/schedule", form)).status).toBe(303)
      expect((await send("POST", "/account/schedule", form)).status).toBe(303)
      expect(await statuses()).toEqual(expected)
      const [open] = await db
        .select({ id: scheduledRuns.id })
        .from(scheduledRuns)
        .where(and(eq(scheduledRuns.keyId, issued.key_id), eq(scheduledRuns.status, "scheduled")))
      expect((await send("POST", `/account/scheduled/${open!.id}/cancel`, {})).status).toBe(303)
    }
  })

  it("вне окна — та же ошибка, что у API, и кнопка ближайшего начала; дальше 7 дней — отказ постановки", async () => {
    const { issued, send, preview } = await setup("schedslot2")
    await preview({ spec: plan(), region: "fra" })
    const outside = await send("POST", "/account/schedule", {
      digest: "digest-preview-v1",
      start: "2026-12-06T15:00",
      week: "2026-W49",
      view: "week",
    })
    expect(outside.status).toBe(403)
    const page = await outside.text()
    expect(page).toContain("Время вне окна теста.")
    expect(page).toMatch(
      /<button type="submit" name="start" value="2026-12-07T00:0\d" class="outline-button">Поставить на 00:0\d<\/button>/,
    )
    const far = await send("POST", "/account/schedule", {
      digest: "digest-preview-v1",
      start: "2026-12-14T02:00",
      week: "2026-W49",
      view: "week",
    })
    expect(far.status).toBe(400)
    expect(await far.text()).toContain('<dialog id="slot" class="slot" open=""')
    expect(await scheduledOf(issued.key_id)).toHaveLength(0)
  })

  it("план с учётными данными — промпт агенту без ключа; чужой план — 404; чужой Origin — 403", async () => {
    const { issued, send, preview } = await setup("schedslot3")
    const kept = await preview({
      spec: plan({ digest: "digest-secret-v1", headers: { authorization: "Bearer hunter2" } }),
      region: "fra",
    })
    expect(kept.body.request_kept).toBe(false)
    const res = await send("POST", "/account/schedule", {
      digest: "digest-secret-v1",
      start: "2026-12-06T02:00",
      week: "2026-W49",
      view: "week",
    })
    expect(res.status).toBe(409)
    const page = await res.text()
    expect(page).toContain("Запланируй план digest-secret-v1 на 2026-12-06T02:00:00+00:00")
    expect(page).not.toContain("cl_")
    expect(page).not.toContain("hunter2")
    expect(
      (await send("POST", "/account/schedule", { digest: "digest-of-someone", start: "2026-12-06T02:00" })).status,
    ).toBe(404)
    expect(
      (
        await send(
          "POST",
          "/account/schedule",
          { digest: "digest-secret-v1", start: "2026-12-06T02:00" },
          "https://evil.example",
        )
      ).status,
    ).toBe(403)
    expect(await scheduledOf(issued.key_id)).toHaveLength(0)
  })

  it("digest компилятора sha256:… — страница плана по закодированной ссылке и слот", async () => {
    const { issued, send, preview } = await setup("schedslot4")
    const digest = `sha256:${"a1".repeat(32)}`
    expect((await preview({ spec: plan({ digest }), region: "fra" })).status).toBe(200)
    const page = await send("GET", `/account/plans/${encodeURIComponent(digest)}`)
    expect(page.status).toBe(200)
    const week = await (await send("GET", "/account/schedule?slot=1")).text()
    expect(week).toContain(`<option value="${digest}" selected="" data-duration=`)
    const done = await send("POST", "/account/schedule", {
      digest,
      start: "2026-12-06T02:00",
      week: "2026-W49",
      view: "week",
    })
    expect(done.status, await done.clone().text()).toBe(303)
    expect(await scheduledOf(issued.key_id)).toHaveLength(1)
  })
})
