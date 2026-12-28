// slo.finish-webhook: извещение об исходе — постановка, подпись, повторы, запрет внутренних адресов.
import { env } from "cloudflare:workers"
import { afterEach, describe, expect, it } from "vitest"
import { webhookDeliveries, webhooks } from "../src/db"
import { isPrivateAddress } from "../src/rules"
import { deliverWebhooks } from "../src/webhooks"
import { call, db, fakeLauncher, issueKey, startRun, summary } from "./helpers"

const HOOK = "https://ci.example.com/hooks/load"
const MINUTE = 60_000

const answer = (status: number) => new Response(status === 204 ? null : "target says hi", { status })

type Got = { url: string; signature: string; body: any; raw: string; redirect: string | undefined }

/** Свой приёмник: отвечает кодами по очереди (последний повторяется), имена разрешает из `dns`. */
function receiver(codes: number[], dns: Record<string, string[]> = { "ci.example.com": ["93.184.216.34"] }) {
  const got: Got[] = []
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname === "cloudflare-dns.com") {
      const type = url.searchParams.get("type")
      const wanted = (dns[url.searchParams.get("name") ?? ""] ?? []).filter(
        (ip) => ip.includes(":") === (type === "AAAA"),
      )
      return Response.json({ Answer: wanted.map((data) => ({ type: type === "AAAA" ? 28 : 1, data })) })
    }
    const raw = String(init?.body)
    const signature = new Headers(init?.headers).get("CapacityLab-Signature") ?? ""
    got.push({ url: url.href, signature, body: JSON.parse(raw), raw, redirect: init?.redirect })
    return answer(codes[Math.min(got.length, codes.length) - 1]!)
  }) as typeof fetch
  return { got, fetcher, dns }
}

const hmac = async (secret: string, text: string) => {
  const bytes = new TextEncoder()
  const key = await crypto.subtle.importKey("raw", bytes.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ])
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes.encode(text)))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
}

const account = async (web: ReturnType<typeof receiver>, over: Record<string, unknown> = {}) => {
  const fake = { ...fakeLauncher(), fetcher: web.fetcher }
  const { key } = await issueKey(fake, over)
  const set = await call(fake, "PUT", "/me/webhook", { token: key, body: { url: HOOK }, now: Date.now() - MINUTE })
  expect(set.status).toBe(200)
  return { fake, key, secret: set.body.secret as string }
}

const finished = async (fake: ReturnType<typeof fakeLauncher>, key: string, body: unknown = summary, exit = "0") => {
  const run = await startRun(fake, key, crypto.randomUUID())
  const token = fake.state.started.at(-1)!.runToken
  await call(fake, "GET", `/runs/${run.body.id}/job`, { token })
  expect(
    (
      await call(fake, "PUT", `/runs/${run.body.id}/result`, {
        token,
        body,
        headers: { "x-capacitylab-exit-code": exit },
      })
    ).status,
  ).toBe(200)
  return run.body.id as string
}

const journal = async (fake: ReturnType<typeof fakeLauncher>, key: string) =>
  (await call(fake, "GET", "/me/webhook", { token: key })).body.deliveries

