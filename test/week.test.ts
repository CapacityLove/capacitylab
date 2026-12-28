import { describe, expect, it } from "vitest"
import { isoWithOffset, zoneOf } from "../shared/views/time"
import { weekOf, windowIntervals, zonedToUtc, type WeekSchedule } from "../shared/views/week"

// schedule-timeline, задача 2: модель недели.

const MIN = 60_000
const HOUR = 60 * MIN
// Среда 2026-12-09 12:00 UTC; неделя ISO 2026-W50 — с понедельника 7 декабря.
const now = Date.UTC(2026, 11, 9, 12, 0)
const nights = {
  host: "shop.example.com",
  tz: "Europe/Berlin",
  windows: [{ days: [1, 2, 3, 4, 5], from: 22 * 60, to: 6 * 60 }],
}
const empty = { windows: [], runs: [], schedules: [] }
const scheduled = (startAt: number, extra: Partial<WeekSchedule> = {}): WeekSchedule => ({
  id: "sch_1",
  label: "R9",
  hosts: ["shop.example.com"],
  startAt,
  windowMs: 33 * MIN,
  runMs: 30 * MIN,
  ...extra,
})

describe("weekOf", () => {
  it("пустой ключ: неделя ISO с понедельника в поясе клиента, соседние недели, без событий", () => {
    const week = weekOf({ now, tz: "Europe/Moscow", ...empty })
    expect(week.week).toBe("2026-W50")
    expect(week.prev).toBe("2026-W49")
    expect(week.next).toBe("2026-W51")
    expect(week.start).toBe(Date.UTC(2026, 11, 6, 21, 0))
    expect(week.days.map((d) => d.date)).toEqual([
      "2026-12-07",
      "2026-12-08",
      "2026-12-09",
      "2026-12-10",
      "2026-12-11",
      "2026-12-12",
      "2026-12-13",
    ])
    expect(week.events).toEqual([])
    expect(week.beyondHorizon).toBe(false)
    expect(weekOf({ now, tz: "UTC", week: "2026-W53", ...empty }).week).toBe("2026-W53")
  })

  it("окно через полночь в другом поясе — один интервал, переведённый в пояс клиента", () => {
    const week = weekOf({ now, tz: "Europe/Moscow", ...empty, windows: [nights] })
    const windows = week.events.filter((e) => e.kind === "window")
    // Пн 22:00 Берлин = Вт 00:00 Москва, до Вт 06:00 Берлин = 08:00 Москва.
    expect(windows[0]).toMatchObject({ start: Date.UTC(2026, 11, 7, 21, 0), end: Date.UTC(2026, 11, 8, 5, 0) })
    // Пять ночей; воскресная ночь не открыта, утро понедельника — хвост пятничного окна ещё не в неделе.
    expect(windows).toHaveLength(5)
  })

  it("переход на летнее время: сутки 23 часа у клиента, окно по местному времени окна", () => {
    const week = weekOf({
      now: Date.UTC(2026, 2, 25, 12),
      tz: "Europe/Berlin",
      week: "2026-W13",
      ...empty,
      windows: [{ host: "a", tz: "Europe/Berlin", windows: [{ days: [0], from: 1 * 60, to: 4 * 60 }] }],
    })
    const sunday = week.days[6]!
    expect(sunday.date).toBe("2026-03-29")
    expect(sunday.end - sunday.start).toBe(23 * HOUR)
    const window = week.events.find((e) => e.kind === "window")!
    // 01:00 CET = 00:00 UTC, 04:00 CEST = 02:00 UTC: окно длится два часа по часам UTC.
    expect([window.start, window.end]).toEqual([Date.UTC(2026, 2, 29, 0), Date.UTC(2026, 2, 29, 2)])
    expect(
      windowIntervals(
        { tz: "America/New_York", windows: [{ days: [0], from: 0, to: 24 * 60 }] },
        zonedToUtc(2026, 3, 8, 0, 0, "America/New_York"),
        zonedToUtc(2026, 3, 9, 0, 0, "America/New_York"),
      )[0]!.end - zonedToUtc(2026, 3, 8, 0, 0, "America/New_York"),
    ).toBe(23 * HOUR)
  })

  it("отложенный прогон в окне: событие с хвостом запуска; вне окна — конфликт", () => {
    const inside = Date.UTC(2026, 11, 9, 22, 0)
    const week = weekOf({ now, tz: "UTC", ...empty, windows: [nights], schedules: [scheduled(inside)] })
    const event = week.events.find((e) => e.kind === "scheduled")!
    expect(event).toMatchObject({
      start: inside,
      end: inside + 33 * MIN,
      runEnd: inside + 30 * MIN,
      href: "/account/scheduled/sch_1",
    })
    expect(event.conflict).toBeUndefined()
    const outside = weekOf({
      now,
      tz: "UTC",
      ...empty,
      windows: [nights],
      schedules: [scheduled(Date.UTC(2026, 11, 10, 12, 0))],
    })
    expect(outside.events.find((e) => e.kind === "scheduled")!.conflict).toBe("window")
  })

  it("start_when_window_opens — от ближайшего подходящего начала окна", () => {
    const week = weekOf({
      now,
      tz: "UTC",
      ...empty,
      windows: [nights],
      schedules: [scheduled(now, { whenWindowOpens: true })],
    })
    // Ср 22:00 Берлин = 21:00 UTC; запас на минуту.
    expect(week.events.find((e) => e.kind === "scheduled")!.start).toBe(Date.UTC(2026, 11, 9, 21, 0))
  })

  it("программа из трёх шагов: шаги цепочкой после первого с «≈»", () => {
    const at = Date.UTC(2026, 11, 9, 22, 0)
    const week = weekOf({
      now,
      tz: "UTC",
      ...empty,
      windows: [nights],
      schedules: [
        scheduled(at, {
          program: [
            { kind: "confirm", durationMs: 20 * MIN },
            { kind: "soak", durationMs: 60 * MIN },
          ],
        }),
      ],
    })
    const steps = week.events.filter((e) => e.kind === "program")
    expect(steps.map((s) => [s.label, s.start, s.end, s.approx])).toEqual([
      ["confirm", at + 33 * MIN, at + 53 * MIN, true],
      ["soak", at + 53 * MIN, at + 113 * MIN, true],
    ])
  })

  it("пересечение с идущим прогоном того же хоста — host_busy; прогоны со ссылками", () => {
    const at = Date.UTC(2026, 11, 9, 12, 10)
    const week = weekOf({
      now,
      tz: "UTC",
      windows: [],
      runs: [
        {
          id: "r1",
          label: "R7",
          host: "shop.example.com",
          status: "running",
          start: now - 10 * MIN,
          end: null,
          plannedEnd: now + 20 * MIN,
        },
        { id: "r0", label: "R6", host: "shop.example.com", status: "done", start: now - 3 * HOUR, end: now - 2 * HOUR },
      ],
      schedules: [scheduled(at)],
    })
    expect(week.events.find((e) => e.kind === "scheduled")!.conflict).toBe("host_busy")
    const running = week.events.find((e) => e.id === "r1")!
    expect(running).toMatchObject({ end: now, href: "/account/runs/r1", status: "running" })
  })

  it("неделя дальше горизонта 7 дней — отметка", () => {
    expect(weekOf({ now, tz: "UTC", week: "2026-W52", ...empty }).beyondHorizon).toBe(true)
    expect(weekOf({ now, tz: "UTC", week: "2026-W51", ...empty }).beyondHorizon).toBe(false)
  })
})

