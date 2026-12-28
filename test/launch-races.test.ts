// Запуск наперегонки с повтором, остановкой и отменой: заявка — ещё не прогон, а машины не остаются без хозяина.
import { env } from "cloudflare:workers"
import { eq } from "drizzle-orm"
import { expect, it } from "vitest"
import { CreditsUnavailable } from "../shared/credits"
import { reconcileCredits, RESERVATION_TTL_MS } from "../src/credits-reconcile"
import { dbOf, runs } from "../src/db"
import type { Launcher } from "../src/fly"
import { launchDueSchedules } from "../src/schedules"
import { balanceOf, call, fakeLauncher, issueKey, type Fake, runRow, scheduleRow, spec, startRun } from "./helpers"

const HARD = { maxRps: 1000, maxDurationS: 10_800 }
const t0 = Date.now()
const due = t0 + 600_000

const schedule = async (fake: Fake, key: string, name: string): Promise<string> =>
  (await startRun(fake, key, name, { ...spec(), start_at: new Date(due).toISOString() }, t0)).body.schedule.id

it("повтор ждёт ответа модели: заявка, которой не хватило кредитов, прогоном не притворяется", async () => {
  const fake = fakeLauncher()
  const { key } = await issueKey(fake, { credits: 1 })
  let second: ReturnType<typeof startRun> | undefined
  const poor: Fake = {
    ...fake,
    credits: {
      ...fake.credits,
      launch: async (input) => {
        second ??= startRun(poor, key, "same", spec(), t0)
        await scheduler.wait(400)
        return { _tag: "InsufficientCredits", price: input.price, balance: 0 }
      },
    },
  }
  const first = await startRun(poor, key, "same", spec(), t0)
  expect([first.status, (await second!).status]).toEqual([402, 402])
})

it("расписание: заявка записана, а ответ D1 потерян — запуск идёт снова, когда сверка её бросит", async () => {
  const fake = fakeLauncher()
  const { key } = await issueKey(fake, { credits: 10 })
  const id = await schedule(fake, key, "lost-insert")
  let batches = 0
  const DB = new Proxy(env.DB, {
    get: (d1, name) => {
      const value = Reflect.get(d1, name)
      if (typeof value !== "function") return value
      if (name !== "batch") return value.bind(d1)
      return async (statements: D1PreparedStatement[]) => {
        const result = await d1.batch(statements)
        if (batches++ === 0) throw new Error("D1_ERROR: Network connection lost")
        return result
      }
    },
  })
  const minute = (n: number, on: Env = env) => launchDueSchedules(on, fake, fake.prove, HARD, due + n * 60_000)
  await minute(0, { ...env, DB })
  await minute(1)
  expect(await scheduleRow(id)).toMatchObject({ status: "scheduled", errorCode: "run_conflict" })
  await reconcileCredits(env.DB, fake.credits, due + RESERVATION_TTL_MS + 60_000)
  await minute(4)
  expect((await scheduleRow(id))!.status).toBe("started")
  expect(fake.state.started).toHaveLength(1)
}, 20_000) // повтор ждёт исхода чужой заявки все LAUNCH_WAIT_MS (5 с)

it("остановка посреди создания машин, одной части отказано: поднявшуюся машину удаляет запуск", async () => {
  const fake = fakeLauncher()
  const { key, key_id } = await issueKey(fake, { credits: 1000, max_rps: 1000, max_duration_s: 600 })
  const order: string[] = []
  const launcher: Launcher = {
    ...fake.launcher,
    start: async (job) => {
      if (job.part !== 0) {
        await scheduler.wait(300)
        return { kind: "refused", reason: "no capacity" }
      }
      const run = await dbOf(env.DB).select().from(runs).where(eq(runs.keyId, key_id)).get()
      await call({ ...fake, launcher }, "POST", `/runs/${run!.id}/stop`, { token: key, now: t0 + 1000 })
      order.push("created")
      return { kind: "started", machineId: "m-0", launch: "warm" }
    },
    destroy: async () => void order.push("destroyed"),
  }
  const { region: _, ...plan } = spec({ rps: 100, duration_s: 60 }) as Record<string, unknown>
  await startRun({ ...fake, launcher }, key, "multi", { ...plan, regions: { fra: 50, iad: 50 } }, t0)
  expect(order.indexOf("created")).toBeGreaterThan(-1)
  expect(order.at(-1)).toBe("destroyed")
  const run = await dbOf(env.DB).select().from(runs).where(eq(runs.keyId, key_id)).get()
  expect(run!.status).toBe("stopped")
  expect(await balanceOf(key_id)).toBe(1000)
})

it("отмена посреди запуска, а модель не приняла остановку: следующий захват останавливает прогон", async () => {
  const fake = fakeLauncher()
  const { key } = await issueKey(fake, { credits: 10 })
  const id = await schedule(fake, key, "cancelled")
  const { schedules } = fake.credits
  const down = () => Promise.reject(new CreditsUnavailable(null, "down"))
  const credits: Fake["credits"] = {
    ...fake.credits,
    requestStop: down,
    schedules: {
      ...schedules,
      claim: async (claim) => {
        const claimed = await schedules.claim(claim)
        await call(fake, "POST", `/schedules/${id}/cancel`, { token: key, now: due })
        return claimed
      },
    },
  }
  await launchDueSchedules(env, { launcher: fake.launcher, credits }, fake.prove, HARD, due)
  expect((await scheduleRow(id))!.status).toBe("launching")
  await launchDueSchedules(env, fake, fake.prove, HARD, due + 400_000)
  const row = (await scheduleRow(id))!
  expect(row.status).toBe("started")
  expect((await runRow(row.runId!))!.status).toBe("stopped")
})
