import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { launchDueSchedules } from "../src/schedules"
import { call, fakeLauncher, issueKey, OPERATOR, runRow, scheduleRow, spec, startRun } from "./helpers"

const HARD = { maxRps: 1000, maxDurationS: 10800 }
const made = Date.parse("2026-12-05T20:00:00Z")
const due = Date.parse("2026-12-05T20:10:00Z")

describe("путь понимается буквально", () => {
  it("другое написание /admin и /runs не открывает обработчик", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    for (const [method, path] of [
      ["GET", "/ADMIN/keys"],
      ["GET", "/%61dmin/keys"],
      ["GET", "/Admin/feedback"],
      ["POST", `/%61dmin/keys/${key_id}/rotate`],
      ["POST", "/ADMIN/keys"],
    ] as const) {
      const answer = await call(fake, method, path, {})
      expect([path, answer.status]).toEqual([path, 404])
    }
    for (const path of ["/RUNS", "/%72uns"])
      expect((await call(fake, "POST", path, { token: key, body: spec() })).status).toBe(404)
    expect((await call(fake, "GET", "/me", { token: key })).status).toBe(200)
    expect((await call(fake, "GET", "/admin/keys", {})).status).toBe(401)
    expect((await call(fake, "GET", "/admin/nothing", {})).status).toBe(401)
    expect((await call(fake, "GET", "/admin/keys", { token: OPERATOR })).status).toBe(200)
  })
})

/** Расписание, чей запуск уже захвачен cron, когда приходит `during`. */
async function whileLaunching(
  during: (fake: ReturnType<typeof fakeLauncher>, at: { key: string; keyId: string; id: string }) => Promise<unknown>,
) {
  const fake = fakeLauncher()
  const { key, key_id: keyId } = await issueKey(fake, { credits: 10 })
  const queued = await startRun(fake, key, "during", { ...spec(), start_at: new Date(due).toISOString() }, made)
  const id = queued.body.schedule.id as string
  const claim = fake.credits.schedules.claim
  const credits = {
    ...fake.credits,
    schedules: {
      ...fake.credits.schedules,
      claim: async (command: Parameters<typeof claim>[0]) => {
        const result = await claim(command)
        await during(fake, { key, keyId, id })
        return result
      },
    },
  }
  await launchDueSchedules(env, { launcher: fake.launcher, credits }, fake.prove, HARD, due)
  return { fake, row: (await scheduleRow(id))! }
}

describe("отмена посреди запуска", () => {
  it("клиент: отмена принята, созданный прогон остановлен", async () => {
    let answer: { status: number; body: { status?: string; error?: { code: string } } } | undefined
    const { row } = await whileLaunching(async (fake, { key, id }) => {
      answer = await call(fake, "POST", `/schedules/${id}/cancel`, { token: key, now: due })
    })
    expect(answer!.status).toBe(200)
    expect(answer!.body).toMatchObject({ status: "launching", error: { code: "cancel_requested" } })
    expect((await runRow(row.runId!))!.status).toBe("stopped")
  })

  it("перевыпуск ключа: прогон утёкшего ключа остановлен", async () => {
    const { row } = await whileLaunching((fake, { keyId }) =>
      call(fake, "POST", `/admin/keys/${keyId}/rotate`, { token: OPERATOR, now: due }),
    )
    expect((await runRow(row.runId!))!.status).toBe("stopped")
  })

  it("запуск отложен (хост занят): расписание отменено, нового прогона нет", async () => {
    const { fake, row } = await whileLaunching(async (fake, { key, id }) => {
      expect((await startRun(fake, key, "busy", spec(), due)).status).toBe(202)
      await call(fake, "POST", `/schedules/${id}/cancel`, { token: key, now: due })
    })
    expect([row.status, row.runId]).toEqual(["cancelled", null])
    expect(fake.state.started).toHaveLength(1)
  })
})
