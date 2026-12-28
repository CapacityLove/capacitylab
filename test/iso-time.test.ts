import { describe, expect, it } from "vitest"
import { instantOf, isIsoTimeWithZone } from "../shared/requests"

// #570: a wire time is decoded by DateTimeUtcFromString, and only with a time zone.
describe("instantOf", () => {
  it("decodes a time with a zone to its UTC instant", () => {
    expect(instantOf("2026-12-20T02:00:00+03:00")).toBe(Date.UTC(2026, 11, 19, 23, 0, 0))
    expect(instantOf("2026-12-20T02:00Z")).toBe(Date.UTC(2026, 11, 20, 2, 0, 0))
  })
  it("refuses a time without a zone, a date alone and a month that does not exist", () => {
    for (const value of ["2026-12-20T02:00:00", "2026-12-20", "2026-13-01T00:00:00Z", 1766196000000, null]) {
      expect(instantOf(value)).toBeUndefined()
      expect(isIsoTimeWithZone(value)).toBe(false)
    }
  })
})
