import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { handle } from "../src/app"
import { eq } from "drizzle-orm"
import { accessRequests } from "../src/db"
import { call, db, fakeLauncher, OPERATOR, ORIGIN } from "./helpers"

const LANDING = "https://capacitylab.dev"

describe("заявки на пробный ключ (POST /access-requests)", () => {
  it("принимает заявку с capacitylab.dev, отдаёт CORS, объединяет повторную открытую и переводится оператором в handled", async () => {
    const fake = fakeLauncher()
    const t1 = Date.parse("2026-12-06T10:00:00Z")
    const t2 = Date.parse("2026-12-06T10:05:00Z")
    const t3 = Date.parse("2026-12-06T11:00:00Z")

    const preflight = await call(fake, "OPTIONS", "/access-requests", {
      headers: { origin: LANDING },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("access-control-allow-origin")).toBe(LANDING)
    expect(preflight.headers.get("access-control-allow-methods")).toContain("POST")

    const foreignPreflight = await call(fake, "OPTIONS", "/access-requests", {
      headers: { origin: "https://evil.example" },
    })
    expect(foreignPreflight.status).toBe(204)
    expect(foreignPreflight.headers.get("access-control-allow-origin")).toBeNull()

    const first = await call(fake, "POST", "/access-requests", {
      headers: { origin: LANDING, "cf-connecting-ip": "198.51.100.10" },
      body: { email: "  Alice@Example.COM ", note: "checkout API ~50 rps", source: "news.ycombinator.com" },
      now: t1,
    })
    expect(first.status).toBe(201)
    expect(first.headers.get("access-control-allow-origin")).toBe(LANDING)
    expect(first.body).toMatchObject({ ok: true })
    expect(first.body.request_id).toMatch(/^req_/)

    // Повторная заявка с тем же email, пока предыдущая open, обновляет её без дубля.
    const dup = await call(fake, "POST", "/access-requests", {
      headers: { origin: LANDING, "cf-connecting-ip": "198.51.100.10" },
      body: { email: "alice@example.com", note: "updated note" },
      now: t2,
    })
    expect(dup.status).toBe(201)
    expect(dup.body.request_id).toBe(first.body.request_id)

    // Без токена оператора список недоступен.
    expect((await call(fake, "GET", "/admin/access-requests")).status).toBe(401)

    const listed = await call(fake, "GET", "/admin/access-requests", { token: OPERATOR })
    expect(listed.status).toBe(200)
    expect(listed.body.requests).toEqual([
      {
        request_id: first.body.request_id,
        email: "alice@example.com",
        note: "updated note",
        source: "news.ycombinator.com",
        status: "open",
        operator_note: null,
        created_at: "2026-12-06T10:05:00.000Z",
        handled_at: null,
      },
    ])

    const handled = await call(fake, "POST", `/admin/access-requests/${first.body.request_id}/handle`, {
      token: OPERATOR,
      body: { operator_note: "sent inv_abc" },
      now: t3,
    })
    expect(handled.status).toBe(200)
    expect(handled.body).toMatchObject({
      request_id: first.body.request_id,
      status: "handled",
      operator_note: "sent inv_abc",
      handled_at: "2026-12-06T11:00:00.000Z",
    })

    expect((await call(fake, "GET", "/admin/access-requests", { token: OPERATOR })).body.requests).toHaveLength(0)
    expect(
      (await call(fake, "GET", "/admin/access-requests?status=handled", { token: OPERATOR })).body.requests,
    ).toHaveLength(1)

    // После обработки новая заявка от того же email создаёт новую открытую запись.
    const again = await call(fake, "POST", "/access-requests", {
      headers: { origin: LANDING, "cf-connecting-ip": "198.51.100.10" },
      body: { email: "alice@example.com", note: "second team" },
      now: t3 + 1000,
    })
    expect(again.status).toBe(201)
    expect(again.body.request_id).not.toBe(first.body.request_id)
    expect(
      (await call(fake, "GET", "/admin/access-requests?status=all", { token: OPERATOR })).body.requests,
    ).toHaveLength(2)

    expect(
      (await call(fake, "POST", "/admin/access-requests/req_missing/handle", { token: OPERATOR, body: {} })).status,
    ).toBe(404)
  })

  it("тихо отбрасывает приманку website и возвращает CORS на ошибке 400 и 429", async () => {
    const fake = fakeLauncher()

    const spam = await call(fake, "POST", "/access-requests", {
      headers: { origin: LANDING, "cf-connecting-ip": "198.51.100.20" },
      body: { email: "bot@spam.example", website: "https://buy-now.example" },
    })
    expect(spam.status).toBe(201)
    expect(spam.body).toEqual({ ok: true })
    expect(
      await db
        .select({ id: accessRequests.id })
        .from(accessRequests)
        .where(eq(accessRequests.email, "bot@spam.example")),
    ).toHaveLength(0)

    const invalid = await call(fake, "POST", "/access-requests", {
      headers: { origin: LANDING, "cf-connecting-ip": "198.51.100.20" },
      body: { email: "not-an-email" },
    })
    expect(invalid.status).toBe(400)
    expect(invalid.headers.get("access-control-allow-origin")).toBe(LANDING)

    // Лимит по IP срабатывает на POST /access-requests и тоже возвращает CORS.
    const deniedEnv = {
      ...env,
      RUNS_LIMIT: { limit: async () => ({ success: false }) },
    } as typeof env
    const limited = await handle(
      new Request(ORIGIN + "/access-requests", {
        method: "POST",
        headers: { origin: LANDING, "content-type": "application/json", "cf-connecting-ip": "198.51.100.21" },
        body: JSON.stringify({ email: "ok@example.com" }),
      }),
      deniedEnv,
      fake,
    )
    expect(limited.status).toBe(429)
    expect(limited.headers.get("access-control-allow-origin")).toBe(LANDING)
  })
})
