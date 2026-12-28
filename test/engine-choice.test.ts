import { env } from "cloudflare:workers"
import { afterEach, describe, expect, it } from "vitest"
import { cloudEngineOf } from "../shared/requirements"
import { keyEngines } from "../src/db"
import { launchDueSchedules } from "../src/schedules"
import { stopRun } from "../src/runs"
import {
  balanceOf,
  call,
  db,
  fakeLauncher,
  issueKey,
  mainAccessKeyId,
  OPERATOR,
  runRow,
  spec,
  wireBodyOf,
  type Fake,
} from "./helpers"

// Движок на ключ доступа: в настройках сервиса BLOOD_IMAGE пуст, движок выключен.
const BLOOD = "registry.fly.io/capacitylab-gen:blood-0.4.0"
const withBlood = { ...env, BLOOD_IMAGE: BLOOD } as unknown as typeof env
const HARD = { maxRps: 1000, maxDurationS: 10800 }

const setEngine = async (fake: Fake, id: string, engine: string, on = withBlood) =>
  call(fake, "POST", `/admin/access-keys/${id}/engine`, { token: OPERATOR, body: { engine }, env: on })

const start = (fake: Fake, key: string, body: Record<string, unknown> = spec(), on = withBlood) =>
  call(fake, "POST", "/runs", {
    token: key,
    body: wireBodyOf(body),
    headers: { "idempotency-key": crypto.randomUUID() },
    env: on,
  })

/** План, которому нужна возможность Blood. */
const needing = (requires: string[]) => {
  const body = wireBodyOf(spec()) as Record<string, unknown>
  return { ...body, spec: { ...(body.spec as object), requires } }
}

const keyOnBlood = async (fake: Fake) => {
  const issued = await issueKey(fake, { credits: 100, max_concurrent_runs: 10 })
  const id = await mainAccessKeyId(issued.key_id)
  expect((await setEngine(fake, id, "blood")).status).toBe(200)
  return { ...issued, id }
}

afterEach(async () => {
  await db.delete(keyEngines)
})

