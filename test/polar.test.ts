import { env as workerEnv } from "cloudflare:workers"
import { afterEach, describe, expect, it, vi } from "vitest"
import { and, asc, eq, ne } from "drizzle-orm"
import { handle } from "../src/app"
import { deleteAccount } from "../src/api/key-actions"
import { feedback, ledger } from "../src/db"
import { balanceOf } from "../src/runs"
import {
  call,
  db,
  fakeLauncher,
  issueKey,
  OPERATOR,
  ORIGIN,
  spec,
  startRun,
  withCreditsDown,
  signedIn,
  linkUser,
} from "./helpers"

// openspec/changes/polar-checkout: покупка кредитов, подписанные уведомления и возврат денег.

const SECRET_BYTES = "polar-webhook-test-secret-000001"
const PRODUCT = "prod_400"
const b64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)))

async function setup(name: string, credits = 1) {
  const fake = fakeLauncher()
  const env = {
    ...workerEnv,
    POLAR_API: "https://polar.test",
    POLAR_PRODUCT_ID: PRODUCT,
    POLAR_ACCESS_TOKEN: "test-token",
    POLAR_WEBHOOK_SECRET: `whsec_${btoa(SECRET_BYTES)}`,
  } as unknown as Env
  const { key_id: keyId, key } = await issueKey(fake, { credits })
  const linked = await linkUser(fake, keyId, `user_${name}`)
  expect(linked.status, JSON.stringify(linked.body)).toBe(200)
  const now = Date.now()
  const cookie = await signedIn(name)
  const page = (method: string, path: string, over: { env?: typeof env; origin?: string } = {}) =>
    handle(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: { cookie, "accept-language": "ru", ...(method === "POST" ? { origin: over.origin ?? ORIGIN } : {}) },
        ...(method === "POST" ? { body: new FormData() } : {}),
      }),
      over.env ?? env,
      fake,
      now + 1_000,
      fake.prove,
    )
  // Первый заход нового счёта показывает окно подключения, а не запрошенную страницу.
  await page("GET", "/account/plans")
  const order = (over: Record<string, unknown> = {}) => ({
    id: `ord-${name}`,
    status: "paid",
    product_id: PRODUCT,
    net_amount: 2000,
    refunded_amount: 0,
    metadata: { key_id: keyId },
    ...over,
  })
  const notify = async (
    type: string,
    data: unknown,
    over: { secret?: string; at?: number; fake?: typeof fake; env?: typeof env } = {},
  ) => {
    const body = JSON.stringify({ type, timestamp: "2026-12-23T00:00:00Z", data })
    const timestamp = String(Math.floor((over.at ?? now) / 1000))
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(over.secret ?? SECRET_BYTES),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    )
    const signature = b64(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`evt.${timestamp}.${body}`)))
    const used = over.fake ?? fake
    return handle(
      new Request(`${ORIGIN}/polar/webhook`, {
        method: "POST",
        body,
        headers: {
          "webhook-id": "evt",
          "webhook-timestamp": timestamp,
          "webhook-signature": `v1,AAAA v1,${signature}`,
        },
      }),
      over.env ?? env,
      used,
      now,
      used.prove,
    )
  }
  const rows = () =>
    db
      .select({ ref: ledger.ref, amount: ledger.amount })
      .from(ledger)
      .where(and(eq(ledger.keyId, keyId), ne(ledger.ref, "issue")))
      .orderBy(asc(ledger.id))
  return {
    fake,
    env,
    key,
    keyId,
    userId: `user_${name}`,
    page,
    order,
    notify,
    rows,
    now,
    balance: () => balanceOf(db, keyId),
  }
}

afterEach(() => vi.unstubAllGlobals())