describe("время в поясе (DateTime)", () => {
  it("время перехода на летнее, которого не было, — вперёд на длину перехода; время перехода на зимнее — первое из двух", () => {
    // 29.03.2026 02:30 в Берлине не было: 03:30 CEST = 01:30 UTC (прежний перебор смещений давал 00:30 UTC — 01:30 CET).
    expect(zonedToUtc(2026, 3, 29, 2, 30, "Europe/Berlin")).toBe(Date.UTC(2026, 2, 29, 1, 30))
    // 25.10.2026 02:30 в Берлине было дважды: первое — 02:30 CEST = 00:30 UTC.
    expect(zonedToUtc(2026, 10, 25, 2, 30, "Europe/Berlin")).toBe(Date.UTC(2026, 9, 25, 0, 30))
    // К западу от UTC — так же: 08.03 02:30 → 03:30 EDT, 01.11 01:30 — первое, EDT.
    expect(zonedToUtc(2026, 3, 8, 2, 30, "America/New_York")).toBe(Date.UTC(2026, 2, 8, 7, 30))
    expect(zonedToUtc(2026, 11, 1, 1, 30, "America/New_York")).toBe(Date.UTC(2026, 10, 1, 5, 30))
    // Бейрут переводит часы в полночь: 29.03 начинается в 01:00 EEST = 22:00 UTC, а не в 23:00 прошлых суток.
    expect(zonedToUtc(2026, 3, 29, 0, 0, "Asia/Beirut")).toBe(Date.UTC(2026, 2, 28, 22, 0))
    expect(isoWithOffset(zonedToUtc(2026, 10, 25, 2, 30, "Europe/Berlin"), "Europe/Berlin")).toBe(
      "2026-10-25T02:30:00+02:00",
    )
  })

  it("пояс из cookie: имя IANA и его синонимы — как есть, смещение и чужое — UTC", () => {
    // Браузеры называют один пояс по-разному (Chrome — Asia/Calcutta, Firefox — Asia/Kolkata): оба — пояс клиента.
    expect([zoneOf("Asia/Kolkata"), zoneOf("Asia/Calcutta"), zoneOf("Etc/UTC"), zoneOf("Europe/Berlin")]).toEqual([
      "Asia/Kolkata",
      "Asia/Calcutta",
      "Etc/UTC",
      "Europe/Berlin",
    ])
    expect([zoneOf(undefined), zoneOf(""), zoneOf("+03:00"), zoneOf("Mars/Olympus"), zoneOf("x".repeat(65))]).toEqual([
      "UTC",
      "UTC",
      "UTC",
      "UTC",
      "UTC",
    ])
  })
})
