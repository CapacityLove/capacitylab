// Прогоны на своих машинах в общей истории (5.21): место на час, одна сводка, без списания и без роли базы.
import { env } from "cloudflare:workers"
import { eq } from "drizzle-orm"
import { describe, expect, it } from "vitest"
import { localUploads, runs } from "../src/db"
import { purgeAccounts, deleteAccount } from "../src/api/key-actions"
import { checkCredits } from "../src/credits-check"
import { checkRuns } from "../src/run-check"
import { reconcile, releaseMachines } from "../src/runs"
import {
  addAccessKey,
  balanceOf,
  call,
  claim,
  db,
  fakeLauncher,
  type Fake,
  issueKey,
  linkUser,
  runRow,
  signedIn,
  spec,
  startRun,
  storedSummaryOf,
  summary,
} from "./helpers"

const body = (extra: Record<string, unknown> = {}, numbers: Record<string, unknown> = {}) => ({
  status: "done",
  name: "release 4.2, стенд",
  tags: ["release"],
  target: {
    origins: ["https://shop.example.com"],
    digest: "digest-cart-v1",
    workflows: [{ id: "browse", name: "Browse", steps: 1 }],
    rps: 20,
    duration_s: 30,
    planned_iterations: 600,
    smoke: false,
  },
  summary: {
    ...summary,
    engine: { name: "blood", version: "1.2.3" },
    generator: {
      lag_p99_ms: 1,
      sched_p99_max_ms: 1,
      cpu_pct_max: 10,
      rss_max_mb: 50,
      invalid_seconds: 0,
      cpus: 8,
      memory_mb: 16_000,
    },
    ...numbers,
  },
  ...extra,
})

async function send(fake: Fake, key: string, sent: unknown = body()) {
  const place = await call(fake, "POST", "/local-runs", { token: key })
  expect(place.status).toBe(201)
  const { id, upload_token: token } = place.body as { id: string; upload_token: string }
  return { id, token, answer: await call(fake, "PUT", `/local-runs/${id}`, { token, body: sent }) }
}

