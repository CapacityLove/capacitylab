import { env } from "cloudflare:workers"
import { eq } from "drizzle-orm"
import { describe, expect, it } from "vitest"
import { dbOf, runParts, runs } from "../src/db"
import { RELEASE_BATCH, RELEASE_WINDOW_MS, releaseMachines } from "../src/runs"
import {
  balanceOf,
  call,
  fakeLauncher,
  issueKey,
  ledgerOf,
  OPERATOR,
  spec,
  startRun,
  summary,
  type Fake,
} from "./helpers"

// Задача 8 run-domain: cron доводит придержанный возврат через модель, `op run:check` сверяет строки с моделью.
const t0 = Date.now()

/** Прогон на десять минут, закрытый по сводке через 5 с, пока Fly не подтверждает уничтожение: возврат придержан. */
async function withheld(fake: Fake, idempotencyKey: string) {
  const { key, key_id } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
  const run = await startRun(fake, key, idempotencyKey, spec({ rps: 20, duration_s: 600 }), t0)
  const token = fake.state.started.at(-1)!.runToken
  await call(fake, "GET", `/runs/${run.body.id}/job`, { token, now: t0 })
  fake.state.destroyFails = true
  expect(
    (await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, now: t0 + 5_000, body: summary })).status,
  ).toBe(200)
  fake.state.destroyFails = false
  return { key, key_id, id: run.body.id as string }
}

const refundsOf = async (keyId: string, runId: string) =>
  (await ledgerOf(keyId)).filter((row) => row.ref === `refund:${runId}`).map((row) => row.amount)

describe("cron: закрытые без подтверждения Fly", () => {
  it("повторяет уничтожение и платит придержанный возврат один раз; старше окна — не трогает", async () => {
    const fake = fakeLauncher()
    const { key, key_id, id } = await withheld(fake, "release")
    const old = await withheld(fake, "release-old")
    await dbOf(env.DB)
      .update(runs)
      .set({ finishedAt: t0 - RELEASE_WINDOW_MS - 1 })
      .where(eq(runs.id, old.id))
    expect((await call(fake, "GET", `/runs/${id}`, { token: key })).body).toMatchObject({ status: "done", refunded: 0 })
    expect(await balanceOf(key_id)).toBe(90)

    // Fly всё ещё не отвечает: ничего не выпущено.
    fake.state.destroyFails = true
    expect(await releaseMachines(env, fake.launcher, fake.credits, t0 + 60_000)).toBe(0)
    fake.state.destroyFails = false
    expect(await releaseMachines(env, fake.launcher, fake.credits, t0 + 120_000)).toBe(1)
    expect(await releaseMachines(env, fake.launcher, fake.credits, t0 + 180_000)).toBe(0)
    expect((await call(fake, "GET", `/runs/${id}`, { token: key })).body).toMatchObject({ status: "done", refunded: 9 })
    expect(await refundsOf(key_id, id)).toEqual([9])
    expect(await balanceOf(key_id)).toBe(99)
    expect(await refundsOf(old.key_id, old.id)).toEqual([])
  })
})

// #701
describe("cron: очередь возвратов", () => {
  it("пять прогонов, чьи машины не удаляются, не держат возврат шестого", async () => {
    const fake = fakeLauncher()
    const stuck = new Set<string>()
    for (let i = 0; i < RELEASE_BATCH; i++) stuck.add((await withheld(fake, `stuck-${i}`)).id)
    const last = await withheld(fake, "after-stuck")
    await dbOf(env.DB)
      .update(runs)
      .set({ finishedAt: t0 + 6_000 })
      .where(eq(runs.id, last.id))
    const launcher: Fake["launcher"] = {
      ...fake.launcher,
      destroy: async (runId, options) => {
        if (stuck.has(runId)) throw new Error("fly is down")
        return fake.launcher.destroy(runId, options)
      },
    }
    for (const at of [60_000, 120_000]) await releaseMachines(env, launcher, fake.credits, t0 + at)
    expect(await refundsOf(last.key_id, last.id)).toEqual([9])
  }, 30_000)

  it("обращение о придержанном возврате — одно и не теряется: два cron сразу, попытка до него оборвалась", async () => {
    const fake = fakeLauncher()
    const { id } = await withheld(fake, "alert-once")
    const late = t0 + 2 * 3_600_000
    // Прошлый cron отметил попытку и умер, не дойдя до обращения.
    await dbOf(env.DB)
      .update(runs)
      .set({ releaseTriedAt: late - 60_000 })
      .where(eq(runs.id, id))
    fake.state.destroyFails = true
    await Promise.all([1, 2].map(() => releaseMachines(env, fake.launcher, fake.credits, late)))
    await releaseMachines(env, fake.launcher, fake.credits, late + 60_000)
    const inbox = await call(fake, "GET", "/admin/feedback", { token: OPERATOR })
    expect(inbox.body.feedback.filter((f: { run_id: string }) => f.run_id === id)).toHaveLength(1)
  })
})

