import { expect, test } from "bun:test"
import { parseAt } from "../schedule.js"

test("--at: HH:MM is the next such local time, an ISO time needs an offset", () => {
  const now = new Date(2026, 11, 5, 21, 30).getTime()
  expect(parseAt("02:00", now)).toBe(new Date(2026, 11, 6, 2, 0).toISOString())
  expect(parseAt("23:15", now)).toBe(new Date(2026, 11, 5, 23, 15).toISOString())
  expect(parseAt("21:30", now)).toBe(new Date(2026, 11, 6, 21, 30).toISOString())
  expect(parseAt("2026-12-06T02:00+03:00", now)).toBe("2026-12-05T23:00:00.000Z")
  expect(parseAt("2026-12-06T02:00Z", now)).toBe("2026-12-06T02:00:00.000Z")
  expect(parseAt("2026-12-06T02:00", now)).toBeUndefined()
  expect(parseAt("25:00", now)).toBeUndefined()
  expect(parseAt("tonight", now)).toBeUndefined()
})
