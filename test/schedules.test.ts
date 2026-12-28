import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { count, eq } from "drizzle-orm"
import { runs, scheduledRuns } from "../src/db"
import { launchDueSchedules } from "../src/schedules"
import {
  addAccessKey,
  balanceOf,
  call,
  db,
  fakeLauncher,
  issueKey,
  scheduleRow,
  spec,
  startRun,
  withCreditsDown,
  type Fake,
} from "./helpers"

// Отложенный прогон: запрос сохраняется, cron запускает его в своё время тем же createRun.
const at = (iso: string) => Date.parse(iso)
const HARD = { maxRps: 1000, maxDurationS: 10800 }
const launch = (fake: Fake, now: number) => launchDueSchedules(env, fake, fake.prove, HARD, now)
const stored = scheduleRow

describe("отложенный прогон", () => {
  it("start_at: ставится без списания, cron запускает в срок, кредит списывается при запуске, запрос стирается", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 10 })
    const now = at("2026-12-05T20:00:00Z")
    const queued = await startRun(fake, key, "sch-1", { ...spec(), start_at: "2026-12-05T20:10:00Z" }, now)
    expect(queued.status).toBe(202)
    expect(queued.body.schedule).toMatchObject({
      status: "scheduled",
      start_at: "2026-12-05T20:10:00.000Z",
      run_id: null,
    })
    expect(await balanceOf(key_id)).toBe(10)
    expect(fake.state.started).toHaveLength(0)
    // Повтор с тем же Idempotency-Key — то же расписание.
    expect(
      (await startRun(fake, key, "sch-1", { ...spec(), start_at: "2026-12-05T20:10:00Z" }, now)).body.schedule.id,
    ).toBe(queued.body.schedule.id)
    expect((await call(fake, "GET", "/me", { token: key, now })).body.schedules.map((s: any) => s.id)).toEqual([
      queued.body.schedule.id,
    ])

    expect(await launch(fake, at("2026-12-05T20:05:00Z"))).toBe(0)
    expect(await launch(fake, at("2026-12-05T20:10:30Z"))).toBe(1)
    expect(fake.state.started).toHaveLength(1)
    const row = await stored(queued.body.schedule.id)
    expect(row.status).toBe("started")
    expect(row.request).toBeNull()
    const shown = await call(fake, "GET", `/schedules/${queued.body.schedule.id}`, { token: key })
    expect(shown.body).toMatchObject({
      status: "started",
      run_id: row.runId,
      run: { id: row.runId, status: "starting" },
    })
    expect(await balanceOf(key_id)).toBeLessThan(10)
    // Второй cron ничего не запускает повторно.
    expect(await launch(fake, at("2026-12-05T20:11:30Z"))).toBe(0)
  })

  it("модель счёта не ответила при запуске: следующий cron повторяет запуск той же заявки", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 10 })
    const now = at("2026-12-05T20:00:00Z")
    const queued = await startRun(fake, key, "sch-down", { ...spec(), start_at: "2026-12-05T20:10:00Z" }, now)
    const id = queued.body.schedule.id
    // Прогоны модель не ведёт, а расписания — да: попытка записана, расписание ждёт следующей минуты.
    const down = withCreditsDown(fake)
    const half = { ...down, credits: { ...down.credits, schedules: fake.credits.schedules } }
    expect(await launch(half, at("2026-12-05T20:10:30Z"))).toBe(0)
    expect(
      await db
        .select({ status: scheduledRuns.status, errorCode: scheduledRuns.errorCode })
        .from(scheduledRuns)
        .where(eq(scheduledRuns.id, id))
        .get(),
    ).toEqual({ status: "scheduled", errorCode: "internal_error" })
    // Следующий cron повторяет тот же Idempotency-Key: заявка первой попытки идёт в модель и запускается.
    expect(await launch(fake, at("2026-12-05T20:11:30Z"))).toBe(1)
    expect(
      await db.select({ status: scheduledRuns.status }).from(scheduledRuns).where(eq(scheduledRuns.id, id)).get(),
    ).toEqual({ status: "started" })
    expect(fake.state.started).toHaveLength(1)
    expect(await balanceOf(key_id)).toBe(9)
  })

  it("модель не ответила: постановка — 503 без расписания, захват не меняет строку, следующий cron запускает", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 10 })
    const now = at("2026-12-05T20:00:00Z")
    const body = { ...spec(), start_at: "2026-12-05T20:10:00Z" }
    expect((await startRun(withCreditsDown(fake), key, "sch-503", body, now)).status).toBe(503)
    expect((await call(fake, "GET", "/me", { token: key, now })).body.schedules).toEqual([])
    const { id } = (await startRun(fake, key, "sch-503", body, now)).body.schedule
    expect(await launch(withCreditsDown(fake), at("2026-12-05T20:10:30Z"))).toBe(0)
    expect(await stored(id)).toMatchObject({ status: "scheduled", errorCode: null })
    expect(await launch(fake, at("2026-12-05T20:11:30Z"))).toBe(1)
    expect((await stored(id)).status).toBe("started")
  })

  it("тот же запрос дважды одновременно: одно расписание, второй ответ — оно же", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 10 })
    const now = at("2026-12-05T20:00:00Z")
    const body = { ...spec(), start_at: "2026-12-05T20:10:00Z" }
    const both = await Promise.all([1, 2].map(() => startRun(fake, key, "sch-twice", body, now)))
    const rows = await db.select().from(scheduledRuns).where(eq(scheduledRuns.keyId, key_id))
    expect(rows).toHaveLength(1)
    expect(both.map((r) => r.body.schedule?.id)).toEqual([rows[0]!.id, rows[0]!.id])
  })

  it("никто не запускал до deadline: start_missed без прогона и списания, запрос стёрт", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 10 })
    const now = at("2026-12-05T20:00:00Z")
    const queued = await startRun(fake, key, "sch-late", { ...spec(), start_at: "2026-12-05T20:10:00Z" }, now)
    expect(await launch(fake, at("2026-12-05T23:00:00Z"))).toBe(0)
    expect(await stored(queued.body.schedule.id)).toMatchObject({
      status: "failed",
      errorCode: "start_missed",
      runId: null,
      request: null,
    })
    expect(fake.state.started).toHaveLength(0)
    expect(await balanceOf(key_id)).toBe(10)
  })

  it("итог не записан: через 5 минут запуск берёт другой cron и находит тот же прогон", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 10 })
    const now = at("2026-12-05T20:00:00Z")
    const queued = await startRun(fake, key, "sch-cut", { ...spec(), start_at: "2026-12-05T20:10:00Z" }, now)
    const lost = () => Promise.reject(new Error("the answer was lost"))
    const cut = {
      ...fake,
      credits: { ...fake.credits, schedules: { ...fake.credits.schedules, start: lost, refuse: lost } },
    }
    await launch(cut, at("2026-12-05T20:10:30Z"))
    expect((await stored(queued.body.schedule.id)).status).toBe("launching")
    expect(await launch(fake, at("2026-12-05T20:12:30Z"))).toBe(0)
    expect(await launch(fake, at("2026-12-05T20:15:30Z"))).toBe(1)
    expect((await stored(queued.body.schedule.id)).status).toBe("started")
    expect(fake.state.started).toHaveLength(1)
    expect(await balanceOf(key_id)).toBe(9)
  })

  it("итог не записан, а ключ истёк до второй попытки: расписание показывает идущий прогон, а не отказ", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake, { credits: 10 })
    const now = at("2026-12-05T20:00:00Z")
    const writer = await addAccessKey(key_id, ["runs:write"], { expiresAt: at("2026-12-05T20:12:00Z") })
    const body = { ...spec(), start_at: "2026-12-05T20:10:00Z" }
    const { id } = (await startRun(fake, writer.secret, "sch-expired", body, now)).body.schedule
    const lost = () => Promise.reject(new Error("the answer was lost"))
    const cut = {
      ...fake,
      credits: { ...fake.credits, schedules: { ...fake.credits.schedules, start: lost, refuse: lost } },
    }
    await launch(cut, at("2026-12-05T20:10:30Z"))
    await launch(fake, at("2026-12-05T20:15:30Z"))
    const [run] = await db.select({ id: runs.id }).from(runs).where(eq(runs.keyId, key_id))
    expect(await stored(id)).toMatchObject({ status: "started", runId: run!.id, errorCode: null })
    expect(fake.state.started).toHaveLength(1)
  })

  it("отмена до старта: прогона нет, списания нет; чужой ключ расписания не видит", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 10 })
    const other = await issueKey(fake, { label: "other" })
    const now = at("2026-12-05T20:00:00Z")
    const queued = await startRun(fake, key, "sch-cancel", { ...spec(), start_at: "2026-12-05T21:00:00Z" }, now)
    const id = queued.body.schedule.id
    expect((await call(fake, "GET", `/schedules/${id}`, { token: other.key })).status).toBe(404)
    const cancelled = await call(fake, "POST", `/schedules/${id}/cancel`, { token: key, now })
    expect(cancelled.body).toMatchObject({ status: "cancelled" })
    expect((await stored(id)).request).toBeNull()
    expect(await launch(fake, at("2026-12-05T21:01:00Z"))).toBe(0)
    expect(fake.state.started).toHaveLength(0)
    expect(await balanceOf(key_id)).toBe(10)
  })

  it("start_when_window_opens: старт — начало ближайшего окна; окно уже открыто — прогон сразу; без окон — 400", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 20 })
    const saturdayNoon = at("2026-12-05T12:00:00Z")
    const body = { ...spec(), start_when_window_opens: true }
    expect((await startRun(fake, key, "sch-nowin", body, saturdayNoon)).body.error.code).toBe("no_test_windows")
    await call(fake, "PUT", "/me/windows/shop.example.com", {
      token: key,
      body: { tz: "UTC", windows: [{ days: "daily", from: "01:00", to: "05:00" }] },
      now: saturdayNoon,
    })
    const queued = await startRun(fake, key, "sch-win", body, saturdayNoon)
    expect(queued.body.schedule.start_at).toBe("2026-12-06T01:00:00.000Z")
    expect(fake.state.started).toHaveLength(0)
    const inWindow = await startRun(fake, key, "sch-open", body, at("2026-12-06T02:00:00Z"))
    expect(inWindow.status).toBe(202)
    expect(inWindow.body.status).toBe("starting")
    expect(fake.state.started).toHaveLength(1)
  })

  it("один Idempotency-Key — одно списание: повтор после закрытия окна отдаёт прогон, а не ставит второй", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 20 })
    await call(fake, "PUT", "/me/windows/shop.example.com", {
      token: key,
      body: { tz: "UTC", windows: [{ days: "daily", from: "01:00", to: "05:00" }] },
      now: at("2026-12-06T00:00:00Z"),
    })
    const body = { ...spec(), start_when_window_opens: true }
    const ran = await startRun(fake, key, "sch-same", body, at("2026-12-06T02:00:00Z"))
    expect(ran.body.status).toBe("starting")
    // Окно закрылось, клиент повторяет тот же запрос: прогон тот же, расписания нет.
    const again = await startRun(fake, key, "sch-same", body, at("2026-12-06T06:00:00Z"))
    expect([again.status, again.body.id, again.body.replayed]).toEqual([200, ran.body.id, true])
    expect(
      await db.select({ n: count() }).from(scheduledRuns).where(eq(scheduledRuns.idempotencyKey, "sch-same")).get(),
    ).toEqual({ n: 0 })
    // Ключ расписания нельзя использовать для обычного прогона.
    const queued = await startRun(
      fake,
      key,
      "sch-other",
      { ...spec(), start_at: "2026-12-07T01:30:00Z" },
      at("2026-12-06T06:00:00Z"),
    )
    expect(queued.status).toBe(202)
    const plain = await startRun(fake, key, "sch-other", spec(), at("2026-12-06T06:00:00Z"))
    expect([plain.status, plain.body.error.code]).toEqual([409, "idempotency_key_reused"])
    // Ключи вида schedule:/program: зарезервированы под запуски самого сервиса.
    expect(
      (await startRun(fake, key, `schedule:${queued.body.schedule.id}`, spec(), at("2026-12-06T06:00:00Z"))).body.error
        .code,
    ).toBe("idempotency_key_reserved")
  })

  it("занятый хост в момент старта — повтор до deadline, потом failed с кодом; неверный start_at и нехватка кредита — отказ сразу", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 10 })
    const now = at("2026-12-05T20:00:00Z")
    expect(
      (await startRun(fake, key, "sch-past", { ...spec(), start_at: "2026-12-05T19:00:00Z" }, now)).body.error.code,
    ).toBe("invalid_start_at")
    expect(
      (await startRun(fake, key, "sch-far", { ...spec(), start_at: "2026-12-20T19:00:00Z" }, now)).body.error.code,
    ).toBe("invalid_start_at")
    // Без пояса — отказ схемой: Worker прочёл бы время как UTC, а клиент имел в виду свой пояс.
    for (const zoneless of ["2026-12-05T20:30:00", "2026-12-06", "Dec 6 2026 02:00"]) {
      const refused = await startRun(fake, key, `sch-zoneless-${zoneless}`, { ...spec(), start_at: zoneless }, now)
      expect([refused.status, JSON.stringify(refused.body)]).toEqual([400, expect.stringContaining("time zone")])
    }
    const poor = await issueKey(fake, { label: "poor", credits: 1, max_duration_s: 600 })
    expect(
      (
        await startRun(
          fake,
          poor.key,
          "sch-poor",
          { ...spec({ duration_s: 300 }), start_at: "2026-12-05T20:30:00Z" },
          now,
        )
      ).body.error.code,
    ).toBe("insufficient_credit")

    const queued = await startRun(fake, key, "sch-busy", { ...spec(), start_at: "2026-12-05T20:10:00Z" }, now)
    // Тот же хост уже нагружает обычный прогон этого ключа.
    expect((await startRun(fake, key, "busy", spec(), at("2026-12-05T20:09:00Z"))).status).toBe(202)
    await launch(fake, at("2026-12-05T20:10:30Z"))
    expect(await stored(queued.body.schedule.id)).toMatchObject({ status: "scheduled", runId: null })
    const shown = await call(fake, "GET", `/schedules/${queued.body.schedule.id}`, { token: key })
    expect(shown.body.error.code).toBe("host_busy")
    await launch(fake, at("2026-12-05T21:10:30Z"))
    expect((await stored(queued.body.schedule.id)).status).toBe("failed")
  })
})
