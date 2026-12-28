import { describe, expect, it } from "vitest"
import { formatClock, formatWhen, zoneOf } from "../shared/views/time"
import { readFileSync } from "node:fs"

// schedule-timeline, задача 1: пояс клиента.

describe("zoneOf", () => {
  it("известный пояс IANA — он; чужой, пустой, без cookie — UTC", () => {
    expect(zoneOf("Europe/Moscow")).toBe("Europe/Moscow")
    expect(zoneOf("Mars/Base")).toBe("UTC")
    expect(zoneOf("")).toBe("UTC")
    expect(zoneOf(undefined)).toBe("UTC")
    expect(zoneOf("x".repeat(100))).toBe("UTC")
  })
})

describe("formatWhen", () => {
  it("время в поясе клиента; переход на летнее время — по правилам пояса", () => {
    const t = Date.UTC(2026, 11, 12, 11, 5)
    expect(formatWhen(t, "UTC")).toBe("2026-12-12 11:05")
    expect(formatWhen(t, "Europe/Moscow")).toBe("2026-12-12 14:05")
    // Берлин: 29 марта 2026 в 01:00 UTC часы переводятся с 02:00 на 03:00.
    expect(formatClock(Date.UTC(2026, 2, 29, 0, 30), "Europe/Berlin")).toBe("01:30")
    expect(formatClock(Date.UTC(2026, 2, 29, 1, 30), "Europe/Berlin")).toBe("03:30")
    expect(formatClock(Date.UTC(2026, 2, 29, 0, 0), "America/New_York")).toBe("20:00")
  })
})

describe("cookie tz из браузера", () => {
  it("скрипт кабинета ставит tz, только если её нет: выбор в настройках не перетирается", () => {
    const html = readFileSync("public/cabinet.js", "utf8")
    expect(html).toContain("if (!/(?:^|;\\s*)tz=/.test(document.cookie))")
    expect(html).toContain("Intl.DateTimeFormat().resolvedOptions().timeZone")
  })
})