describe("прогон на своей машине", () => {
  it("стоит рядом с облачными: значок в API, списке и отчёте; кредиты целы", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100 })
    const { id, answer } = await send(fake, key)
    expect(answer.status, JSON.stringify(answer.body)).toBe(200)
    expect(answer.body.status_url).toContain(`/runs/${id}`)
    const run = (await call(fake, "GET", `/runs/${id}`, { token: key })).body
    expect(run).toMatchObject({
      status: "done",
      price: 0,
      source: "own_machine",
      machine: { cpus: 8, memory_mb: 16_000 },
      name: "release 4.2, стенд",
      target: { origin: "https://shop.example.com", engine: { name: "blood", version: "1.2.3" } },
    })
    expect(run.target.region).toBeUndefined()
    const [listed] = (await call(fake, "GET", "/runs", { token: key })).body.runs
    expect(listed).toMatchObject({
      id,
      source: "own_machine",
      price: 0,
      result: { p95_ms: 88 },
      outcome: expect.any(String),
    })
    expect((await call(fake, "GET", `/runs/${id}/verdict`, { token: key })).status).toBe(200)
    expect(await balanceOf(key_id)).toBe(100)
    expect(fake.state.started).toHaveLength(0)

    await linkUser(fake, key_id, "user_localruns01")
    const cookie = await signedIn("localruns01")
    const page = async (path: string) => String((await call(fake, "GET", path, { headers: { cookie } })).body)
    expect(await page("/account/runs")).toContain("own machine")
    expect(await page(`/account/runs/${id}`)).toContain("own machine")
    const report = await page(`/reports/${id}`)
    expect(report).toContain("Run on the customer's own machine")
    expect(report).toContain("8 cores, 16000 MB of memory")
    expect(report).not.toContain("Charged")
  })

  it("токен — на одну сводку и на час; чужой и негодное тело его не тратят", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const place = (await call(fake, "POST", "/local-runs", { token: key })).body
    const put = (token: string, sent: unknown, now?: number) =>
      call(fake, "PUT", `/local-runs/${place.id}`, { token, body: sent, now })
    expect((await put("wrong", body())).status).toBe(410)
    expect((await put(place.upload_token, body(), Date.now() + 61 * 60_000)).status).toBe(410)
    for (const bad of [
      body({ price: 0 }),
      body({}, { surprise: 1 }),
      body({}, { rps_actual: 1e300 }),
      body({}, { latency_ms: { ...summary.latency_ms, p95: 1e300 } }),
      body({}, { schema: "capacitylab.summary/3" }),
    ])
      expect((await put(place.upload_token, bad)).status).toBe(400)
    expect(await runRow(place.id)).toBeUndefined()
    const both = await Promise.all([put(place.upload_token, body()), put(place.upload_token, body())])
    expect(both.map(({ status }) => status).sort()).toEqual([200, 409])
    const again = await put(place.upload_token, body())
    expect([again.status, again.body.error.code]).toEqual([409, "already_uploaded"])
    await call(fake, "DELETE", `/runs/${place.id}`, { token: key })
    expect((await put(place.upload_token, body())).status).toBe(409)
  })

  it("время и сравнение ставит сервис, а не отправитель", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const { id } = await send(
      fake,
      key,
      body({}, { started_at: "2001-01-01T00:00:00Z", noise: { runs: 5, p95: 9, operations: {}, workflows: {} } }),
    )
    expect(await storedSummaryOf(id)).not.toHaveProperty("started_at")
    expect(await storedSummaryOf(id)).not.toHaveProperty("noise")
    expect(Date.now() - (await runRow(id))!.createdAt).toBeLessThan(60_000)
  })

  it("базой облачного прогона сам не становится, а названный — может", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100 })
    const { id: local } = await send(fake, key)
    const cloud = async (idem: string, more: object = {}) => {
      const run = await startRun(fake, key, idem, { ...spec(), ...more })
      expect(run.status, JSON.stringify(run.body)).toBe(202)
      const token = fake.state.started.at(-1)!.runToken
      await claim(fake, `/runs/${run.body.id}/job`, { token })
      await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, body: summary })
      return (await storedSummaryOf(run.body.id)).previous
    }
    expect(await cloud("first")).toBeUndefined()
    expect(await cloud("named", { baseline_run_id: local })).toMatchObject({ run_id: local, explicit: true })
  })

  it("сто в день на счёт, право runs:write, сверки его не трогают, с аккаунтом удаляется", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const reader = await addAccessKey(key_id, ["runs:read"])
    expect((await call(fake, "POST", "/local-runs", { token: reader.secret })).status).toBe(403)
    const { id } = await send(fake, key)
    const now = Date.now()
    await reconcile(env, fake.launcher, fake.credits, now + 3_600_000)
    await releaseMachines(env, fake.launcher, fake.credits, now + 3_600_000)
    expect((await runRow(id))!.status).toBe("done")
    const money = await checkCredits(env.DB, fake.credits, now)
    expect(JSON.stringify(money)).not.toContain(id)
    expect(JSON.stringify(await checkRuns(env.DB, fake.credits))).not.toContain(id)
    for (let i = 1; i < 100; i++)
      await db.insert(localUploads).values({ runId: `x${i}-${key_id}`, keyId: key_id, tokenHash: "h", createdAt: now })
    const over = await call(fake, "POST", "/local-runs", { token: key })
    expect([over.status, over.body.error.code]).toEqual([429, "local_runs_limit"])
    expect((await call(fake, "POST", "/local-runs", { token: key, now: now + 25 * 3_600_000 })).status).toBe(201)

    const userId = "user_localruns02"
    await linkUser(fake, key_id, userId)
    await deleteAccount(env, fake.launcher, db, fake.credits, { keyId: key_id, userId }, now)
    await purgeAccounts(env, fake.credits, now)
    expect(await db.select().from(runs).where(eq(runs.keyId, key_id))).toEqual([])
    expect(await db.select().from(localUploads).where(eq(localUploads.keyId, key_id))).toEqual([])
    expect((await env.REPORTS.list({ prefix: `summaries/${key_id}/` })).objects).toEqual([])
  })
})
