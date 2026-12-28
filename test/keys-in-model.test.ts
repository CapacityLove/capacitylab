// Ключи и счёт через модель: отзыв после восстановления main, последнее место
// и два выпуска на него, перепривязка к занятому пользователю, недоступная модель.
import { describe, expect, it } from "vitest"
import { eq } from "drizzle-orm"
import { keys } from "../src/db"
import {
  addAccessKey,
  call,
  db,
  fakeLauncher,
  issueKey,
  mainAccessKeyId as mainId,
  OPERATOR,
  withCreditsDown,
  linkUser,
} from "./helpers"

const DAY = 86_400_000

describe("ключи и счёт через модель", () => {
  it("отзыв main после восстановления оператором снова отзывает его: новый секрет сразу получает 401", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake)
    const main = await mainId(key_id)
    expect((await call(fake, "POST", `/keys/${main}/revoke`, { token: key })).status).toBe(200)
    const restored = await call(fake, "POST", `/admin/keys/${key_id}/rotate`, { token: OPERATOR })
    expect(restored.status).toBe(200)
    const revoked = await call(fake, "POST", `/keys/${main}/revoke`, { token: restored.body.key })
    expect([revoked.status, revoked.body.revoked_at === null]).toEqual([200, false])
    expect((await call(fake, "GET", "/me", { token: restored.body.key })).body.error.code).toBe("key_revoked")
  })

  it("два выпуска на последнее место: один ключ, второй — 409 too_many_keys", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake)
    for (let n = 0; n < 18; n++) await addAccessKey(key_id, ["runs:read"])
    const body = (label: string) => ({ label, scopes: ["runs:read"] })
    const both = await Promise.all([
      call(fake, "POST", "/keys", { token: key, body: body("a") }),
      call(fake, "POST", "/keys", { token: key, body: body("b") }),
    ])
    expect(both.map((answer) => answer.status).sort()).toEqual([201, 409])
    expect(both.find((answer) => answer.status === 409)!.body.error.code).toBe("too_many_keys")
    expect(
      (await call(fake, "GET", "/keys", { token: key })).body.keys.filter(
        (row: { revoked_at: string | null }) => row.revoked_at === null,
      ),
    ).toHaveLength(20)
  })

  it("истёкшие ключи не держат мест: выпуск сверх предела уводит их из счёта и проходит", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake)
    for (let n = 0; n < 17; n++) await addAccessKey(key_id, ["runs:read"])
    const soon = Date.now() + 1_000
    await addAccessKey(key_id, ["runs:read"], { expiresAt: soon })
    await addAccessKey(key_id, ["runs:read"], { expiresAt: soon })
    const later = soon + DAY
    const first = await call(fake, "POST", "/keys", {
      token: key,
      body: { label: "after", scopes: ["runs:read"] },
      now: later,
    })
    expect(first.status).toBe(201)
    expect(
      (
        await call(fake, "POST", "/keys", {
          token: key,
          body: { label: "one more", scopes: ["runs:read"] },
          now: later,
        })
      ).status,
    ).toBe(201)
    const full = await call(fake, "POST", "/keys", {
      token: key,
      body: { label: "full", scopes: ["runs:read"] },
      now: later,
    })
    expect([full.status, full.body.error.code]).toEqual([409, "too_many_keys"])
  })

  it("перепривязка к пользователю другого счёта — 409 user_taken, у счёта остаётся свой", async () => {
    const fake = fakeLauncher()
    const a = await issueKey(fake)
    const b = await issueKey(fake)
    const link = (keyId: string, user: string | null) =>
      user === null
        ? call(fake, "POST", `/admin/keys/${keyId}/user`, { token: OPERATOR, body: { user_id: null } })
        : linkUser(fake, keyId, user)
    expect((await link(a.key_id, "user_takenAAAA")).status).toBe(200)
    expect((await link(b.key_id, "user_ownBBBBBB")).status).toBe(200)
    const taken = await link(b.key_id, "user_takenAAAA")
    expect([taken.status, taken.body.error.code]).toEqual([409, "user_taken"])
    expect((await db.select({ user: keys.clerkUserId }).from(keys).where(eq(keys.id, b.key_id)))[0]?.user).toBe(
      "user_ownBBBBBB",
    )
    // Отвязать и привязать снова — обычные переходы.
    expect((await link(a.key_id, null)).status).toBe(200)
    expect((await link(b.key_id, "user_takenAAAA")).status).toBe(200)
    expect((await db.select({ user: keys.clerkUserId }).from(keys).where(eq(keys.id, a.key_id)))[0]?.user).toBeNull()
  })

  it("модель лежит: годные ключи работают, а изменения ключей отвечают 503 credits_unavailable", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const down = withCreditsDown(fake)
    expect((await call(down, "GET", "/me", { token: key })).status).toBe(200)
    expect((await call(down, "GET", "/keys", { token: key })).status).toBe(200)
    const issued = await call(down, "POST", "/keys", { token: key, body: { label: "x", scopes: ["runs:read"] } })
    expect([issued.status, issued.body.error.code]).toEqual([503, "credits_unavailable"])
    // Повтор выдаёт новый ключ: текст говорит, где искать ключ, выпущенный до сбоя.
    expect(issued.body.error.message).toContain("listed with the account's keys")
    const limits = await call(
      down,
      "POST",
      `/admin/keys/${(await call(fake, "GET", "/me", { token: key })).body.key_id}/limits`,
      { token: OPERATOR, body: { max_rps: 10 } },
    )
    expect([limits.status, limits.body.error.code]).toEqual([503, "credits_unavailable"])
  })
})