describe("движок на ключ доступа", () => {
  it("по умолчанию Go: образ не переопределён, в прогоне назван движок и тег", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await start(fake, key)
    expect(run.status, JSON.stringify(run.body)).toBe(202)
    expect(fake.state.started[0]!.image).toBeUndefined()
    expect(run.body.target.engine).toEqual({ name: "go", version: env.FLY_IMAGE.split(":").at(-1) })
    expect((await call(fake, "GET", "/me", { token: key, env: withBlood })).body.engine).toBeUndefined()
  })

  it("подтверждение нужно каждому адресу цели, а не только первому", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await keyOnBlood(fake)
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

  it("переключение Go → Blood → Go не трогает принятые прогоны", async () => {
    const fake = fakeLauncher()
    const { key, id } = await keyOnBlood(fake)
    const blood = await start(fake, key, { ...spec(), allow_overlap: true })
    expect(blood.status, JSON.stringify(blood.body)).toBe(202)
    expect(fake.state.started.at(-1)!.image).toBe(BLOOD)
    expect(blood.body.target.engine).toEqual({ name: "blood", version: "blood-0.4.0" })
    expect((await call(fake, "GET", "/me", { token: key, env: withBlood })).body.engine).toBe("blood")

    expect((await setEngine(fake, id, "go")).body).toMatchObject({ id, engine: "go" })
    const go = await start(fake, key, { ...spec(), allow_overlap: true })
    expect(go.status, JSON.stringify(go.body)).toBe(202)
    expect(fake.state.started.at(-1)!.image).toBeUndefined()

    const kept = await call(fake, "GET", `/runs/${blood.body.id}`, { token: key, env: withBlood })
    expect(kept.body.target.engine.name).toBe("blood")
    expect(kept.body.status).toBe("starting")
    expect(fake.state.destroyed).toEqual([])
    // Остановка идёт прежним путём: машины этого прогона, деньги назад.
    await stopRun(withBlood, fake.launcher, fake.credits, (await runRow(blood.body.id))!, Date.now())
    expect([...new Set(fake.state.destroyed)]).toEqual([blood.body.id])
  })

  it("допуск сверяет план со списком движка ключа: и прогон, и предпросмотр", async () => {
    const fake = fakeLauncher()
    const plain = await issueKey(fake)
    const { key, key_id } = await keyOnBlood(fake)
    const body = needing(["http.redirects"])
    const post = (token: string, path: string, sent: unknown) =>
      call(fake, "POST", path, {
        token,
        body: sent,
        headers: { "idempotency-key": crypto.randomUUID() },
        env: withBlood,
      })
    const refused = await post(plain.key, "/runs", body)
    expect([refused.status, refused.body.error.code]).toEqual([422, "unsupported_capability"])
    expect((await post(plain.key, "/plans/preview", body)).status).toBe(422)
    expect((await post(key, "/plans/preview", body)).status).toBe(200)
    expect((await post(key, "/runs", body)).status).toBe(202)
    // Брокеры и базы — только на своих машинах, даже если движок их умеет.
    const before = await balanceOf(key_id)
    const broker = await post(key, "/runs", needing(["messaging.mqtt-publish"]))
    expect([broker.status, broker.body.error.capabilities ?? broker.body.error.details?.capabilities]).toEqual([
      422,
      ["messaging.mqtt-publish"],
    ])
    expect(await balanceOf(key_id)).toBe(before)
  })

  it("расписание: движок решается в момент запуска, по ключу, которым его поставили", async () => {
    const fake = fakeLauncher()
    const { key, id } = await keyOnBlood(fake)
    const now = Date.now()
    const at = new Date(now + 120_000).toISOString()
    for (const engine of ["blood", "go"]) {
      const placed = await start(fake, key, { ...spec(), start_at: at, allow_overlap: true })
      expect(placed.status, JSON.stringify(placed.body)).toBe(202)
      await setEngine(fake, id, engine)
      await launchDueSchedules(withBlood, fake, fake.prove, HARD, now + 121_000)
      expect(fake.state.started.at(-1)!.image).toBe(engine === "blood" ? BLOOD : undefined)
    }
  })

  it("без BLOOD_IMAGE движок не включить, а включённый прежде ключ идёт на Go", async () => {
    const fake = fakeLauncher()
    const { key, id } = await keyOnBlood(fake)
    const refused = await setEngine(fake, id, "blood", env)
    expect([refused.status, refused.body.error.code]).toEqual([409, "engine_unavailable"])
    const run = await start(fake, key, spec(), env)
    expect(run.status).toBe(202)
    expect(fake.state.started[0]!.image).toBeUndefined()
    expect(run.body.target.engine.name).toBe("go")
  })

  it("static_egress и регионы агентов остаются на Go", async () => {
    const fake = fakeLauncher()
    const fixed = await issueKey(fake, { static_egress: true, credits: 100 })
    const refused = await setEngine(fake, await mainAccessKeyId(fixed.key_id), "blood")
    expect(refused.body.error.code).toBe("engine_unavailable")
    const { key } = await keyOnBlood(fake)
    const agents = { ...withBlood, AGENT_REGIONS: "mow" } as unknown as typeof env
    const run = await start(fake, key, { ...spec(), region: "mow" }, agents)
    expect(run.status, JSON.stringify(run.body)).toBe(202)
    expect(run.body.target.engine.name).toBe("go")
  })

  it("engines/reset возвращает все ключи на Go; чужой и отозванный ключ — отказ", async () => {
    const fake = fakeLauncher()
    const first = await keyOnBlood(fake)
    const second = await keyOnBlood(fake)
    const reset = await call(fake, "POST", "/admin/engines/reset", { token: OPERATOR, env: withBlood })
    expect(reset.body.reset.sort()).toEqual([first.id, second.id].sort())
    await start(fake, first.key)
    expect(fake.state.started[0]!.image).toBeUndefined()
    expect((await setEngine(fake, "ak_none", "blood")).status).toBe(404)
    expect((await setEngine(fake, first.id, "rust")).status).toBe(400)
    const byClient = await call(fake, "POST", `/admin/access-keys/${first.id}/engine`, {
      token: first.key,
      body: { engine: "blood" },
      env: withBlood,
    })
    expect(byClient.status).toBe(401)
    await call(fake, "POST", `/admin/keys/${first.key_id}/revoke`, { token: OPERATOR })
    expect((await setEngine(fake, first.id, "blood")).status).toBe(409)
  })

  it("облачный список Blood — без того, что работает только на своих машинах", () => {
    const { capabilities } = cloudEngineOf("blood")
    expect(capabilities).toContain("http.redirects")
    expect(capabilities.filter((id) => /^(messaging|database|other-protocol)\./u.test(id))).toEqual([])
    expect(capabilities).not.toContain("debug.tls-keylog")
  })
})
