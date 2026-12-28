import { describe, expect, it } from "vitest"
import { Schema } from "effect"
import { Run } from "../shared/api"
import { LiveFailures, liveFailureLines, liveFailuresOf, progressSnapshotOf } from "../shared/analysis/progress"

// Провалы живого хода (live-failures): причины по операциям и медиа видно по ходу, а не только в сводке.
describe("live failures", () => {
  const snapshot = {
    schema: "capacitylab.progress/2",
    operations: [
      { operation: "play", sent: 3, failed: 3, recent_p95_ms: 0, reasons: { media: 3 } },
      { operation: "login", sent: 9, failed: 5, recent_p95_ms: 12, reasons: { timeout: 2, "503": 3 } },
      { operation: "lobby", sent: 9, failed: 0, recent_p95_ms: 12 },
    ],
    media_failed: { token: 3 },
  }

  it("names the reasons of each failing operation, media by its own reasons", () => {
    const failures = liveFailuresOf(progressSnapshotOf(snapshot))
    expect(Schema.decodeUnknownSync(LiveFailures)(failures)).toEqual(failures)
    expect(liveFailureLines(failures)).toEqual([
      "play: 3 failed — media: token ×3",
      "login: 5 failed — 503 ×3, timeout ×2",
    ])
  })

  it("keeps an old snapshot without reasons readable", () => {
    const old = { operations: [{ operation: "login", sent: 9, failed: 2, recent_p95_ms: 1 }] }
    expect(liveFailureLines(liveFailuresOf(progressSnapshotOf(old)))).toEqual(["login: 2 failed"])
    expect(liveFailuresOf(progressSnapshotOf({ operations: [{ operation: "a", sent: 1, failed: 0 }] }))).toBeUndefined()
    expect(liveFailuresOf(null)).toBeUndefined()
  })

  it("shows media failures without a failing operation", () => {
    expect(liveFailureLines(liveFailuresOf(progressSnapshotOf({ media_failed: { no_media: 1, bad: "x" } })))).toEqual([
      "media: no_media ×1",
    ])
  })

  it("decodes a run with and without failures", () => {
    const base = { id: "r", status: "running", price: 1, summary: null, error: null, status_url: "u", report_url: null }
    expect(Schema.decodeUnknownSync(Run)(base).failures).toBeUndefined()
    expect(
      Schema.decodeUnknownSync(Run)({ ...base, failures: liveFailuresOf(progressSnapshotOf(snapshot)) }).failures
        ?.media_failed,
    ).toEqual({ token: 3 })
  })
})
