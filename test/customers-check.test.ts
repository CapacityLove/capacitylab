// `op customers:check` и `op customers:restate`. Хранилище общее на файл: проверки — по своим
// счетам и ключам.
import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { eq, inArray } from "drizzle-orm"
import { accessKeys, keys } from "../src/db"
import type { ModelPort } from "../src/credits"
import { addAccessKey, call, db, fakeLauncher, issueKey, OPERATOR, linkUser } from "./helpers"
import { modelCredits } from "./model-credits"

const DAY = 86_400_000

type Fake = Parameters<typeof call>[0]

/** Свежая настоящая модель, которая о строках D1 ничего не знает. */
const freshModel = (): ModelPort => modelCredits(env.DB)

/** Все страницы, как их листает `op`: расхождения склеены. */
const pages = async (page: (after: string | null) => Promise<{ status: number; body: any }>) => {
  const all = {
    differences: {} as Record<string, ReadonlyArray<string>>,
    unanswered: [] as Array<unknown>,
  }
  for (let after: string | null = null; ; ) {
    const { status, body } = await page(after)
    expect([status, status === 200 ? null : body]).toEqual([200, null])
    Object.assign(all.differences, body.differences ?? {})
    all.unanswered.push(...(body.unanswered ?? []))
    if (typeof body.next !== "string") return all
    after = body.next
  }
}
const checkAll = (fake: Fake) =>
  pages((after) =>
    call(fake, "GET", `/admin/customers/check${after === null ? "" : `?after=${encodeURIComponent(after)}`}`, {
      token: OPERATOR,
    }),
  )

const pick = <T>(record: Record<string, T>, ids: ReadonlyArray<string>) =>
  Object.fromEntries(Object.entries(record).filter(([id]) => ids.includes(id)))

/** Счёт: main, ключ CI, отозванный и истёкший ключи, пользователь. */
const history = async (name: string) => {
  const fake = fakeLauncher()
  const issued = await issueKey(fake, { label: name })
  const ci = await addAccessKey(issued.key_id, ["runs:write"], { expiresAt: Date.now() + DAY })
  const revoked = await addAccessKey(issued.key_id, ["runs:read"], { revokedAt: Date.now() - 1 })
  const expired = await addAccessKey(issued.key_id, ["runs:read"], { expiresAt: Date.now() - 1 })
  expect((await linkUser(fake, issued.key_id, `user_${name}`)).status).toBe(200)
  const rows = await db.select({ id: accessKeys.id }).from(accessKeys).where(eq(accessKeys.keyId, issued.key_id))
  return {
    fake,
    key: issued.key,
    keyId: issued.key_id,
    ci,
    revoked,
    expired,
    ids: [issued.key_id, ...rows.map((row) => row.id)],
  }
}

describe("сверка счетов и ключей с моделью", () => {
  it("строки модели сходятся; строка, которой модель не знает, названа, а restate её отвергает", async () => {
    const a = await history("unknown1")
    expect(pick((await checkAll(a.fake)).differences, a.ids)).toEqual({})
    const fake = { ...a.fake, credits: freshModel() }
    expect(Object.keys(pick((await checkAll(fake)).differences, a.ids)).sort()).toEqual([...a.ids].sort())
    const restated = await call(fake, "POST", `/admin/customers/${a.keyId}/restate`, { token: OPERATOR })
    expect([restated.status, restated.body.error.code]).toEqual([409, "not_carried"])
    // Команда над ключом, которого модель не знает, — сбой сервиса, а не отказ клиенту.
    expect((await call(fake, "POST", `/keys/${a.ci.id}/revoke`, { token: a.key })).status).toBe(503)
  })

  it("сверка называет строку, которая разошлась с моделью; restate пишет её из модели", async () => {
    const a = await history("restatecheck1")
    await db.update(keys).set({ maxRps: 7 }).where(eq(keys.id, a.keyId))
    await db.update(accessKeys).set({ label: "edited" }).where(eq(accessKeys.id, a.ci.id))
    const found = pick((await checkAll(a.fake)).differences, a.ids)
    expect(Object.keys(found).sort()).toEqual([a.keyId, a.ci.id].sort())
    expect(found[a.keyId]!.join(" ")).toContain("max_rps: row 7, model 50")

    const restated = await call(a.fake, "POST", `/admin/customers/${a.keyId}/restate`, { token: OPERATOR })
    expect([restated.status, restated.body]).toEqual([200, { key_id: a.keyId, keys: a.ids.length - 1 }])
    expect((await db.select({ maxRps: keys.maxRps }).from(keys).where(eq(keys.id, a.keyId)))[0]?.maxRps).toBe(50)
    expect(
      (
        await db
          .select({ label: accessKeys.label })
          .from(accessKeys)
          .where(inArray(accessKeys.id, [a.ci.id]))
      )[0]?.label,
    ).toBe("runs:write")
    expect(pick((await checkAll(a.fake)).differences, a.ids)).toEqual({})
    expect((await call(a.fake, "POST", "/admin/customers/k_missing/restate", { token: OPERATOR })).status).toBe(404)
  })
})
