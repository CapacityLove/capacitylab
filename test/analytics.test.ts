import { describe, expect, it } from "vitest"
import { attributeDegradation, detectQueueBuildup } from "../shared/analysis/analytics"

describe("online-run-diagnostics", () => {
  it("detects slowly growing queue and ignores steady noise", () => {
    expect(
      detectQueueBuildup(
        [
          { p95: 104, rps: 100, inFlightAvg: 20 },
          { p95: 108, rps: 100, inFlightAvg: 24 },
          { p95: 112, rps: 100, inFlightAvg: 29 },
        ],
        5,
      ),
    ).toBe(true)
    expect(
      detectQueueBuildup(
        [
          { p95: 40, rps: 5, inFlightAvg: 1 },
          { p95: 41, rps: 5, inFlightAvg: 1.4 },
          { p95: 40, rps: 5, inFlightAvg: 1.8 },
        ],
        1,
      ),
    ).toBe(false)
  })
  it("attributes region vs origin", () => {
    const region = attributeDegradation([
      {
        region: "fra",
        weight: 50,
        baselineP95: 25,
        windowP95: 27,
        errRate: 0,
        minErrRate: 0,
      },
      {
        region: "iad",
        weight: 50,
        baselineP95: 30,
        windowP95: 210,
        errRate: 0,
        minErrRate: 0,
      },
    ])
    expect(region).toEqual({ scope: "region", region: "iad", delta_p95_ms: 180 })
    const origin = attributeDegradation([
      {
        region: "fra",
        weight: 1,
        baselineP95: 30,
        windowP95: 180,
        errRate: 0,
        minErrRate: 0,
      },
      {
        region: "iad",
        weight: 1,
        baselineP95: 30,
        windowP95: 185,
        errRate: 0,
        minErrRate: 0,
      },
    ])
    expect(origin?.scope).toBe("origin")
  })
})
