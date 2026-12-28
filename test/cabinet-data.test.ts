import { describe, expect, it } from "vitest"
import { and, asc, eq, inArray } from "drizzle-orm"
import { accessKeys, keys, runs } from "../src/db"
import { operationsOf } from "../src/runs"
import { call, db, fakeLauncher, issueKey, OPERATOR, spec, startRun } from "./helpers"

// cabinet-layout, задача 2: номера прогонов, first_used_at, key_hint, имена операций.

const keyRow = (id: string) => db.select({ firstUsedAt: keys.firstUsedAt }).from(keys).where(eq(keys.id, id)).get()

describe("данные кабинета", () => {
  it("seq подряд внутри ключа, параллельные вставки без дублей; у другого ключа — свой счёт", async () => {
    const fake = fakeLauncher()
    const a = await issueKey(fake, { max_concurrent_runs: 10 })
    const b = await issueKey(fake)
    const start = (key: string, i: number) => startRun(fake, key, `seq-${key.slice(-6)}-${i}`, spec({ smoke: true }))
    const results = await Promise.all([0, 1, 2, 3].map((i) => start(a.key, i)))
    expect(results.every((r) => r.status === 202)).toBe(true)
    expect((await start(b.key, 9)).status).toBe(202)
    const seqs = await db
      .select({ keyId: runs.keyId, seq: runs.seq })
      .from(runs)
      .where(inArray(runs.keyId, [a.key_id, b.key_id]))
      .orderBy(asc(runs.keyId), asc(runs.seq))
    expect(seqs.filter((r) => r.keyId === a.key_id).map((r) => r.seq)).toEqual([1, 2, 3, 4])
    expect(seqs.filter((r) => r.keyId === b.key_id).map((r) => r.seq)).toEqual([1])
  })

  it("первый запрос — last_used_at ключа доступа (scoped-keys), keys.first_used_at больше не пишется; key_hint — у ключа main", async () => {
    const fake = fakeLauncher()
    const issued = await issueKey(fake)
    const main = () =>
      db
        .select({ lastUsedAt: accessKeys.lastUsedAt, keyHint: accessKeys.keyHint })
        .from(accessKeys)
        .where(and(eq(accessKeys.keyId, issued.key_id), eq(accessKeys.isMain, true)))
        .get()
    expect((await main())?.lastUsedAt).toBeNull()
    expect((await main())?.keyHint).toBe(issued.key.slice(-4))
    expect((await call(fake, "GET", "/me", { token: issued.key })).status).toBe(200)
    expect((await main())?.lastUsedAt).not.toBeNull()
    expect((await keyRow(issued.key_id))?.firstUsedAt).toBeNull()
    const rotated = await call(fake, "POST", `/admin/keys/${issued.key_id}/rotate`, { token: OPERATOR })
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200)
    expect((await main())?.keyHint).toBe(String(rotated.body.key).slice(-4))
  })

  it("операции плана с именами; без имени — id", () => {
    const plan = {
      operations: [{ id: "op_home", name: "Главная" }, { id: "op_cart" }],
      workflows: [
        {
          id: "browse",
          program: {
            steps: [
              { stepId: "s1", operationId: "op_home" },
              { stepId: "s2", operationId: "op_cart" },
            ],
          },
        },
      ],
    }
    expect(operationsOf(plan)).toEqual([
      { id: "op_home", name: "Главная", workflow: "browse" },
      { id: "op_cart", name: "op_cart", workflow: "browse" },
    ])
  })
})
