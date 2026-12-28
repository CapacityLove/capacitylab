// report.notifications: подписки с отбором, сообщения чатов, выключение, запрет адресов — на настоящем D1.
import { env } from "cloudflare:workers"
import { afterEach, describe, expect, it } from "vitest"
import { notifications, webhookDeliveries, webhooks } from "../src/db"
import { settleOutcomes } from "../src/run-outcomes"
import { deliverWebhooks } from "../src/webhooks"
import { call, db, fakeLauncher, issueKey, spec, startRun, summary } from "./helpers"

const MINUTE = 60_000
const answer = (status: number) => new Response(status === 204 ? null : "target says hi", { status })

type Got = { url: string; signature: string; body: any; raw: string; redirect: string | undefined }

/** Свой приёмник: отвечает кодами по очереди (последний повторяется), имена разрешает из `dns`. */
function receiver(
  codes: number[],
  dns: Record<string, string[]> = {
    "ci.example.com": ["93.184.216.34"],
    "hooks.slack.com": ["93.184.216.34"],
    "inside.example.com": ["10.1.2.3"],
  },
) {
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

const finished = async (
  fake: ReturnType<typeof fakeLauncher>,
  key: string,
  body: unknown = summary,
  extra: Record<string, unknown> = {},
) => {
  const run = await startRun(fake, key, crypto.randomUUID(), { ...spec(), ...extra })
  const token = fake.state.started.at(-1)!.runToken
  await call(fake, "GET", `/runs/${run.body.id}/job`, { token })
  expect(
    (
      await call(fake, "PUT", `/runs/${run.body.id}/result`, {
        token,
        body,
        headers: { "x-capacitylab-exit-code": "0" },
      })
    ).status,
  ).toBe(200)
  return run.body.id as string
}

const account = async (web: ReturnType<typeof receiver>) => {
  const fake = { ...fakeLauncher(), fetcher: web.fetcher }
  const { key } = await issueKey(fake)
  const add = (body: Record<string, unknown>) =>
    call(fake, "POST", "/notifications", { token: key, body, now: Date.now() - MINUTE })
  return { fake, key, add }
}
const tick = async (web: ReturnType<typeof receiver>, now: number) => {
  await settleOutcomes(env, db)
  await deliverWebhooks(env, web.fetcher, now)
}
const SLACK = "https://hooks.slack.com/services/T0/B0/secretXYZW"
const HOOK = "https://ci.example.com/hooks/load"
const all = ["pass", "fail", "not_delivered", "aborted"]

describe("подписки на извещения", () => {
  afterEach(async () => {
    await db.batch([db.delete(webhookDeliveries), db.delete(notifications), db.delete(webhooks)])
  })

  it("500 трижды, потом 200: одно событие, четыре попытки; адрес наружу не отдаётся", async () => {
    const web = receiver([500, 500, 500, 200])
    const { fake, key, add } = await account(web)
    const made = await add({ kind: "webhook", url: HOOK, events: ["pass", "fail", "not_delivered", "aborted"] })
    expect(made.status).toBe(201)
    expect(made.body).toMatchObject({
      host: "ci.example.com",
      ends_with: "load",
      secret: expect.stringMatching(/^whsec_/),
    })
    expect(JSON.stringify((await call(fake, "GET", "/notifications", { token: key })).body)).not.toContain("hooks/load")
    const id = await finished(fake, key)
    const now = Date.now()
    for (const pause of [0, 1, 6, 36, 600]) await tick(web, now + pause * MINUTE)
    expect(web.got).toHaveLength(4)
    expect(new Set(web.got.map((one) => one.body.delivery_id)).size).toBe(1)
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(web.got[0]!.signature)!
    expect(v1).toBe(await hmac(made.body.secret, `${t}.${web.got[0]!.raw}`))
    expect(web.got[0]!.body).toMatchObject({
      ...{ schema: "capacitylab.webhook/1", run_id: id, p95_ms: summary.latency_ms.p95 },
      failed_rate: summary.failed_rate,
      run_url: expect.stringContaining(`/account/runs/${id}`),
    })
    const run = (await call(fake, "GET", `/runs/${id}`, { token: key })).body
    expect(run.notifications).toMatchObject([{ kind: "webhook", status: "delivered", attempts: 4, last_status: 200 }])
  })

  it("отбирает по меткам, хосту и событию; повторное закрытие и адрес счёта — свои одиночные извещения", async () => {
    const web = receiver([200])
    const { fake, key, add } = await account(web)
    await add({ kind: "slack", url: SLACK, events: ["started", ...all], tags: ["nightly"] })
    await add({ kind: "webhook", url: HOOK, events: all, hosts: ["other.example.com"] })
    await call(fake, "PUT", "/me/webhook", { token: key, body: { url: HOOK }, now: Date.now() - MINUTE })
    const first = await call(fake, "GET", "/notifications", { token: key })
    expect(first.body.notifications.map((row: { id: string }) => row.id)[0]).toBe("webhook")
    await finished(fake, key, summary, { tags: ["daily"] })
    await finished(fake, key, summary, { tags: ["nightly", "x"], name: "<!channel> & co" })
    const now = Date.now()
    await tick(web, now)
    await tick(web, now + 1)
    const chat = web.got.filter((one) => one.url === SLACK)
    // Начало и исход: по одному, сколько бы раз ни тикал cron.
    expect(chat.map((one) => / started/u.test(one.body.text)).sort()).toEqual([false, true])
    expect(chat[0]!.signature).toBe("")
    expect(chat[0]!.body.text).toContain("&lt;!channel&gt; &amp; co")
    expect(chat[0]!.body.text).toMatch(/<https:\/\/[^|]+\/account\/runs\/[^|]+\|Open the run>/u)
    expect(web.got.filter((one) => one.url === HOOK)).toHaveLength(2)
  })

  it("внутренние адреса — отказ и при создании, и при отправке", async () => {
    const web = receiver([200])
    const { fake, key, add } = await account(web)
    for (const url of [
      "https://127.0.0.1/x",
      "https://169.254.169.254/",
      "https://inside.example.com/",
      "http://ci.example.com/",
    ])
      expect({ url, status: (await add({ kind: "webhook", url })).status }).toEqual({ url, status: 400 })
    expect((await add({ kind: "email", to: ["a@example.com"] })).body.error.code).toBe("email_not_available")
    const made = await add({ kind: "webhook", url: HOOK, events: all })
    web.dns["ci.example.com"] = ["10.0.0.7"]
    await finished(fake, key)
    await tick(web, Date.now())
    expect((await call(fake, "POST", `/notifications/${made.body.id}/test`, { token: key })).body.last_error).toBe(
      "private_address",
    )
    expect(web.got).toEqual([])
  })

  it("404 не повторяется, 20 неудач подряд выключают подписку, чужая не видна", async () => {
    const web = receiver([404])
    const { fake, key, add } = await account(web)
    const { id } = (await add({ kind: "discord", url: HOOK, events: all })).body
    await finished(fake, key)
    let now = Date.now()
    await tick(web, now)
    await tick(web, (now += 60 * MINUTE))
    expect(web.got).toHaveLength(1)
    expect(web.got[0]!.body.allowed_mentions).toEqual({ parse: [] })
    await db.update(notifications).set({ failures: 19 })
    await finished(fake, key)
    await tick(web, Date.now())
    const [row] = (await call(fake, "GET", "/notifications", { token: key })).body.notifications
    expect(row.disabled_at).not.toBeNull()
    await finished(fake, key)
    await tick(web, Date.now())
    expect(web.got).toHaveLength(2)
    const other = await issueKey(fake)
    expect((await call(fake, "DELETE", `/notifications/${id}`, { token: other.key })).body.removed).toBe(false)
    expect((await call(fake, "DELETE", `/notifications/${id}`, { token: key })).body.removed).toBe(true)
  })

  it("шаблон: подстановка не дописывает полей, незнакомая — отказ; подписок не больше двадцати", async () => {
    const web = receiver([200])
    const { fake, key, add } = await account(web)
    expect((await add({ kind: "webhook", url: HOOK, template: "{secret}" })).status).toBe(400)
    await add({ kind: "webhook", url: HOOK, events: all, template: '{"text":"{name}: {outcome}","p95":{p95_ms}}' })
    await finished(fake, key, summary, { name: 'a","admin":"1' })
    await tick(web, Date.now())
    expect(web.got[0]!.body).toEqual({ text: expect.stringContaining('a","admin":"1: '), p95: summary.latency_ms.p95 })
    for (let i = 1; i < 20; i++) expect((await add({ kind: "teams", url: HOOK })).status).toBe(201)
    expect((await add({ kind: "teams", url: HOOK })).status).toBe(409)
  })
})
