// `op credits:check`: что не сходится между моделью, журналом и прогонами. Хранилище общее на файл: проверки — по
// своим ключам и прогонам.
import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { countDistinct, eq } from "drizzle-orm"
import { ledger, runs } from "../src/db"
import type { ModelPort } from "../src/credits"
import { ACCOUNTS_PER_PAGE } from "../src/credits-check"
import { call, db, fakeLauncher, issueKey, OPERATOR, spec, startRun } from "./helpers"
import { modelCredits } from "./model-credits"

const t0 = Date.now()

/** Свежая настоящая модель, которая о журнале ничего не знает. */
const freshModel = (): ModelPort => modelCredits(env.DB)

const mine = <T extends { key_id: string }>(rows: ReadonlyArray<T>, keys: ReadonlyArray<string>) =>
  rows.filter((row) => keys.includes(row.key_id))

type Fake = Parameters<typeof call>[0]

/** Все страницы, как их листает `op`: счета склеены, остальное — с первой страницы. */
const pages = async (fake: Fake, page: (after: string | null) => Promise<{ status: number; body: any }>) => {
  const first = await page(null)
  const body = { ...first.body }
  for (let next = first.body.next; typeof next === "string"; ) {
    const more = (await page(next)).body
    body.accounts = [...body.accounts, ...more.accounts]
    if (more.unanswered !== undefined) body.unanswered = [...body.unanswered, ...more.unanswered]
    next = more.next
  }
  return { status: first.status, body }
}
const checkAll = (fake: Fake, now?: number) =>
  pages(fake, (after) =>
    call(fake, "GET", `/admin/credits/check${after === null ? "" : `?after=${after}`}`, {
      token: OPERATOR,
      ...(now === undefined ? {} : { now }),
    }),
  )

/** Начисление, прогон со списанием и возвратом. */
const history = async (idempotencyKey: string) => {
  const fake = fakeLauncher()
  const issued = await issueKey(fake, { credits: 100, max_duration_s: 600 })
  const run = await startRun(fake, issued.key, idempotencyKey, spec({ rps: 20, duration_s: 600 }), t0)
  await call(fake, "POST", `/runs/${run.body.id}/stop`, { token: issued.key, now: t0 + 1_000 })
  return { fake, key: issued.key as string, keyId: issued.key_id as string, runId: run.body.id as string }
}

describe("сверка модели счёта", () => {
  it("модель = SUM(ledger): расхождений нет", async () => {
    const a = await history("check-same")
    const check = await checkAll(a.fake)
    expect(mine(check.body.accounts, [a.keyId])).toEqual([])
    expect(check.body.refunds.filter((row: any) => row.run_id === a.runId)).toEqual([])
  })

  it("check находит чужой баланс модели, чужую сумму возврата, недошедший возврат, брошенное списание и застрявший резерв", async () => {
    const a = await history("check-a")
    // Модель, которая о журнале ничего не знает: её баланс — 0.
    const fake = { ...a.fake, credits: freshModel() }
    // Возврат в журнале 10, прогон помнит 7.
    await db.update(runs).set({ refunded: 7 }).where(eq(runs.id, a.runId))
    // Прогон с возвратом, которого нет в журнале.
    const b = await history("check-b")
    const unsent = await startRun(b.fake, b.key, "check-unsent", spec({ rps: 20, duration_s: 600 }), t0)
    await db
      .update(runs)
      .set({ status: "done", refunded: 4, finishedAt: t0 + 5_000 })
      .where(eq(runs.id, unsent.body.id))
    // Списание без прогона и без возврата; резерв, который сверка не убрала.
    await db
      .insert(ledger)
      .values({ keyId: a.keyId, amount: -3, kind: "charge", ref: "charge:gone", runId: "gone", createdAt: t0 })
    // Резерв, который сверка забрала (refunded = 0) и вернула ему цену, а удалить не смогла: его строка возврата
    // не расходится с прогоном, он виден только как застрявший.
    await db
      .update(runs)
      .set({ chargedAt: null, status: "starting", refunded: 0, createdAt: t0 - 11 * 60_000 })
      .where(eq(runs.id, b.runId))

    const check = await checkAll(fake, t0)
    expect(mine(check.body.accounts, [a.keyId])).toEqual([{ key_id: a.keyId, ledger: 97, model: 0 }])
    expect(
      check.body.refunds.filter((row: any) => row.run_id === a.runId).map((row: any) => [row.ledger, row.run]),
    ).toEqual([[10, 7]])
    expect(check.body.unsent_refunds).toContainEqual({ run_id: unsent.body.id, refunded: 4 })
    expect(mine(check.body.orphan_charges, [a.keyId]).map((row: any) => [row.run_id, row.amount])).toEqual([
      ["gone", -3],
    ])
    expect(check.body.stuck_reservations.map((row: any) => row.run_id)).toContain(b.runId)
    expect(check.body.refunds.map((row: any) => row.run_id)).not.toContain(b.runId)
  })

  it("двойной возврат не ищется: модель платит возврат прогона один раз; строки двух ключей сверяются с прогоном", async () => {
    const a = await history("twice-a")
    const other = await issueKey(a.fake)
    await db.insert(ledger).values({
      keyId: other.key_id,
      amount: 10,
      kind: "refund",
      ref: `refund:${a.runId}`,
      runId: a.runId,
      createdAt: t0,
    })
    const check = await checkAll({ ...a.fake, credits: freshModel() })
    expect(check.body.refunded_twice).toBeUndefined()
    expect(check.body.refunds.filter((row: any) => row.run_id === a.runId)).toEqual([])
  })

  it("за один запрос модель зовут не больше чем на странице счетов: лимит 32 вызовов service binding", async () => {
    const a = await history("page-a")
    for (let i = 0; i < ACCOUNTS_PER_PAGE + 1; i++) await issueKey(a.fake, { credits: 1 })
    const model = freshModel()
    let calls = 0
    let most = 0
    const counted: ModelPort = {
      ...model,
      balance: (input) => (calls++, model.balance(input)),
    }
    const fake = { ...a.fake, credits: counted }
    const each =
      (page: (after: string | null) => Promise<{ status: number; body: any }>) => async (after: string | null) => {
        calls = 0
        const result = await page(after)
        most = Math.max(most, calls)
        return result
      }
    const accounts = (await db
      .select({ n: countDistinct(ledger.keyId) })
      .from(ledger)
      .get())!.n
    expect(accounts).toBeGreaterThan(ACCOUNTS_PER_PAGE)
    const check = await pages(
      fake,
      each((after) =>
        call(fake, "GET", `/admin/credits/check${after === null ? "" : `?after=${after}`}`, { token: OPERATOR }),
      ),
    )
    expect(most).toBe(ACCOUNTS_PER_PAGE)
    expect(mine(check.body.accounts, [a.keyId])).toEqual([{ key_id: a.keyId, ledger: 100, model: 0 }])
  })
})
