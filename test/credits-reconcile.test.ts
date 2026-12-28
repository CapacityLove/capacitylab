// Сверка кредитов в cron (account-domain, задача 8). Хранилище общее на файл: сверка видит прогоны всех тестов,
// поэтому проверки — по своему ключу и прогону.
import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { CreditsUnavailable, KeyId, RunId } from "../shared/credits"
import { RECONCILE_BATCH, RESERVATION_TTL_MS, reconcileCredits } from "../src/credits-reconcile"
import { reconcile, releaseMachines, START_GRACE_MS, STOP_RESULT_MS } from "../src/runs"
import { deleteAccount } from "../src/api/key-actions"
import { eq } from "drizzle-orm"
import { dbOf, runs } from "../src/db"
import {
  balanceOf,
  call,
  type Fake,
  fakeLauncher,
  issueKey,
  ledgerOf,
  OPERATOR,
  spec,
  startRun,
  withCreditsDown,
} from "./helpers"

const t0 = Date.now()
const down = () => Promise.reject(new CreditsUnavailable(null, "the model is down in this test"))

const db = dbOf(env.DB)
const runRow = async (id: string) =>
  (await db
    .select({ status: runs.status, chargedAt: runs.chargedAt, refunded: runs.refunded, error: runs.error })
    .from(runs)
    .where(eq(runs.id, id))
    .get()) ?? null
/** Прогон ключа: в этих тестах у ключа он один. */
const runOf = async (keyId: string) =>
  (await db.select({ id: runs.id }).from(runs).where(eq(runs.keyId, keyId)).get())?.id
const rowsOf = async (keyId: string) =>
  (await ledgerOf(keyId)).map((row) => [row.kind, row.ref.split(":")[0], row.amount])
const closedWithRefund = { status: "failed", refunded: 1, error: "generator_did_not_start" }
const chargedAndRefunded = [
  ["grant", "issue", 10],
  ["charge", "charge", -1],
  ["refund", "refund", 1],
]
const grantOnly = [["grant", "issue", 10]]

/** Модель, у которой запуск прошёл, а ответ потерялся. */
const answerLost = (fake: Fake): Fake => ({
  ...fake,
  credits: { ...fake.credits, launch: async (input) => (await fake.credits.launch(input), down()) },
})

