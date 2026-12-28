import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { PartSecondBucket } from "../shared/bucket"

// #569: a part's second-bucket has size limits, so a broken or hostile generator cannot grow a frame without bound.
const ok = { k: 1, stage_id: "hold", sent: 10, failed: 1 }
const fits = Schema.is(PartSecondBucket)
const op = (i: number) => ({ i, operation: `op${i}`, sent: 1, failed: 0 })
const reasons = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`r${i}`, 1]))

describe("PartSecondBucket limits", () => {
  it("takes a bucket at the limits", () => {
    expect(fits(ok)).toBe(true)
    expect(fits({ ...ok, stage_id: "s".repeat(128) })).toBe(true)
    expect(fits({ ...ok, ops: Array.from({ length: 256 }, (_, i) => op(i)) })).toBe(true)
    expect(fits({ ...ok, media_failed: reasons(128) })).toBe(true)
    expect(fits({ ...ok, ops: [{ ...op(0), reasons: reasons(128) }] })).toBe(true)
  })
  it("refuses a name, an operation list or a reason map over the limit", () => {
    expect(fits({ ...ok, stage_id: "s".repeat(129) })).toBe(false)
    expect(fits({ ...ok, ops: [{ ...op(0), operation: "o".repeat(129) }] })).toBe(false)
    expect(fits({ ...ok, ops: Array.from({ length: 257 }, (_, i) => op(i)) })).toBe(false)
    expect(fits({ ...ok, media_failed: reasons(129) })).toBe(false)
    expect(fits({ ...ok, ops: [{ ...op(0), reasons: reasons(129) }] })).toBe(false)
    expect(fits({ ...ok, sent: -1 })).toBe(false)
  })
})