describe("уведомления Polar", () => {
  it("оплата начисляет кредиты один раз", async () => {
    const s = await setup("polarPaid")
    expect((await s.notify("order.paid", s.order())).status).toBe(202)
    expect((await s.notify("order.paid", s.order())).status).toBe(202)
    expect(await s.rows()).toEqual([{ ref: "polar:ord-polarPaid", amount: 400 }])
  })

  it("налог внутри цены не мешает: полный возврат забирает весь пакет", async () => {
    const s = await setup("polarTax")
    const taxed = { net_amount: 1667 }
    await s.notify("order.paid", s.order(taxed))
    expect(await s.balance()).toBe(401)
    await s.notify("order.refunded", s.order({ ...taxed, status: "refunded", refunded_amount: 1666 }))
    expect(await s.balance()).toBe(1)
  })

  it("код скидки на 100 % не уменьшает кредиты", async () => {
    const s = await setup("polarFree")
    await s.notify("order.paid", s.order({ net_amount: 0 }))
    expect(await s.balance()).toBe(401)
  })

  it("чужая подпись, старое время и отсутствие подписи — 403 без начисления", async () => {
    const s = await setup("polarForged")
    expect((await s.notify("order.paid", s.order(), { secret: "another-secret" })).status).toBe(403)
    expect((await s.notify("order.paid", s.order(), { at: s.now - 301_000 })).status).toBe(403)
    const bare = await call(s.fake, "POST", "/polar/webhook", {
      body: { type: "order.paid", data: s.order() },
      env: {
        ...workerEnv,
        POLAR_API: "x",
        POLAR_PRODUCT_ID: PRODUCT,
        POLAR_ACCESS_TOKEN: "x",
        POLAR_WEBHOOK_SECRET: `whsec_${btoa(SECRET_BYTES)}`,
      } as never,
    })
    expect(bare.status).toBe(403)
    expect(await s.rows()).toEqual([])
  })

  it("чужой пакет, неизвестный счёт и другое событие ничего не начисляют", async () => {
    const s = await setup("polarOther")
    expect((await s.notify("order.paid", s.order({ product_id: "prod_old" }))).status).toBe(202)
    expect((await s.notify("order.paid", s.order({ metadata: { key_id: "key_none" } }))).status).toBe(202)
    expect((await s.notify("order.paid", s.order({ metadata: {} }))).status).toBe(202)
    expect((await s.notify("customer.created", { id: "c" })).status).toBe(202)
    expect(await s.rows()).toEqual([])
  })

  it("модель не ответила — 503, и повтор доставки начисляет", async () => {
    const s = await setup("polarDown")
    expect((await s.notify("order.paid", s.order(), { fake: withCreditsDown(s.fake) })).status).toBe(503)
    expect((await s.notify("order.paid", s.order())).status).toBe(202)
    expect(await s.balance()).toBe(401)
  })

  it("возвраты по частям забирают свою долю, повтор — ничего", async () => {
    const s = await setup("polarParts")
    await s.notify("order.paid", s.order())
    await s.notify("order.refunded", s.order({ refunded_amount: 500 }))
    await s.notify("order.refunded", s.order({ refunded_amount: 500 }))
    expect(await s.balance()).toBe(301)
    await s.notify("order.refunded", s.order({ refunded_amount: 2000 }))
    // Запоздавшее первое уведомление о возврате ничего не меняет.
    await s.notify("order.refunded", s.order({ refunded_amount: 500 }))
    expect(await s.rows()).toEqual([
      { ref: "polar:ord-polarParts", amount: 400 },
      { ref: "polar:ord-polarParts:returned:100", amount: -100 },
      { ref: "polar:ord-polarParts:returned:400", amount: -300 },
    ])
  })

  it("возврат раньше оплаты не оставляет кредитов", async () => {
    const s = await setup("polarEarly", 7)
    await s.notify("order.refunded", s.order({ refunded_amount: 2000 }))
    await s.notify("order.paid", s.order())
    expect(await s.balance()).toBe(7)
  })
})

describe("что нашло ревью", () => {
  const lost = (orderId: string, status = "lost") => ({ id: "dsp", status, order_id: orderId, amount: 2000 })

  it("оплата удалённого счёта: кредитов нет, оператору одно обращение", async () => {
    const s = await setup("polarClosed")
    await deleteAccount(s.env, s.fake.launcher, db, s.fake.credits, { keyId: s.keyId, userId: s.userId }, s.now)
    for (const _ of [1, 2]) expect((await s.notify("order.paid", s.order())).status).toBe(202)
    expect((await s.notify("order.refunded", s.order({ status: "refunded", refunded_amount: 2000 }))).status).toBe(202)
    expect(await s.rows()).toEqual([])
    const appeals = await db.select({ message: feedback.message }).from(feedback).where(eq(feedback.keyId, s.keyId))
    expect(appeals).toHaveLength(1)
    expect(appeals[0]!.message).toContain("ord-polarClosed")
  })

  it("возврат во время прогона ждёт его конца и забирает всё неистраченное", async () => {
    const s = await setup("polarRun")
    await s.notify("order.paid", s.order())
    const started = await startRun(s.fake, s.key, "polar-run", spec({ smoke: true }), s.now)
    expect(started.status, JSON.stringify(started.body)).toBe(202)
    const refunded = s.order({ status: "refunded", refunded_amount: 2000 })
    const before = await s.balance()
    expect((await s.notify("order.refunded", refunded)).status).toBe(503)
    expect(await s.balance()).toBe(before)
    const stopped = await call(s.fake, "POST", `/admin/runs/${started.body.id}/stop`, { token: OPERATOR })
    expect(stopped.status, JSON.stringify(stopped.body)).toBe(200)
    expect((await s.notify("order.refunded", refunded)).status).toBe(202)
    expect(await s.balance()).toBeLessThanOrEqual(1)
  })

  it("проигранный спор забирает кредиты один раз; открытый и чужой — ничего", async () => {
    const s = await setup("polarDispute")
    await s.notify("order.paid", s.order())
    expect((await s.notify("dispute.updated", lost("ord-polarDispute", "needs_response"))).status).toBe(202)
    expect((await s.notify("dispute.updated", lost("ord-unknown"))).status).toBe(202)
    expect(await s.balance()).toBe(401)
    for (const _ of [1, 2]) await s.notify("dispute.updated", lost("ord-polarDispute"))
    await s.notify("order.refunded", s.order({ status: "refunded", refunded_amount: 2000 }))
    expect(await s.balance()).toBe(1)
  })

  it("без ключа API продажи нет, а оплаченные заказы доходят; пробелы в секрете не мешают", async () => {
    const s = await setup("polarStop")
    const stopped = { ...s.env, POLAR_ACCESS_TOKEN: "", POLAR_WEBHOOK_SECRET: ` whsec_${btoa(SECRET_BYTES)}\n` }
    expect((await s.page("POST", "/account/settings/topup", { env: stopped as never })).status).toBe(404)
    expect((await s.notify("order.paid", s.order(), { env: stopped as never })).status).toBe(202)
    expect(await s.balance()).toBe(401)
  })

  it("с истёкшей сессией кнопка не открывает оплату, а ведёт обратно в настройки", async () => {
    const s = await setup("polarExpired")
    const response = await handle(
      new Request(`${ORIGIN}/account/settings/topup`, { method: "POST", headers: { origin: ORIGIN } }),
      s.env,
      s.fake,
      s.now,
      s.fake.prove,
    )
    expect(response.status).toBe(401)
    expect(response.headers.get("location")).toBeNull()
    expect(await response.text()).toContain('href="/account/settings?tab=billing"')
  })
})

