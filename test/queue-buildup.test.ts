import { describe, expect, it } from "vitest"
import queueBuildup from "../generator/engine/testdata/golden/queue-buildup.json"
import { detectQueueBuildup } from "../shared/analysis/analytics"

describe("queue buildup golden corpus (Go ↔ TS)", () => {
  for (const c of queueBuildup.cases)
    it(c.name, () => {
      const windows = c.windows.map((w) => ({ p95: w.p95Ms, rps: w.rps, inFlightAvg: w.inFlightAvg }))
      expect(detectQueueBuildup(windows, c.floorMs)).toBe(c.expect)
    })
})
