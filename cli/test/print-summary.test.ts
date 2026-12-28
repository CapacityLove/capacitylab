// printSummary публичного CLI (через printCloudRun): ответ поиска печатается как прежде, строка OTLP — новая (задача 21a).
import { describe, expect, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import type { CloudRunState } from "../cloud-runner.js"
import { printCloudRun } from "../commands/print.js"
import { liveStageLine } from "../../shared/analysis/search-answer.js"

const sample = JSON.parse(
  readFileSync(
    new URL("../../generator/engine/internal/summary/testdata/summary2-sample.json", import.meta.url).pathname,
    "utf8",
  ),
)

const search = {
  from: 20,
  to: 800,
  precision: 0.1,
  last_pass: 190,
  first_fail: 200,
  end: "precision",
  decisions: [
    { stage: "s1", start_s: 0, rps: 160, outcome: "pass", next_rps: 320 },
    { stage: "s2", start_s: 21, rps: 320, outcome: "fail", next_rps: 200, pause_s: 10 },
    { stage: "s3", start_s: 42, rps: 200, outcome: "fail" },
  ],
}

function printed(summary: Record<string, unknown>): string {
  const lines: string[] = []
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")))
  const err = spyOn(console, "error").mockImplementation(() => {})
  const run = {
    id: "r1",
    status: "done",
    price: 5,
    refunded: 1,
    summary: { ...sample, stages: undefined, ...summary },
    error: null,
    status_url: "",
    report_url: null,
  } as unknown as CloudRunState
  try {
    printCloudRun(run)
  } finally {
    log.mockRestore()
    err.mockRestore()
  }
  return lines.join("\n")
}

describe("printCloudRun summary", () => {
  test("prints the search answer and decisions as before, and the OTLP counters", () => {
    const out = printed({
      search,
      otlp: { exported: { points: 900, spans: 30, seconds: 60 }, dropped: { points: 0, spans: 0, seconds: 0 } },
    })
    expect(out).toContain(
      "Capacity search 20..800 it/s: holds 190 it/s, fails at 200 it/s: the limit is between them, within 10%.",
    )
    expect(out).toContain("  s2 at 21 s, 320 it/s: fail -> 10 s pause, 200 it/s")
    expect(out).toContain("  s3 at 42 s, 200 it/s: fail -> end")
    expect(out).toContain("OTLP export: sent 900 points, 30 spans, 60 s of metrics; nothing dropped")
    expect(out.indexOf("Capacity search")).toBeLessThan(out.indexOf("OTLP export"))
  })

  test("names what was dropped and the last error; no OTLP line without telemetry", () => {
    const out = printed({
      otlp: {
        exported: { points: 0, spans: 0, seconds: 0 },
        dropped: { points: 120, spans: 4, seconds: 60 },
        last_error: "connection refused",
      },
    })
    expect(out).toContain(
      "OTLP export: sent 0 points, 0 spans, 0 s of metrics; dropped 120 points, 4 spans, 60 s of metrics; last error: connection refused",
    )
    expect(printed({})).not.toContain("OTLP export")
  })

  test("prints per-step SSE metrics and live stage first event p95", () => {
    const out = printed({
      stream: {
        requests: 200,
        events: 5000,
        output_tokens: 5000,
        first_event_ms: { med: 500, p95: 1500, p99: 2000 },
        no_first_event: 2,
      },
      operations: [
        {
          operation: "suggest",
          method: "POST",
          path: "/suggest",
          requests: 100,
          latency_ms: { med: 800, p95: 1200, p99: 1500 },
          stream: {
            requests: 100,
            events: 1000,
            output_tokens: 1000,
            first_event_ms: { med: 150, p95: 220, p99: 300 },
            no_first_event: 0,
          },
        },
        {
          operation: "chat",
          method: "POST",
          path: "/chat",
          requests: 100,
          latency_ms: { med: 5000, p95: 8000, p99: 9000 },
          stream: {
            requests: 100,
            events: 4000,
            output_tokens: 4000,
            first_event_ms: { med: 1100, p95: 1800, p99: 2100 },
            no_first_event: 2,
          },
        },
      ],
    })
    expect(out).toContain("Streams: 200, first event p50=500ms p95=1500ms p99=2000ms, no first event=2")
    expect(out).toContain("  suggest: 100 streams, first event p50=150ms p95=220ms, 1000 tokens")
    expect(out).toContain("  chat: 100 streams, first event p50=1100ms p95=1800ms, no first event=2, 4000 tokens")

    const line = liveStageLine({
      id: "s1",
      start_s: 0,
      duration_s: 22,
      rps: 4,
      requests: 80,
      failed: 0,
      p95_ms: 8500,
      first_event_p95_ms: 420.4,
      verdict: "pass",
      end: "pass",
    })
    expect(line).toContain("first event p95=420ms")
  })
})

describe("группы", () => {
  test("печатаются деревом, с базой", () => {
    const row = { workflow: "buy", runs: 40, duration_ms: { med: 1, p95: 1400.4, p99: 2 } }
    const groups = [
      { ...row, path: "page", failed: 2, response_ms: { med: 1, p95: 400, p99: 2 } },
      { ...row, path: "page/pay", cut: 3 },
    ]
    const out = printed({ groups })
    expect(out).toContain("  buy: page -> 40, 5.0%, 1400ms, 400ms")
    expect(out).toContain("  buy:   pay -> 40, 0.0%, 1400ms, -, 3 cut by the stop")
  })
})
