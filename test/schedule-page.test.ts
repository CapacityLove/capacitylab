import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { eq } from "drizzle-orm"
import { handle } from "../src/app"
import { scheduledRuns, type ScheduledRunRow } from "../src/db"
import { slotRangeOf } from "../src/ui/schedule"
import { addSchedule, call, db, fakeLauncher, issueKey, ORIGIN, spec, startRun, signedIn, linkUser } from "./helpers"

const scheduleRow = (id: string) => db.select().from(scheduledRuns).where(eq(scheduledRuns.id, id)).get()

// schedule-timeline, задача 3: /account/schedule — неделя ключа, JSON для календаря и таблица без JS.
const at = (iso: string) => Date.parse(iso)
// Суббота 5 декабря 2026, 20:00 UTC: неделя ISO 2026-W49.
const now = at("2026-12-05T20:00:00Z")

async function setup(name: string) {
  const fake = fakeLauncher()
  const issued = await issueKey(fake, { credits: 64, max_concurrent_runs: 5 })
  await linkUser(fake, issued.key_id, `user_${name}`)
  const cookie = await signedIn(name, `${name}@example.com`)
  const get = (path: string, extra = "") =>
    handle(
      new Request(`${ORIGIN}${path}`, { headers: { cookie: cookie + extra, "accept-language": "ru" } }),
      env,
      fake,
      now + 1_000,
      fake.prove,
    )
  return { fake, issued, get }
}

const dataOf = (page: string) =>
  JSON.parse(/<script type="application\/json" id="week-data">([^<]*)<\/script>/.exec(page)![1]!)

describe("страница расписания", () => {
  it("окно, отложенный прогон и прошедший прогон — в JSON календаря и в таблице, в поясе клиента", async () => {
    const { fake, issued, get } = await setup("schedweek1")
    await call(fake, "PUT", "/me/windows/shop.example.com", {
      token: issued.key,
      body: { tz: "UTC", windows: [{ days: "daily", from: "21:00", to: "23:00" }] },
      now,
    })
    const queued = await startRun(fake, issued.key, "week-sch", { ...spec(), start_at: "2026-12-05T21:00:00Z" }, now)
    expect(queued.status, JSON.stringify(queued.body)).toBe(202)
    const row = (await scheduleRow(queued.body.schedule.id))!
    expect(JSON.parse(row.hosts!)).toEqual(["shop.example.com"])
    expect(row.windowMs).toBeGreaterThan(row.runMs!)

    const page = await (await get("/account/schedule", "; tz=Europe%2FMoscow")).text()
    expect(page).toContain('<script src="/vendor/event-calendar-5.23.0.min.js" defer')
    const data = dataOf(page)
    expect(data.view).toBe("timeGridWeek")
    expect(data.date).toBe("2026-12-05")
    const scheduled = data.events.find((e: any) => e.kind === "scheduled")
    // 21:00 UTC = 00:00 Москва следующего дня.
    expect(scheduled).toMatchObject({
      start: "2026-12-06 00:00",
      resourceId: "shop.example.com",
      href: `/account/scheduled/${queued.body.schedule.id}`,
    })
    expect(scheduled.conflict).toBeUndefined()
    expect(data.events.filter((e: any) => e.kind === "window").length).toBeGreaterThan(0)
    expect(page).toContain('<span class="tz muted">Europe/Moscow</span>')
    expect(page).toContain('<table class="week-table">')
    expect(page).toContain("2026-12-06 00:00–")
    expect(page).toContain("окно shop.example.com")
    // Шапка по макету: «30 ноября – 6 декабря» (неделя через месяц).
    expect(page).toContain("<strong>30 ноября – 6 декабря</strong>")
  })

  it("соседние недели и виды ссылками; по хостам — ресурсы; неделя дальше горизонта — подсказка", async () => {
    const { get } = await setup("schedweek2")
    const page = await (await get("/account/schedule?week=2026-W49&view=hosts")).text()
    expect(page).toContain('href="/account/schedule?week=2026-W48&amp;view=hosts"')
    expect(page).toContain('href="/account/schedule?week=2026-W50&amp;view=hosts"')
    expect(dataOf(page).view).toBe("resourceTimeGridWeek")
    expect(page).toContain("На этой неделе ничего нет.")
    const far = await (await get("/account/schedule?week=2026-W52")).text()
    expect(far).toContain("не дальше чем на 7 дней")
  })

  it("JSON-блок не даёт закрыть script: метка прогона с </script> экранирована", async () => {
    const { fake, issued, get } = await setup("schedweek3")
    const started = await startRun(fake, issued.key, "week-run", spec({ smoke: true }), now - 60_000)
    expect(started.status).toBe(202)
    await db.update(scheduledRuns).set({ step: "</script><b>" }).where(eq(scheduledRuns.keyId, issued.key_id))
    await addSchedule(
      {
        id: "sch_x",
        keyId: issued.key_id,
        step: "</script><b>",
        windowMs: 900_000,
        runMs: 600_000,
        hosts: JSON.stringify(["shop.example.com"]),
      },
      now,
    )
    const page = await (await get("/account/schedule")).text()
    expect(page).not.toContain("</script><b>")
    expect(dataOf(page).events.find((e: any) => e.kind === "scheduled").title).toBe("</script><b>")
    const run = dataOf(page).events.find((e: any) => e.kind === "run")
    expect(run).toMatchObject({ status: "starting", title: "R1" })
    expect(run.icon).toContain("<path")
    expect(run.tip).toContain("R1 · ")
  })
})