describe("op run:check", () => {
  it("молчит, пока строка, журнал и модель согласны; называет прогон, чья строка разошлась с моделью", async () => {
    const fake = fakeLauncher()
    const { id } = await withheld(fake, "check")
    const check = async () => (await call(fake, "GET", "/admin/runs/check", { token: OPERATOR })).body
    expect((await check()).findings.filter((f: { run_id: string }) => f.run_id === id)).toEqual([])

    await dbOf(env.DB).update(runs).set({ refunded: 9 }).where(eq(runs.id, id))
    expect((await check()).findings.filter((f: { run_id: string }) => f.run_id === id)).toEqual([
      {
        run_id: id,
        row: { status: "done", refunded: 9, compensated: 0, machines_gone: false, parts: ["done"] },
        model: { state: "Closed", refunded: 0, compensated: 0, machines_gone: false, charge: 1, ended: 0, done: 0 },
        ledger_refund: 0,
      },
    ])
  })

  it("называет идущий прогон, у которого строка части закончилась, а в модели часть ещё идёт", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const run = await startRun(fake, key, "check-part", spec({ rps: 20, duration_s: 600 }), t0)
    const id = run.body.id as string
    await call(fake, "GET", `/runs/${id}/job`, { token: fake.state.started.at(-1)!.runToken, now: t0 })
    const check = async () => (await call(fake, "GET", "/admin/runs/check", { token: OPERATOR })).body
    expect((await check()).findings.filter((f: { run_id: string }) => f.run_id === id)).toEqual([])
    await dbOf(env.DB).update(runParts).set({ status: "lost" }).where(eq(runParts.runId, id))
    expect((await check()).findings.filter((f: { run_id: string }) => f.run_id === id)).toEqual([
      {
        run_id: id,
        row: { status: "running", refunded: 0, compensated: 0, machines_gone: false, parts: ["lost"] },
        model: { state: "Starting", refunded: 0, compensated: 0, machines_gone: false, charge: 0, ended: 0, done: 0 },
        ledger_refund: 0,
      },
    ])
  })
})

describe("компенсация оператора", () => {
  /** Прогон на десять минут, закрытый по сводке через 5 с: списана 1, вернулось 9. */
  async function closed(fake: Fake, idempotencyKey: string) {
    const { key, key_id } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const run = await startRun(fake, key, idempotencyKey, spec({ rps: 20, duration_s: 600 }), t0)
    const token = fake.state.started.at(-1)!.runToken
    await call(fake, "GET", `/runs/${run.body.id}/job`, { token, now: t0 })
    expect(
      (await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, now: t0 + 5_000, body: summary })).status,
    ).toBe(200)
    return { key, key_id, id: run.body.id as string }
  }
  const compensate = (fake: Fake, id: string, amount: number, ref: string) =>
    call(fake, "POST", `/admin/runs/${id}/compensate`, {
      token: OPERATOR,
      body: { amount, ref, reason: "регион лежал" },
    })

  it("возвращает списанное один раз по основанию и не больше списания; строка прогона и журнал уже записаны", async () => {
    const fake = fakeLauncher()
    const { key_id, id } = await closed(fake, "compensate")
    expect(await balanceOf(key_id)).toBe(99)
    const first = await compensate(fake, id, 1, "ticket-1")
    expect([first.status, first.body.refunded, first.body.compensated]).toEqual([200, 9, 1])
    expect((await compensate(fake, id, 1, "ticket-1")).body.compensated).toBe(1)
    expect((await ledgerOf(key_id)).filter((row) => row.kind === "compensation")).toEqual([
      expect.objectContaining({ amount: 1, ref: `compensate:${id}:ticket-1` }),
    ])
    expect(await balanceOf(key_id)).toBe(100)
    // То же основание с другой суммой: прежний ответ, ничего не начислено.
    expect((await compensate(fake, id, 2, "ticket-1")).body.compensated).toBe(1)
    const over = await compensate(fake, id, 1, "ticket-2")
    expect([over.status, over.body.error.code, over.body.error.left]).toEqual([409, "compensation_exceeded", 0])
    const check = (await call(fake, "GET", "/admin/runs/check", { token: OPERATOR })).body
    expect(check.findings.filter((f: { run_id: string }) => f.run_id === id)).toEqual([])
  })

  it("прогон, который модель держит под другим счётом, не компенсируется: 409 run_not_closed_in_model", async () => {
    const fake = fakeLauncher()
    const { id } = await closed(fake, "compensate-moved")
    const other = await issueKey(fake)
    await dbOf(env.DB).update(runs).set({ keyId: other.key_id }).where(eq(runs.id, id))
    const refused = await compensate(fake, id, 1, "ticket-4")
    expect([refused.status, refused.body.error.code]).toEqual([409, "run_not_closed_in_model"])
    expect((await ledgerOf(other.key_id)).filter((row) => row.kind === "compensation")).toEqual([])
  })

  it("идущий прогон не компенсируется: 409 run_active, журнал прежний", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const run = await startRun(fake, key, "compensate-active", spec({ rps: 20, duration_s: 600 }), t0)
    const refused = await compensate(fake, run.body.id, 1, "ticket-3")
    expect([refused.status, refused.body.error.code]).toEqual([409, "run_active"])
    expect((await ledgerOf(key_id)).filter((row) => row.kind === "compensation")).toEqual([])
  })
})
