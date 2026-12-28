import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { advancePrograms } from "../src/program"
import { launchDueSchedules } from "../src/schedules"
import { and, count, eq, gt, isNull, or } from "drizzle-orm"
import { accessKeys, runs } from "../src/db"
import {
  addAccessKey,
  balanceOf,
  call,
  db,
  fakeLauncher,
  issueKey,
  mainAccessKeyId as mainId,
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
const create = (fake: Fake, token: string, body: unknown, now?: number) =>
  call(fake, "POST", "/keys", { token, body, now })
const ALL = ["runs:read", "runs:write", "settings:write", "keys:manage"]

describe("API ключей доступа", () => {
  it("выпуск: секрет один раз, no-store; GET /keys без секретов; новый ключ работает в своих правах", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const now = Date.now()
    const issued = await create(
      fake,
      key,
      { label: "ci", scopes: ["runs:write"], expires_at: new Date(now + 30 * DAY).toISOString() },
      now,
    )
    expect(issued.status).toBe(201)
    expect(issued.headers.get("cache-control")).toBe("no-store")
    expect(issued.body).toMatchObject({ label: "ci", scopes: ["runs:write"], main: false, revoked_at: null })
    expect(issued.body.key).toMatch(/^cl_/)
    const listed = await call(fake, "GET", "/keys", { token: key })
    expect(listed.body.keys.map((k: any) => k.label)).toEqual(["main", "ci"])
    expect(JSON.stringify(listed.body)).not.toContain(issued.body.key)
    expect(listed.body.keys.every((k: any) => !("key" in k) && !("key_hash" in k))).toBe(true)
    expect((await call(fake, "GET", "/runs", { token: issued.body.key })).status).toBe(200)
    expect((await call(fake, "GET", "/keys", { token: issued.body.key })).status).toBe(403)
  })

  it("A temporary key cannot mint a permanent one", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake)
    const now = Date.now()
    const temp = await addAccessKey(key_id, ["keys:manage", "runs:write"], { expiresAt: now + 30 * DAY })
    const at = (ms: number) => new Date(now + ms).toISOString()
    const permanent = await create(fake, temp.secret, { label: "x", scopes: ["runs:read"] }, now)
    expect([permanent.status, permanent.body.error.code]).toEqual([403, "expiry_exceeds_issuer"])
    const wider = await create(
      fake,
      temp.secret,
      { label: "x", scopes: ["settings:write"], expires_at: at(10 * DAY) },
      now,
    )
    expect([wider.status, wider.body.error.code]).toEqual([403, "scope_exceeds_issuer"])
    const tooLong = await create(
      fake,
      temp.secret,
      { label: "x", scopes: ["runs:read"], expires_at: at(2 * 365 * DAY) },
      now,
    )
    expect([tooLong.status, tooLong.body.error.code]).toEqual([400, "invalid_expiry"])
    const ok = await create(fake, temp.secret, { label: "x", scopes: ["runs:read"], expires_at: at(10 * DAY) }, now)
    expect(ok.status).toBe(201)
    expect(ok.body.key).toMatch(/^cl_/)
  })

  it("порядок отказов POST /keys: запрос → срок → права → предел", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake)
    const now = Date.now()
    const narrow = await addAccessKey(key_id, ["keys:manage"])
    // Пустые права раньше срока в прошлом и раньше «шире вызывающего».
    expect(
      (
        await create(
          fake,
          narrow.secret,
          { label: "x", scopes: [], expires_at: new Date(now - DAY).toISOString() },
          now,
        )
      ).body.error.code,
    ).toBe("invalid_key_request")
    expect((await create(fake, narrow.secret, { label: "", scopes: ["runs:read"] }, now)).body.error.code).toBe(
      "invalid_key_request",
    )
    expect((await create(fake, narrow.secret, { label: "x", scopes: ["nope"] }, now)).body.error.code).toBe(
      "invalid_key_request",
    )
    expect(
      (
        await create(
          fake,
          narrow.secret,
          { label: "x", scopes: ["runs:read"], expires_at: new Date(now - DAY).toISOString() },
          now,
        )
      ).body.error.code,
    ).toBe("invalid_expiry")
    // Срок без пояса Worker прочёл бы как UTC: отказ, а не догадка.
    const zoneless = new Date(now + 10 * DAY).toISOString().slice(0, 19)
    expect(
      (await create(fake, narrow.secret, { label: "x", scopes: ["runs:read"], expires_at: zoneless }, now)).body.error
        .code,
    ).toBe("invalid_expiry")
    expect(
      (await create(fake, narrow.secret, { label: "x", scopes: ["runs:read"], expires_at: zoneless.slice(0, 10) }, now))
        .body.error.code,
    ).toBe("invalid_expiry")
    expect(
      (await create(fake, narrow.secret, { label: "x", scopes: ["runs:read"], expires_at: "tomorrow" }, now)).body.error
        .code,
    ).toBe("invalid_expiry")
    expect((await create(fake, narrow.secret, { label: "x", scopes: ["runs:read"] }, now)).body.error.code).toBe(
      "scope_exceeds_issuer",
    )
  })

  it("The 21st live key is refused; revoked and expired keys free their slots", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake)
    const now = Date.now()
    // main + 17 живых + отозванный + истёкший: живых 18.
    for (let n = 0; n < 17; n++) await addAccessKey(key_id, ["runs:read"])
    await addAccessKey(key_id, ["runs:read"], { revokedAt: now - 1 })
    await addAccessKey(key_id, ["runs:read"], { expiresAt: now - 1 })
    expect((await create(fake, key, { label: "19th", scopes: ["runs:read"] }, now)).status).toBe(201)
    expect((await create(fake, key, { label: "20th", scopes: ["runs:read"] }, now)).status).toBe(201)
    const refused = await create(fake, key, { label: "21st", scopes: ["runs:read"] }, now)
    expect([refused.status, refused.body.error.code]).toEqual([409, "too_many_keys"])
    const live = await db
      .select({ n: count() })
      .from(accessKeys)
      .where(
        and(
          eq(accessKeys.keyId, key_id),
          isNull(accessKeys.revokedAt),
          or(isNull(accessKeys.expiresAt), gt(accessKeys.expiresAt, now)),
        ),
      )
      .get()
    expect(live!.n).toBe(20)
  })

  it("A narrow key cannot rotate a wider one", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake)
    const now = Date.now()
    const ops = await addAccessKey(key_id, ["keys:manage"])
    const tmp = await addAccessKey(key_id, ALL, { expiresAt: now + 7 * DAY })
    const main = await mainId(key_id)
    const rotate = await call(fake, "POST", `/keys/${main}/rotate`, { token: ops.secret, now })
    expect([rotate.status, rotate.body.error.code]).toEqual([403, "scope_exceeds_issuer"])
    const revoke = await call(fake, "POST", `/keys/${main}/revoke`, { token: tmp.secret, now })
    expect([revoke.status, revoke.body.error.code]).toEqual([403, "expiry_exceeds_issuer"])
    expect((await call(fake, "GET", "/me", { token: key, now })).status).toBe(200)
  })

  it("чужой ключ — 404 key_not_found раньше проверки прав; ключ может отозвать себя, повторный отзыв — 200", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const other = await issueKey(fake, { label: "other" })
    const foreign = await mainId(other.key_id)
    expect((await call(fake, "POST", `/keys/${foreign}/revoke`, { token: key })).body.error.code).toBe("key_not_found")
    expect((await call(fake, "POST", `/keys/${foreign}/rotate`, { token: key })).status).toBe(404)
    const self = await create(fake, key, { label: "self", scopes: ["keys:manage"] })
    const first = await call(fake, "POST", `/keys/${self.body.id}/revoke`, { token: self.body.key })
    expect([first.status, first.body.revoked_at === null]).toEqual([200, false])
    const again = await call(fake, "POST", `/keys/${self.body.id}/revoke`, { token: key })
    expect([again.status, again.body.revoked_at]).toEqual([200, first.body.revoked_at])
    const rotate = await call(fake, "POST", `/keys/${self.body.id}/rotate`, { token: key })
    expect([rotate.status, rotate.body.error.code]).toEqual([409, "key_revoked"])
  })

  it("Revoking a key stops what it started; другой ключ работает дальше", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake, { credits: 100 })
    const ci = await create(fake, key, { label: "ci", scopes: ["runs:write"] })
    const now = Date.now()
    const ciRun = await startRun(fake, ci.body.key, "ci-run", spec(), now)
    const mainRun = await startRun(fake, key, "main-run", { ...spec(), allow_overlap: true }, now)
    const later = await startRun(
      fake,
      ci.body.key,
      "ci-later",
      { ...spec(), start_at: new Date(now + DAY).toISOString() },
      now,
    )
    expect([ciRun.status, mainRun.status, later.status]).toEqual([202, 202, 202])
    const revoked = await call(fake, "POST", `/keys/${ci.body.id}/revoke`, { token: key, now })
    expect(revoked.status).toBe(200)
    expect(revoked.body.stopped_runs).toEqual([ciRun.body.id])
    expect((await runRow(ciRun.body.id))!.status).toBe("stopped")
    expect((await runRow(mainRun.body.id))!.status).not.toBe("stopped")
    expect(await scheduleRow(later.body.schedule.id)).toMatchObject({ status: "cancelled", request: null })
    expect((await call(fake, "GET", "/runs", { token: ci.body.key })).body.error.code).toBe("key_revoked")
    expect(await launch(fake, now + DAY + 60_000)).toBe(0)
    expect(key_id).toBeTruthy()
  })

  it("модель не отменила расписания при отзыве: 503, прогоны остановлены, повтор доводит дело", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100 })
    const ci = await create(fake, key, { label: "ci", scopes: ["runs:write"] })
    const now = Date.now()
    const active = await startRun(fake, ci.body.key, "ci-active", spec(), now)
    const start_at = new Date(now + DAY).toISOString()
    const later = await startRun(fake, ci.body.key, "ci-later", { ...spec(), start_at }, now)
    const half = {
      ...fake,
      credits: { ...fake.credits, schedules: withCreditsDown(fake).credits.schedules },
    }
    const revoke = (through: typeof fake) => call(through, "POST", `/keys/${ci.body.id}/revoke`, { token: key, now })
    expect((await revoke(half)).status).toBe(503)
    expect((await runRow(active.body.id))!.status).toBe("stopped")
    expect((await scheduleRow(later.body.schedule.id)).status).toBe("scheduled")
    expect((await revoke(fake)).body.stopped_runs).toEqual([])
    expect(await scheduleRow(later.body.schedule.id)).toMatchObject({ status: "cancelled", request: null })
  })

  it("Rotating a leaked key cancels what it scheduled; секрет main меняется и в счёте", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake, { credits: 100 })
    const ci = await create(fake, key, { label: "ci", scopes: ["runs:write"] })
    const now = Date.now()
    const later = await startRun(
      fake,
      ci.body.key,
      "ci-later",
      { ...spec(), start_at: new Date(now + DAY).toISOString() },
      now,
    )
    const rotated = await call(fake, "POST", `/keys/${ci.body.id}/rotate`, { token: key, now })
    expect(rotated.status).toBe(200)
    expect(rotated.body.key).not.toBe(ci.body.key)
    expect((await call(fake, "GET", "/runs", { token: ci.body.key })).body.error.code).toBe("invalid_key")
    expect((await call(fake, "GET", "/runs", { token: rotated.body.key })).status).toBe(200)
    expect((await scheduleRow(later.body.schedule.id)).status).toBe("cancelled")
    // Перевыпуск main своим же ключом: старый секрет — 401, новый работает и после синхронизации со счётом.
    const main = await mainId(key_id)
    const mainRotated = await call(fake, "POST", `/keys/${main}/rotate`, { token: key, now })
    expect(mainRotated.status).toBe(200)
    expect((await call(fake, "GET", "/me", { token: key })).body.error.code).toBe("invalid_key")
    expect((await call(fake, "GET", "/me", { token: mainRotated.body.key })).status).toBe(200)
    expect((await call(fake, "GET", "/me", { token: mainRotated.body.key })).status).toBe(200)
  })

  it("истёкший ключ перевыпустить нельзя: 409 key_expired", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake)
    const expired = await addAccessKey(key_id, ["runs:read"], { expiresAt: Date.now() - 1 })
    const refused = await call(fake, "POST", `/keys/${expired.id}/rotate`, { token: key })
    expect([refused.status, refused.body.error.code]).toEqual([409, "key_expired"])
  })

  it("A retry from another key is the same run", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake, { credits: 100 })
    const ci = await create(fake, key, { label: "ci", scopes: ["runs:write"] })
    const first = await startRun(fake, ci.body.key, "deploy-42")
    const balance = await balanceOf(key_id)
    const retry = await startRun(fake, key, "deploy-42")
    expect([retry.status, retry.body.id, retry.body.replayed]).toEqual([200, first.body.id, true])
    expect(await balanceOf(key_id)).toBe(balance)
    expect((await runRow(first.body.id))!.accessKeyId).toBe(ci.body.id)
  })

  it("отзыв снимает следующий шаг программы ключа", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const ci = await create(fake, key, { label: "ci", scopes: ["runs:write"] })
    const now = Date.now()
    const stop = {
      stopConditions: { windowSeconds: 20, conditions: [{ label: "all requests", bounds: [], errorRatio: 0.05 }] },
    }
    const body = spec({ rps: 30, duration_s: 90, extraSpec: stop })
    const scenario = (body.spec as any).scenarios[0]
    scenario.startRate = 10000
    scenario.stages = [
      { duration: "30s", target: 10000 },
      { duration: "30s", target: 20000 },
      { duration: "30s", target: 30000 },
    ]
    const queued = await startRun(
      fake,
      ci.body.key,
      "prog",
      {
        ...body,
        program: {
          steps: [
            {
              kind: "confirm",
              ratio: 0.7,
              mix: { browse: 1 },
              spec: spec({ rps: 10, duration_s: 120, extraSpec: stop }).spec,
            },
          ],
        },
      },
      now,
    )
    await launch(fake, now + 1_000)
    expect((await scheduleRow(queued.body.schedule.id)).status).toBe("started")
    await call(fake, "POST", `/keys/${ci.body.id}/revoke`, { token: key, now: now + 2_000 })
    expect((await scheduleRow(queued.body.schedule.id)).program).toBeNull()
    expect(await advancePrograms(env, fake.credits, now + 3_000)).toBe(0)
  })
  it("отзыв main останавливает и прогон без ключа (до миграции), другой ключ — нет", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake, { credits: 100 })
    const ci = await create(fake, key, { label: "ci", scopes: ["runs:write"] })
    const now = Date.now()
    const legacy = await startRun(fake, key, "legacy", spec(), now)
    await db.update(runs).set({ accessKeyId: null }).where(eq(runs.id, legacy.body.id))
    const ciRun = await startRun(fake, ci.body.key, "ci-run", { ...spec(), allow_overlap: true }, now)
    const revoked = await call(fake, "POST", `/keys/${await mainId(key_id)}/revoke`, { token: key, now })
    expect(revoked.body.stopped_runs).toEqual([legacy.body.id])
    expect((await runRow(ciRun.body.id))!.status).not.toBe("stopped")
  })
})