describe("сверка кредитов", () => {
  // run-in-model, раздел Cron: заявку, которую модель не знает, сверка бросает (`AbandonLaunch`) и удаляет — без списания.
  it("брошенная заявка: моложе 2 минут не трогается, потом cron бросает её без списания; поздний запуск получает отказ", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const refused = await startRun(withCreditsDown(fake), key, "abandoned", spec(), t0)
    expect(refused.status).toBe(503)
    const id = (await runOf(key_id))!
    await reconcileCredits(env.DB, fake.credits, t0 + RESERVATION_TTL_MS - 1)
    expect(await runRow(id)).toMatchObject({ status: "starting", chargedAt: null })
    await reconcileCredits(env.DB, fake.credits, t0 + RESERVATION_TTL_MS)
    expect(await runRow(id)).toBeNull()
    expect(await balanceOf(key_id)).toBe(10)
    expect(await rowsOf(key_id)).toEqual(grantOnly)
    expect(
      await fake.credits.launch({
        keyId: KeyId.make(key_id),
        runId: RunId.make(id),
        price: 1,
        parts: 1,
        minutes: 1,
        rate: 1,
        coordinated: false,
        claimUntil: t0,
        runMs: 60_000,
        at: t0,
      }),
    ).toEqual({ _tag: "Abandoned" })
    await reconcileCredits(env.DB, fake.credits, t0 + RESERVATION_TTL_MS + 60_000)
    expect(await rowsOf(key_id)).toEqual(grantOnly)
    expect(fake.state.started).toHaveLength(0)
  })

  it("запуск прошёл, ответ потерялся, клиент не повторил: cron закрывает прогон, вся цена возвращена один раз", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    expect((await startRun(answerLost(fake), key, "answer-lost", spec(), t0)).status).toBe(503)
    // Запуск не ждёт строку журнала: она появляется следом.
    await expect.poll(() => balanceOf(key_id)).toBe(9)
    const id = (await runOf(key_id))!
    await reconcileCredits(env.DB, fake.credits, t0 + RESERVATION_TTL_MS)
    await reconcile(env, fake.launcher, fake.credits, t0 + START_GRACE_MS)
    expect(await runRow(id)).toMatchObject(closedWithRefund)
    expect(await rowsOf(key_id)).toEqual(chargedAndRefunded)
    await reconcileCredits(env.DB, fake.credits, t0 + RESERVATION_TTL_MS + 60_000)
    expect(await balanceOf(key_id)).toBe(10)
    expect(fake.state.started).toHaveLength(0)
  })

  it("закрытие дошло, ответ потерялся: прогон закрыт, без второго возврата", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    expect((await startRun(answerLost(fake), key, "refund-answer-lost", spec(), t0)).status).toBe(503)
    const id = (await runOf(key_id))!
    await reconcile(
      env,
      fake.launcher,
      { ...fake.credits, closeRun: async (input) => (await fake.credits.closeRun(input), down()) },
      t0 + START_GRACE_MS,
    )
    expect(await runRow(id)).toMatchObject({ status: "failed", refunded: 0 })
    await releaseMachines(env, fake.launcher, fake.credits, t0 + RESERVATION_TTL_MS + 60_000)
    expect(await runRow(id)).toMatchObject(closedWithRefund)
    await reconcileCredits(env.DB, fake.credits, t0 + RESERVATION_TTL_MS + 60_000)
    expect(await rowsOf(key_id)).toEqual(chargedAndRefunded)
    const inbox = await call(fake, "GET", "/admin/feedback", { token: OPERATOR })
    expect(inbox.body.feedback.filter((f: any) => f.run_id === id)).toEqual([])
  })

  it("заявка, которую модель не довела, держит счёт от удаления", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    expect((await startRun(withCreditsDown(fake), key, "holds-account", spec(), t0)).status).toBe(503)
    await reconcileCredits(env.DB, withCreditsDown(fake).credits, t0 + RESERVATION_TTL_MS)
    await expect(
      deleteAccount(
        env,
        fake.launcher,
        dbOf(env.DB),
        fake.credits,
        { keyId: key_id, userId: "user_none" },
        t0 + RESERVATION_TTL_MS,
      ),
    ).rejects.toMatchObject({ status: 409 })
  })

  // Изменение поведения 2 (run-in-model): прогон закрывается сразу, а не сверкой.
  it("ключ отозван, пока модель создавала прогон: машин нет, прогон закрыт сразу с полным возвратом, cron его не трогает", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const revoking: Fake = {
      ...fake,
      credits: {
        ...fake.credits,
        launch: async (input) => {
          await call(fake, "POST", `/admin/keys/${key_id}/revoke`, { token: OPERATOR })
          return fake.credits.launch(input)
        },
      },
    }
    expect((await startRun(revoking, key, "revoked", spec(), t0)).status).toBe(401)
    const revokedRun = { status: "failed", refunded: 1, error: "key_revoked" }
    expect(await runRow((await runOf(key_id))!)).toMatchObject(revokedRun)
    expect(await balanceOf(key_id)).toBe(10)
    await reconcileCredits(env.DB, fake.credits, t0 + RESERVATION_TTL_MS)
    expect(await runRow((await runOf(key_id))!)).toMatchObject(revokedRun)
    expect(await rowsOf(key_id)).toEqual(chargedAndRefunded)
    expect(fake.state.started).toHaveLength(0)
  })

  it("запрос ещё ждёт модель, а cron уже бросил заявку: 409 run_abandoned, машин нет, ничего не списано", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const slow: Fake = {
      ...fake,
      credits: {
        ...fake.credits,
        launch: async (input) => {
          await reconcileCredits(env.DB, fake.credits, t0 + RESERVATION_TTL_MS)
          return fake.credits.launch(input)
        },
      },
    }
    const late = await startRun(slow, key, "late", spec(), t0)
    expect([late.status, late.body.error.code]).toEqual([409, "run_abandoned"])
    expect(fake.state.started).toHaveLength(0)
    expect(await runOf(key_id)).toBeUndefined()
    expect(await rowsOf(key_id)).toEqual(grantOnly)
  })

  // #749
  it("модель отвергла план (BadPlan): 500, а заявка удалена и слот ключа свободен", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const bad: Fake = {
      ...fake,
      credits: { ...fake.credits, launch: (input) => fake.credits.launch({ ...input, price: input.price + 1 }) },
    }
    expect((await startRun(bad, key, "bad-plan", spec(), t0)).status).toBe(500)
    expect(await runOf(key_id)).toBeUndefined()
    expect(await rowsOf(key_id)).toEqual(grantOnly)
    expect((await startRun(fake, key, "good-plan", spec(), t0)).status).toBe(202)
  })

  it("прогон перенесли на другой ключ, строки журнала остались под прежним: ни сверка, ни оператор не платят второй раз", async () => {
    // Модель знает прогон под прежним счётом: оператор по новому ключу ничего не выпускает.
    const fake = fakeLauncher()
    const from = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const to = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const run = await startRun(fake, from.key, "moved", spec({ rps: 20, duration_s: 600 }), t0)
    await call(fake, "POST", `/runs/${run.body.id}/stop`, { token: from.key, now: t0 + 1_000 })
    await dbOf(env.DB).update(runs).set({ keyId: to.key_id }).where(eq(runs.id, run.body.id))
    await reconcileCredits(env.DB, fake.credits, t0 + 60_000)
    const again = await call(fake, "POST", `/admin/runs/${run.body.id}/refund`, { token: OPERATOR, body: {} })
    expect([again.status, again.body.error.code]).toEqual([409, "run_not_closed_in_model"])
    expect([await balanceOf(from.key_id), await balanceOf(to.key_id)]).toEqual([100, 100])
    const inbox = await call(fake, "GET", "/admin/feedback", { token: OPERATOR })
    expect(inbox.body.feedback.filter((f: any) => f.run_id === run.body.id)).toEqual([])
  })

  it("идущий и честно закрытый прогоны сверка не трогает", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const going = await startRun(fake, key, "going", spec({ rps: 20, duration_s: 600 }), t0)
    const closed = await startRun(fake, key, "closed", spec({ rps: 20, duration_s: 600 }), t0)
    await call(fake, "POST", `/runs/${closed.body.id}/stop`, { token: key, now: t0 + 1_000 })
    const rows = await rowsOf(key_id)
    await reconcileCredits(env.DB, fake.credits, t0 + STOP_RESULT_MS + RESERVATION_TTL_MS)
    expect(await rowsOf(key_id)).toEqual(rows)
    expect((await runRow(going.body.id))?.status).toBe("starting")
  })

  it("за проход cron — не больше RECONCILE_BATCH заявок (лимит 32 вызовов service binding), остаток — следующими", async () => {
    const fake = fakeLauncher()
    const mine: string[] = []
    for (let i = 0; i < RECONCILE_BATCH + 1; i++) {
      const { key, key_id } = await issueKey(fake)
      expect((await startRun(withCreditsDown(fake), key, `batch-${i}`, spec(), t0)).status).toBe(503)
      mine.push((await runOf(key_id))!)
    }
    let abandons = 0
    const counted = {
      ...fake.credits,
      abandonLaunch: (input: Parameters<typeof fake.credits.abandonLaunch>[0]) => (
        abandons++, fake.credits.abandonLaunch(input)
      ),
    }
    const later = t0 + RESERVATION_TTL_MS + 10 * 60_000
    await reconcileCredits(env.DB, counted, later)
    expect(abandons).toBe(RECONCILE_BATCH)
    for (let pass = 0; pass < 5; pass++) await reconcileCredits(env.DB, counted, later + pass * 60_000)
    expect(await Promise.all(mine.map(runRow))).toEqual(mine.map(() => null))
  })

  it("заявки, на которых модель падает каждый раз, не держат новые: новые идут первыми", async () => {
    const fake = fakeLauncher()
    const poison = new Set<string>()
    for (let i = 0; i < RECONCILE_BATCH; i++) {
      const { key, key_id } = await issueKey(fake)
      expect((await startRun(withCreditsDown(fake), key, `poison-${i}`, spec(), t0)).status).toBe(503)
      poison.add((await runOf(key_id))!)
    }
    const failing = {
      ...fake.credits,
      runState: (input: Parameters<typeof fake.credits.runState>[0]) =>
        poison.has(input.runId) ? down() : fake.credits.runState(input),
    }
    const later = t0 + RESERVATION_TTL_MS + 60 * 60_000
    for (let pass = 0; pass < 5; pass++) await reconcileCredits(env.DB, failing, later + pass * 60_000)
    const { key, key_id } = await issueKey(fake)
    expect((await startRun(withCreditsDown(fake), key, "after-poison", spec(), later)).status).toBe(503)
    const fresh = (await runOf(key_id))!
    await reconcileCredits(env.DB, failing, later + RESERVATION_TTL_MS + 10 * 60_000)
    expect(await runRow(fresh)).toBeNull()
    expect(await rowsOf(key_id)).toEqual(grantOnly)
  })
})