describe("извещение об исходе", () => {
  // Cron отправляет доставки всех счетов: недоставленное одного теста не должно прийти в другой.
  afterEach(async () => {
    await db.batch([db.delete(webhookDeliveries), db.delete(webhooks)])
  })

  it("500, 500, 200: три попытки с одним delivery_id, подпись сходится", async () => {
    const web = receiver([500, 500, 200])
    const { fake, key, secret } = await account(web)
    const id = await finished(fake, key)
    const now = Date.now()
    // Worker упал сразу после закрытия: событие ставит и отправляет следующий тик.
    await deliverWebhooks(env, web.fetcher, now)
    await deliverWebhooks(env, web.fetcher, now + MINUTE / 2)
    expect(web.got).toHaveLength(1)
    await deliverWebhooks(env, web.fetcher, now + MINUTE)
    await deliverWebhooks(env, web.fetcher, now + 6 * MINUTE)
    await deliverWebhooks(env, web.fetcher, now + 600 * MINUTE)
    expect(web.got.map((one) => one.body.delivery_id)).toEqual([`dlv_${id}`, `dlv_${id}`, `dlv_${id}`])
    for (const { raw, signature, redirect } of web.got) {
      const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(signature)!
      expect(v1).toBe(await hmac(secret, `${t}.${raw}`))
      expect(redirect).toBe("manual")
    }
    const verdict = (await call(fake, "GET", `/runs/${id}/verdict`, { token: key })).body
    expect(web.got[0]!.body).toEqual({
      schema: "capacitylab.webhook/1",
      delivery_id: `dlv_${id}`,
      sent_at: new Date(now).toISOString(),
      event: "run.finished",
      run_id: id,
      outcome: verdict.outcome,
      exit_code: verdict.exit_code,
      failed_conditions: expect.any(Array),
      report_url: expect.stringContaining(`/reports/${id}`),
    })
    expect(await journal(fake, key)).toMatchObject([{ status: "delivered", attempts: 3, last_status: 200, run_id: id }])
    // Чужой ключ доставок не видит.
    expect(await journal(fake, (await issueKey(fake)).key)).toEqual([])
  })

  it("после шести неудач — failed, 302 не исполняется", async () => {
    const web = receiver([302])
    const { fake, key } = await account(web)
    await finished(fake, key)
    let now = Date.now()
    for (const pause of [0, 1, 5, 30, 120, 360, 1000]) await deliverWebhooks(env, web.fetcher, (now += pause * MINUTE))
    expect(web.got.map((one) => one.url)).toEqual(Array(6).fill(HOOK))
    expect(await journal(fake, key)).toMatchObject([{ status: "failed", attempts: 6, last_status: 302 }])
  })

  it("имя ведёт на служебный адрес: запрос не уходит", async () => {
    for (const ip of ["169.254.169.254", "10.1.2.3", "::1", "fd00::1", "::ffff:10.0.0.1"]) {
      const web = receiver([200], { "ci.example.com": ["93.184.216.34", ip] })
      const { fake, key } = await account(web)
      await finished(fake, key)
      await deliverWebhooks(env, web.fetcher, Date.now())
      expect(web.got, ip).toEqual([])
      expect(await journal(fake, key)).toMatchObject([{ status: "pending", last_error: "private_address" }])
    }
    expect(isPrivateAddress("2606:4700::6810:84e5")).toBe(false)
    expect(isPrivateAddress("93.184.216.34")).toBe(false)
  })

  it("410 отключает адрес, новый прогон не извещается", async () => {
    const web = receiver([410])
    const { fake, key } = await account(web)
    await finished(fake, key)
    await deliverWebhooks(env, web.fetcher, Date.now())
    // Не 410, а `unresolved` здесь — машина не успела ответить за срок разбора имени, а не ошибка отключения.
    expect(await journal(fake, key)).toMatchObject([{ status: "failed", last_status: 410, last_error: null }])
    await finished(fake, key)
    await deliverWebhooks(env, web.fetcher, Date.now() + MINUTE)
    expect(web.got).toHaveLength(1)
    const state = (await call(fake, "GET", "/me/webhook", { token: key })).body
    expect(state.webhook.disabled_at).not.toBeNull()
    expect(state.deliveries).toMatchObject([{ status: "failed", last_status: 410 }])
  })

  it("после 410 не уходит ничего: ни второе извещение того же тика, ни повтор при оборванном теле", async () => {
    const web = receiver([410])
    const { fake, key } = await account(web)
    await finished(fake, key)
    await finished(fake, key)
    await deliverWebhooks(env, web.fetcher, Date.now())
    expect(web.got).toHaveLength(1)

    const torn = receiver([410])
    const other = await account(torn)
    await finished(other.fake, other.key)
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await torn.fetcher(input, init)
      if (response.status !== 410) return response
      const body = new ReadableStream({ cancel: () => Promise.reject(new Error("connection reset")) })
      return new Response(body, { status: 410 })
    }) as typeof fetch
    await deliverWebhooks(env, fetcher, Date.now())
    await deliverWebhooks(env, fetcher, Date.now() + MINUTE)
    expect(torn.got).toHaveLength(1)
  })

  it("остановка по условию и негодный результат — свои события; у приватного отчёта нет ссылки", async () => {
    const web = receiver([200])
    const { fake, key } = await account(web, { private_reports: true })
    const lost = await finished(fake, key, { ...summary, unsent_dispatch: 600 })
    await deliverWebhooks(env, web.fetcher, Date.now())
    expect(web.got[0]!.body).toMatchObject({ event: "run.unreliable", run_id: lost, exit_code: 7 })
    expect(web.got[0]!.body).not.toHaveProperty("report_url")
    await finished(fake, key, { ...summary, failed_rate: 0.2, slo_stop: { breached: ["errors 20% > 5%"] } }, "99")
    await deliverWebhooks(env, web.fetcher, Date.now())
    expect(web.got[1]!.body).toMatchObject({ event: "run.slo_stopped", outcome: "fail", exit_code: 3 })
  })

  it("проверка отправляет сразу и без повторов; негодные адреса отвергнуты", async () => {
    const web = receiver([204, 500])
    const { fake, key } = await account(web)
    const sent = await call(fake, "POST", "/me/webhook/test", { token: key })
    expect(sent.body).toMatchObject({ status: "delivered", attempts: 1, last_status: 204 })
    expect(web.got[0]!.body).toMatchObject({ test: true, run_id: "run_test" })
    expect((await call(fake, "POST", "/me/webhook/test", { token: key })).body.status).toBe("failed")
    for (const url of [
      "http://ci.example.com/",
      "https://user:pass@ci.example.com/",
      "https://127.0.0.1/",
      "https://2130706433/",
      "https://169.254.169.254/",
      "https://[::1]/",
      "https://hooks.internal/",
      "not a url",
    ]) {
      const refused = await call(fake, "PUT", "/me/webhook", { token: key, body: { url } })
      expect([refused.status, refused.body.error.code], url).toEqual([400, "invalid_webhook_url"])
    }
    expect((await call(fake, "DELETE", "/me/webhook", { token: key })).body).toEqual({ removed: true })
    expect((await call(fake, "POST", "/me/webhook/test", { token: key })).status).toBe(404)
  })
})