describe("кнопка «Пополнить»", () => {
  it("открывает страницу оплаты для своего счёта", async () => {
    const s = await setup("polarButton")
    const sent: Array<{ url: string; body: any; auth: string | null }> = []
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      sent.push({ url: request.url, body: await request.json(), auth: request.headers.get("authorization") })
      return Response.json({ id: "co", url: "https://sandbox.polar.sh/checkout/co" }, { status: 201 })
    })
    expect(await (await s.page("GET", "/account/settings?tab=billing")).text()).toContain("Пополнить на $20")
    const response = await s.page("POST", "/account/settings/topup")
    expect(response.status).toBe(303)
    expect(response.headers.get("location")).toBe("https://sandbox.polar.sh/checkout/co")
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      url: "https://polar.test/v1/checkouts/",
      auth: "Bearer test-token",
      body: { products: [PRODUCT], metadata: { key_id: s.keyId } },
    })
    expect((await s.page("POST", "/account/settings/topup", { origin: "https://evil.example" })).status).toBe(403)
  })

  it("после оплаты токен покупателя Polar не остаётся в адресе", async () => {
    const s = await setup("polarReturn")
    const response = await s.page("GET", "/account/settings?tab=billing&customer_session_token=polar_cst_x")
    expect(response.status).toBe(303)
    expect(response.headers.get("location")).toBe("/account/settings?tab=billing")
  })

  it("частые нажатия не исчерпывают общий предел Polar", async () => {
    const s = await setup("polarFlood")
    const limited = { ...s.env, RUNS_LIMIT: { limit: async () => ({ success: false }) } }
    vi.stubGlobal("fetch", async () => {
      throw new Error("Polar не должен вызываться")
    })
    expect((await s.page("POST", "/account/settings/topup", { env: limited as never })).status).toBe(429)
  })

  it("при сбое Polar говорит, что деньги не списаны", async () => {
    const s = await setup("polarFail")
    vi.stubGlobal("fetch", async () => new Response("nope", { status: 500 }))
    const response = await s.page("POST", "/account/settings/topup")
    expect(response.status).toBe(502)
    expect(await response.text()).toContain("деньги не списаны")
  })

  it("показывает покупку и возврат денег в истории", async () => {
    const s = await setup("polarHistory")
    await s.notify("order.paid", s.order())
    await s.notify("order.refunded", s.order({ refunded_amount: 500 }))
    const html = await (await s.page("GET", "/account/settings?tab=billing")).text()
    expect(html).toContain("Покупка")
    expect(html).toContain("Возврат денег")
    expect(html).toContain("−$5.00")
  })

  it("без настроек Polar нет ни кнопки, ни адресов", async () => {
    const s = await setup("polarOff")
    const off = { env: workerEnv }
    expect(await (await s.page("GET", "/account/settings?tab=billing", off)).text()).not.toContain("Пополнить")
    expect((await s.page("POST", "/account/settings/topup", off)).status).toBe(404)
    expect((await s.notify("order.paid", s.order(), off)).status).toBe(404)
  })
})
