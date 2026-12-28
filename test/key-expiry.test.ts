import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { advancePrograms } from "../src/program"
import { launchDueSchedules } from "../src/schedules"
import { eq } from "drizzle-orm"
import { accessKeys, runs } from "../src/db"
import {
  addAccessKey,
  balanceOf,
  call,
  db,
  fakeLauncher,
  issueKey,
  scheduleRow,
  spec,
  startRun,
  summary,
  type Fake,
  storeSummary,
} from "./helpers"

const HARD = { maxRps: 1000, maxDurationS: 10800 }
const launch = (fake: Fake, now: number) => launchDueSchedules(env, fake, fake.prove, HARD, now)
const lastUsed = async (id: string) =>
  (await db.select({ lastUsedAt: accessKeys.lastUsedAt }).from(accessKeys).where(eq(accessKeys.id, id)).get())!
    .lastUsedAt
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

describe("срок и отзыв ключа доступа", () => {
  it("истёк ровно в expires_at: 401 key_expired, другой ключ счёта видит прогоны", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake)
    const expiresAt = Date.parse("2027-01-01T00:00:00Z")
    const reader = await addAccessKey(key_id, ["runs:read"], { expiresAt })
    expect((await call(fake, "GET", "/runs", { token: reader.secret, now: expiresAt - 1 })).status).toBe(200)
    const expired = await call(fake, "GET", "/runs", { token: reader.secret, now: expiresAt })
    expect([expired.status, expired.body.error.code]).toEqual([401, "key_expired"])
    expect((await call(fake, "GET", "/runs", { token: key, now: expiresAt })).status).toBe(200)
  })

  it("отозванный ключ — 401 key_revoked, даже если он и истёк; неизвестный — invalid_key", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake)
    const now = Date.now()
    const revoked = await addAccessKey(key_id, ["runs:read"], { revokedAt: now - DAY, expiresAt: now - HOUR })
    const refused = await call(fake, "GET", "/me", { token: revoked.secret, now })
    expect([refused.status, refused.body.error.code]).toEqual([401, "key_revoked"])
    expect((await call(fake, "GET", "/me", { token: "cl_unknown", now })).body.error.code).toBe("invalid_key")
  })

  it("last_used_at: первая запись, затем не чаще раза в час", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake)
    const t0 = Date.parse("2026-12-12T10:00:00Z")
    const { id, secret } = await addAccessKey(key_id, ["runs:read"])
    expect(await lastUsed(id)).toBeNull()
    await call(fake, "GET", "/runs", { token: secret, now: t0 })
    expect(await lastUsed(id)).toBe(t0)
    await call(fake, "GET", "/runs", { token: secret, now: t0 + HOUR - 1 })
    expect(await lastUsed(id)).toBe(t0)
    await call(fake, "GET", "/runs", { token: secret, now: t0 + HOUR + 1 })
    expect(await lastUsed(id)).toBe(t0 + HOUR + 1)
  })

  it("GET /me: access_key ключа main, expires_soon за 7 дней", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake)
    const now = Date.now()
    const main = (await call(fake, "GET", "/me", { token: key, now })).body.access_key
    expect(main).toMatchObject({
      label: "main",
      main: true,
      expires_at: null,
      expires_soon: false,
      scopes: ["runs:read", "runs:write", "settings:write", "keys:manage"],
    })
    expect(main.id).toMatch(/^ak_/)
    const soon = await addAccessKey(key_id, ["runs:read"], { expiresAt: now + 3 * DAY })
    expect((await call(fake, "GET", "/me", { token: soon.secret, now })).body.access_key).toMatchObject({
      main: false,
      scopes: ["runs:read"],
      expires_at: new Date(now + 3 * DAY).toISOString(),
      expires_soon: true,
    })
    const later = await addAccessKey(key_id, ["runs:read"], { expiresAt: now + 30 * DAY })
    expect((await call(fake, "GET", "/me", { token: later.secret, now })).body.access_key.expires_soon).toBe(false)
  })

  it("отложенный запуск с истёкшим к start_at ключом не стартует: failed key_expired, без списания", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake, { credits: 10 })
    const now = Date.parse("2026-12-12T10:00:00Z")
    const writer = await addAccessKey(key_id, ["runs:write"], { expiresAt: now + 30 * 60_000 })
    const queued = await startRun(fake, writer.secret, "later", { ...spec(), start_at: "2026-12-12T11:00:00Z" }, now)
    expect(queued.status).toBe(202)
    expect(await launch(fake, Date.parse("2026-12-12T11:00:30Z"))).toBe(1)
    expect(await scheduleRow(queued.body.schedule.id)).toMatchObject({
      status: "failed",
      errorCode: "key_expired",
      runId: null,
      request: null,
    })
    expect(fake.state.started).toHaveLength(0)
    expect(await balanceOf(key_id)).toBe(10)
    // Повторов нет: следующий тик ничего не делает.
    expect(await launch(fake, Date.parse("2026-12-12T11:01:30Z"))).toBe(0)
  })

  it("шаг программы, чей ключ отозван, не стартует: failed key_revoked", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const writer = await addAccessKey(key_id, ["runs:write"])
    const now = Date.now()
    const body = spec({
      rps: 30,
      duration_s: 90,
      extraSpec: {
        stopConditions: { windowSeconds: 20, conditions: [{ label: "all requests", bounds: [], errorRatio: 0.05 }] },
      },
    })
    const scenario = (body.spec as any).scenarios[0]
    scenario.startRate = 10000
    scenario.stages = [
      { duration: "30s", target: 10000 },
      { duration: "30s", target: 20000 },
      { duration: "30s", target: 30000 },
    ]
    const template = spec({
      rps: 10,
      duration_s: 120,
      extraSpec: {
        stopConditions: { windowSeconds: 20, conditions: [{ label: "all requests", bounds: [], errorRatio: 0.05 }] },
      },
    }).spec
    const queued = await startRun(
      fake,
      writer.secret,
      "prog",
      { ...body, program: { steps: [{ kind: "confirm", ratio: 0.7, mix: { browse: 1 }, spec: template }] } },
      now,
    )
    expect(queued.status).toBe(202)
    await launch(fake, now + 1_000)
    const search = await scheduleRow(queued.body.schedule.id)
    const stage = (id: string, from: number, to: number, failed = 0) => ({
      id,
      duration_s: 30,
      start_rps: from,
      target_rps: to,
      requests: ((from + to) / 2) * 30,
      business_operations: ((from + to) / 2) * 30,
      failed_rate: failed,
      latency_ms: { med: 50, p95: 80, p99: 90 },
    })
    const result = {
      ...summary,
      failed_rate: 0,
      duration_s: 90,
      stages: [stage("stage_1", 10, 10), stage("stage_2", 10, 20), stage("stage_3", 20, 30, 0.2)],
      slo_stop: { stage_id: "stage_3", breached: ["all requests: errors 20% >= 5%"] },
    }
    await db
      .update(runs)
      .set({ status: "done", ...(await storeSummary(search.runId!, result)), finishedAt: now })
      .where(eq(runs.id, search.runId!))
    expect(await advancePrograms(env, fake.credits, now + 2_000)).toBe(1)
    const confirmId = (await scheduleRow(queued.body.schedule.id)).nextId!
    expect((await scheduleRow(confirmId)).accessKeyId).toBe(writer.id)
    await db
      .update(accessKeys)
      .set({ revokedAt: now + 2_500 })
      .where(eq(accessKeys.id, writer.id))
    const started = fake.state.started.length
    await launch(fake, now + 3_000)
    expect(await scheduleRow(confirmId)).toMatchObject({ status: "failed", errorCode: "key_revoked", runId: null })
    expect(fake.state.started).toHaveLength(started)
  })
})
