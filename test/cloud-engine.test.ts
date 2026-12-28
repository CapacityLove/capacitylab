import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { CLOUD_ENGINE } from "../shared/requirements"
import { balanceOf, call, fakeLauncher, issueKey, spec, wireBodyOf, type Fake } from "./helpers"

const start = (fake: Fake, key: string, body: Record<string, unknown> = spec()) =>
  call(fake, "POST", "/runs", {
    token: key,
    body: wireBodyOf(body),
    headers: { "idempotency-key": crypto.randomUUID() },
  })

describe("движок облака", () => {
  it("прогон называет движок и тег его образа, /me — движок для прежних CLI", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await start(fake, key)
    expect(run.status, JSON.stringify(run.body)).toBe(202)
    expect(fake.state.started[0]!.image).toBeUndefined()
    expect(run.body.target.engine).toEqual({ name: "blood", version: env.FLY_IMAGE.split(":").at(-1) })
    expect((await call(fake, "GET", "/me", { token: key })).body.engine).toBe("blood")
  })

  it("static_egress: образ своего приложения под тем же тегом", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { static_egress: true, credits: 100 })
    const run = await start(fake, key)
    expect(run.status, JSON.stringify(run.body)).toBe(202)
    expect(fake.state.started[0]!.image).toBe(
      `registry.fly.io/${env.FLY_STATIC_APP}:${env.FLY_IMAGE.split(":").at(-1)}`,
    )
  })

  it("подтверждение нужно каждому адресу цели, а не только первому", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100 })
    const [a, b] = ["https://a.example.org", "https://b.example.org"] as const
    const balanced = (second: string) =>
      spec({ origin: a, extraSpec: { targetPools: { target: [a, second].map((url) => ({ url, weight: 1 })) } } })
    const confirm = (origin: string) =>
      fake.state.web.files.set(`${origin}/.well-known/capacitylab-verify.txt`, `capacitylab-verify=${key_id}`)
    confirm(a)
    for (const second of [b, "https://10.0.0.7", "http://b.example.org"]) {
      const refused = await start(fake, key, balanced(second))
      expect([refused.status, refused.body.error?.code], second).toEqual([403, "host_not_allowed"])
      expect(refused.body.error.message).toContain(new URL(second).host)
    }
    expect(fake.state.started).toHaveLength(0)
    confirm(b)
    const run = await start(fake, key, balanced(b))
    expect(run.status, JSON.stringify(run.body)).toBe(202)
  })

  it("допуск сверяет план со списком движка: и прогон, и предпросмотр", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100, max_concurrent_runs: 10 })
    const needing = (requires: string[]) => {
      const body = wireBodyOf(spec()) as Record<string, unknown>
      return { ...body, spec: { ...(body.spec as object), requires } }
    }
    const post = (path: string, sent: unknown) =>
      call(fake, "POST", path, { token: key, body: sent, headers: { "idempotency-key": crypto.randomUUID() } })
    expect((await post("/plans/preview", needing(["http.redirects"]))).status).toBe(200)
    expect((await post("/runs", needing(["http.redirects"]))).status).toBe(202)
    // Брокеры и базы — только на своих машинах, даже если движок их умеет.
    const before = await balanceOf(key_id)
    const broker = await post("/runs", needing(["messaging.mqtt-publish"]))
    expect([broker.status, broker.body.error.capabilities ?? broker.body.error.details?.capabilities]).toEqual([
      422,
      ["messaging.mqtt-publish"],
    ])
    expect(await balanceOf(key_id)).toBe(before)
  })

  it("облачный список — без того, что работает только на своих машинах", () => {
    const { capabilities } = CLOUD_ENGINE
    expect(capabilities).toContain("http.redirects")
    expect(capabilities.filter((id) => /^(messaging|database|other-protocol)\./u.test(id))).toEqual([])
    expect(capabilities).not.toContain("debug.tls-keylog")
  })
})
