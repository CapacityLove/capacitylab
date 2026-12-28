import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { launchDueSchedules } from "../src/schedules"
import {
  addAccessKey,
  call,
  fakeLauncher,
  issueKey,
  mainAccessKeyId as mainId,
  OPERATOR,
  runRow,
  scheduleRow,
  spec,
  startRun,
  type Fake,
  withCreditsDown,
} from "./helpers"

const DAY = 24 * 60 * 60 * 1000
const HARD = { maxRps: 1000, maxDurationS: 10800 }
const launch = (fake: Fake, now: number) => launchDueSchedules(env, fake, fake.prove, HARD, now)
const change = (fake: Fake, id: string, body: unknown, now?: number) =>
  call(fake, "POST", `/admin/access-keys/${id}`, { token: OPERATOR, body, now })

describe("оператор и ключи доступа", () => {
  it("GET /admin/keys показывает ключи счёта без секретов", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake)
    const ci = await addAccessKey(key_id, ["runs:write"], { expiresAt: Date.now() + DAY })
    const listed = await call(fake, "GET", "/admin/keys", { token: OPERATOR })
    const account = listed.body.keys.find((k: any) => k.key_id === key_id)
    expect(account.access_keys.map((k: any) => [k.label, k.main])).toEqual([
      ["main", true],
      ["runs:write", false],
    ])
    expect(JSON.stringify(listed.body)).not.toContain(ci.secret)
  })

  it("The operator extends an expired key: тот же секрет снова работает", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake)
    const now = Date.now()
    const expired = await addAccessKey(key_id, ["runs:read"], { expiresAt: now - 1 })
    expect((await call(fake, "GET", "/me", { token: expired.secret, now })).body.error.code).toBe("key_expired")
    const extended = await change(fake, expired.id, { expires_at: new Date(now + 30 * DAY).toISOString() }, now)
    expect([extended.status, extended.body.expires_at]).toEqual([200, new Date(now + 30 * DAY).toISOString()])
    const me = await call(fake, "GET", "/me", { token: expired.secret, now })
    expect([me.status, me.body.access_key.expires_soon]).toEqual([200, false])
    // Бессрочный — тоже можно: оператор не ограничен годом и правилом «не дольше».
    expect((await change(fake, expired.id, { expires_at: null }, now)).body.expires_at).toBeNull()
  })

  it("продление: срок в прошлом — 400, отозванный — 409, неизвестный — 404, пустое тело — 400", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake)
    const now = Date.now()
    const live = await addAccessKey(key_id, ["runs:read"])
    const revoked = await addAccessKey(key_id, ["runs:read"], { revokedAt: now - 1 })
    expect((await change(fake, live.id, { expires_at: new Date(now - DAY).toISOString() }, now)).body.error.code).toBe(
      "invalid_expiry",
    )
    const extendRevoked = await change(fake, revoked.id, { expires_at: new Date(now + DAY).toISOString() }, now)
    expect([extendRevoked.status, extendRevoked.body.error.code]).toEqual([409, "key_revoked"])
    expect((await change(fake, "ak_nope", { revoked: true })).status).toBe(404)
    expect((await change(fake, live.id, {})).status).toBe(400)
    expect(
      (await call(fake, "POST", `/admin/access-keys/${live.id}`, { token: "nope", body: { revoked: true } })).status,
    ).toBe(401)
  })

  it("отзыв одного ключа оператором останавливает его прогоны и отменяет расписания, main работает", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake, { credits: 100 })
    const ci = await addAccessKey(key_id, ["runs:write"])
    const now = Date.now()
    const ciRun = await startRun(fake, ci.secret, "ci-run", spec(), now)
    const later = await startRun(
      fake,
      ci.secret,
      "ci-later",
      { ...spec(), start_at: new Date(now + DAY).toISOString() },
      now,
    )
    const revoked = await change(fake, ci.id, { revoked: true }, now)
    expect([revoked.status, revoked.body.stopped_runs]).toEqual([200, [ciRun.body.id]])
    expect((await runRow(ciRun.body.id))!.status).toBe("stopped")
    expect((await scheduleRow(later.body.schedule.id)).status).toBe("cancelled")
    expect((await call(fake, "GET", "/me", { token: ci.secret })).body.error.code).toBe("key_revoked")
    expect((await call(fake, "GET", "/me", { token: key })).status).toBe(200)
  })

  it("отзыв счёта гасит все его ключи и отложенные запуски", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake, { credits: 100 })
    const ci = await addAccessKey(key_id, ["runs:write"])
    const now = Date.now()
    const later = await startRun(
      fake,
      ci.secret,
      "ci-later",
      { ...spec(), start_at: new Date(now + DAY).toISOString() },
      now,
    )
    expect((await call(fake, "POST", `/admin/keys/${key_id}/revoke`, { token: OPERATOR, now })).status).toBe(200)
    for (const token of [key, ci.secret])
      expect((await call(fake, "GET", "/me", { token })).body.error.code).toBe("key_revoked")
    expect(await scheduleRow(later.body.schedule.id)).toMatchObject({ status: "cancelled", request: null })
    expect(await launch(fake, now + DAY + 60_000)).toBe(0)
    expect(fake.state.started).toHaveLength(0)
  })

  // #724
  it("отзыв счёта: модель не отменила расписания — 503, прогоны всех ключей остановлены, повтор доводит дело", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake, { credits: 100 })
    const now = Date.now()
    const ci = await addAccessKey(key_id, ["runs:write"])
    const active = await Promise.all([
      startRun(fake, key, "main-active", { ...spec(), allow_overlap: true }, now),
      startRun(fake, ci.secret, "ci-active", { ...spec(), allow_overlap: true }, now),
    ])
    const start_at = new Date(now + DAY).toISOString()
    const later = await startRun(fake, ci.secret, "ci-later", { ...spec(), start_at }, now)
    const half = { ...fake, credits: { ...fake.credits, schedules: withCreditsDown(fake).credits.schedules } }
    const revoke = (through: Fake) => call(through, "POST", `/admin/keys/${key_id}/revoke`, { token: OPERATOR, now })
    expect((await revoke(half)).status).toBe(503)
    for (const run of active) expect((await runRow(run.body.id))!.status).toBe("stopped")
    expect((await scheduleRow(later.body.schedule.id)).status).toBe("scheduled")
    const again = await revoke(fake)
    expect([again.status, again.body.stopped_runs]).toEqual([200, []])
    expect(await scheduleRow(later.body.schedule.id)).toMatchObject({ status: "cancelled", request: null })
  })

  it("The operator restores a locked-out account: перевыпуск отозванного main, другие ключи не тронуты", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake, { credits: 100 })
    const now = Date.now()
    const ci = await addAccessKey(key_id, ["runs:write"])
    const ciRun = await startRun(fake, ci.secret, "ci-run", spec(), now)
    const tmp = await addAccessKey(key_id, ["runs:read"], { expiresAt: now - 1 })
    // Владелец отозвал main: ключом его уже не перевыпустить.
    expect((await call(fake, "POST", `/keys/${await mainId(key_id)}/revoke`, { token: key, now })).status).toBe(200)
    const restored = await call(fake, "POST", `/admin/keys/${key_id}/rotate`, { token: OPERATOR, now })
    expect(restored.status).toBe(200)
    const me = await call(fake, "GET", "/me", { token: restored.body.key, now })
    expect([me.status, me.body.access_key]).toMatchObject([
      200,
      { main: true, expires_at: null, scopes: ["runs:read", "runs:write", "settings:write", "keys:manage"] },
    ])
    expect((await call(fake, "GET", "/me", { token: key, now })).body.error.code).toBe("invalid_key")
    // Прогон ключа ci идёт, истёкший ключ так и остался истёкшим.
    expect((await runRow(ciRun.body.id))!.status).not.toBe("stopped")
    expect((await call(fake, "GET", "/me", { token: tmp.secret, now })).body.error.code).toBe("key_expired")
  })

  it("перевыпуск у отозванного счёта — 409 key_revoked", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake)
    await call(fake, "POST", `/admin/keys/${key_id}/revoke`, { token: OPERATOR })
    const refused = await call(fake, "POST", `/admin/keys/${key_id}/rotate`, { token: OPERATOR })
    expect([refused.status, refused.body.error.code]).toEqual([409, "key_revoked"])
  })
})