describe("вид отложенного прогона и программа", () => {
  it("начало по времени клиента, через сколько, конец окна; программа в неделе; данных в data-* нет; чужой — 404", async () => {
    const { fake, issued, get } = await setup("schedweek4")
    await call(fake, "PUT", "/me/windows/shop.example.com", {
      token: issued.key,
      body: { tz: "Europe/Berlin", windows: [{ days: "daily", from: "22:00", to: "06:00" }] },
      now,
    })
    await addSchedule(
      {
        id: "sch_prog1",
        keyId: issued.key_id,
        step: "search",
        program: "{}",
        startAt: at("2026-12-05T23:00:00Z"),
        deadline: at("2026-12-06T00:00:00Z"),
        windowMs: 3 * 3_600_000,
        runMs: 3 * 3_600_000 - 180_000,
        hosts: JSON.stringify(["shop.example.com"]),
      },
      now,
    )
    const week = await (await get("/account/schedule", "; tz=Europe%2FMoscow")).text()
    expect(dataOf(week).events.find((e: any) => e.kind === "scheduled")).toMatchObject({
      title: "search",
      start: "2026-12-06 02:00",
      end: "2026-12-06 05:00",
    })
    expect(week).not.toMatch(/data-[a-z-]+="[^"]*(shop\.example\.com|search)/)
    const view = await get("/account/scheduled/sch_prog1", "; tz=Europe%2FMoscow")
    expect(view.status).toBe(200)
    const text = await view.text()
    expect(text).toContain("2026-12-06 02:00")
    expect(text).toContain("через 3 ч")
    expect(text).toContain("закончится к 05:00")
    const other = await setup("schedweek5")
    expect((await other.get("/account/scheduled/sch_prog1")).status).toBe(404)
  })
})

describe("отмена из браузера", () => {
  const post = (fake: any, runEnv: any, cookie: string, path: string, origin: string) =>
    handle(
      new Request(`${ORIGIN}${path}`, { method: "POST", headers: { cookie, origin, "accept-language": "ru" } }),
      runEnv,
      fake,
      now + 1_000,
      fake.prove,
    )

  it("свой — отменён и редирект на неделю; чужой — 404; чужой Origin — 403; запущенный — в вид прогона", async () => {
    const fake = fakeLauncher()
    const mine = await issueKey(fake, { credits: 64 })
    const theirs = await issueKey(fake, { credits: 64 })
    await linkUser(fake, mine.key_id, "user_schedcancel1")
    const cookie = await signedIn("schedcancel1", "schedcancel1@example.com")
    const insert = (
      id: string,
      keyId: string,
      status: ScheduledRunRow["status"] = "scheduled",
      runId: string | null = null,
    ) => addSchedule({ id, keyId, status, runId }, now)
    await insert("sch_mine1", mine.key_id)
    await insert("sch_theirs1", theirs.key_id)
    await insert("sch_started1", mine.key_id, "started", "run_started1")
    const status = async (id: string) => (await scheduleRow(id))?.status

    const view = await (
      await handle(
        new Request(`${ORIGIN}/account/scheduled/sch_mine1`, { headers: { cookie } }),
        env,
        fake,
        now + 1_000,
        fake.prove,
      )
    ).text()
    expect(view).toContain('action="/account/scheduled/sch_mine1/cancel"')

    expect((await post(fake, env, cookie, "/account/scheduled/sch_mine1/cancel", "https://evil.example")).status).toBe(
      403,
    )
    expect(await status("sch_mine1")).toBe("scheduled")
    const done = await post(fake, env, cookie, "/account/scheduled/sch_mine1/cancel", ORIGIN)
    expect(done.status).toBe(303)
    expect(done.headers.get("location")).toBe("/account/schedule")
    expect(await status("sch_mine1")).toBe("cancelled")

    expect((await post(fake, env, cookie, "/account/scheduled/sch_theirs1/cancel", ORIGIN)).status).toBe(404)
    expect(await status("sch_theirs1")).toBe("scheduled")

    const started = await post(fake, env, cookie, "/account/scheduled/sch_started1/cancel", ORIGIN)
    expect(started.status).toBe(303)
    expect(started.headers.get("location")).toBe("/account/runs/run_started1")
  })
})

describe("часы сетки недели", () => {
  const ev = (start: string, end: string) => ({ start, end })
  it("час запаса, не уже 8 часов, без событий 08–20, через полночь — сутки", () => {
    expect(slotRangeOf([])).toEqual({ slotMinTime: "08:00", slotMaxTime: "20:00" })
    expect(
      slotRangeOf([ev("2026-12-07 10:15", "2026-12-07 10:40"), ev("2026-12-08 18:00", "2026-12-08 18:30")]),
    ).toEqual({ slotMinTime: "09:00", slotMaxTime: "20:00" })
    expect(slotRangeOf([ev("2026-12-07 12:00", "2026-12-07 12:30")])).toEqual({
      slotMinTime: "09:00",
      slotMaxTime: "17:00",
    })
    expect(slotRangeOf([ev("2026-12-07 22:00", "2026-12-07 23:30")])).toEqual({
      slotMinTime: "16:00",
      slotMaxTime: "24:00",
    })
    expect(slotRangeOf([ev("2026-12-07 23:00", "2026-12-08 00:00")])).toEqual({
      slotMinTime: "16:00",
      slotMaxTime: "24:00",
    })
    expect(slotRangeOf([ev("2026-12-07 23:00", "2026-12-08 01:00")])).toEqual({
      slotMinTime: "00:00",
      slotMaxTime: "24:00",
    })
  })
})
