import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"
import { diagnoseStreams } from "../../shared/analysis/streams.js"
import type { SharedSummary } from "../../shared/analysis/verdict.js"

const tempDirs: string[] = []
function writeFolder(arazzo: string): string {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-stream-rc-test-"))
  tempDirs.push(dir)
  writeFileSync(
    join(dir, "README.md"),
    `---
capacitylab: load-folder/1
application: stream-rc-test
arazzo: scenario.arazzo.yaml
openapi: { kind: none }
secrets: []
---
Stream reconnect and transport test.
`,
  )
  writeFileSync(join(dir, "scenario.arazzo.yaml"), arazzo)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const wrap = (steps: string) => `arazzo: 1.1.0
info: { title: stream, version: "1.0" }
sourceDescriptions:
  - { name: target, url: "https://api.example.com", type: openapi }
workflows:
  - workflowId: main
    summary: main
    steps:
${steps}
x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model: { kind: open, nominalRate: 1 }
  objective: { kind: none }
  correlation: { profile: capacitylab_target_telemetry, traceContext: w3c, loadRunIdHeader: x-capacitylab-load-run-id }
  mix: { main: 1 }
  units: { main: { one: iteration, many: iterations } }
  inputs: { main: {} }
`

describe("sse-reconnect-and-transport: CLI check, compile and diagnoseStreams", () => {
  test("compiles GET SSE feed with hold, transport: h2-multiplex and reconnect", () => {
    const dir = writeFolder(
      wrap(`      - stepId: feed
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1events/get"
        x-capacitylab-stream:
          hold: 120s
          transport: h2-multiplex
          reconnect:
            maxAttempts: 5
            delay: 1s
            respectRetry: true
            on: [broken, eof]
        successCriteria:
          - condition: "$statusCode == 200"`),
    )
    const loaded = readLoadFolder(dir)
    expect(Result.isSuccess(loaded)).toBe(true)
    if (Result.isSuccess(loaded)) {
      const compiled = compileExecutionSpec(loaded.success, {
        targets: { target: "https://api.example.com" },
        rps: 1,
        durationSeconds: 10,
      })
      expect(Result.isSuccess(compiled)).toBe(true)
      if (Result.isSuccess(compiled)) {
        const step = compiled.success.plan.workflows[0]!.program.steps[0] as Record<string, unknown>
        const cfg = step["streamConfig"] as Record<string, unknown>
        expect(cfg["transport"]).toBe("h2-multiplex")
        expect(cfg["reconnect"]).toEqual({
          maxAttempts: 5,
          delayMs: 1000,
          respectRetry: true,
          on: ["broken", "eof"],
        })
      }
    }
  })

  test("refuses reconnect on POST, ndjson, eof without hold, and out-of-range maxAttempts/delay", () => {
    const cases: [string, string][] = [
      [
        "POST with reconnect",
        wrap(`      - stepId: s
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1chat/post"
        x-capacitylab-stream:
          reconnect: { maxAttempts: 2 }
        requestBody: { contentType: application/json, payload: { stream: true } }
        successCriteria: [{ condition: "$statusCode == 200" }]`),
      ],
      [
        "ndjson with reconnect",
        wrap(`      - stepId: s
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1events/get"
        x-capacitylab-stream:
          format: ndjson
          hold: 30s
          reconnect: { maxAttempts: 2 }
        successCriteria: [{ condition: "$statusCode == 200" }]`),
      ],
      [
        "eof without hold",
        wrap(`      - stepId: s
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1events/get"
        x-capacitylab-stream:
          reconnect: { maxAttempts: 2, on: [eof] }
        successCriteria: [{ condition: "$statusCode == 200" }]`),
      ],
      [
        "maxAttempts > 20",
        wrap(`      - stepId: s
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1events/get"
        x-capacitylab-stream:
          hold: 30s
          reconnect: { maxAttempts: 21 }
        successCriteria: [{ condition: "$statusCode == 200" }]`),
      ],
      [
        "delay > 60s",
        wrap(`      - stepId: s
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1events/get"
        x-capacitylab-stream:
          hold: 120s
          reconnect: { maxAttempts: 2, delay: 90s }
        successCriteria: [{ condition: "$statusCode == 200" }]`),
      ],
    ]
    for (const [label, arazzo] of cases) {
      const res = readLoadFolder(writeFolder(arazzo))
      expect(Result.isFailure(res), label).toBe(true)
    }
  })

  test("diagnoseStreams detects buffering, outlier-resistant idle timeout and h2 fallback on single-stage runs", () => {
    const summary: SharedSummary = {
      schema: "capacitylab.summary/2",
      precision: "exact",
      statuses: { "200": 60 },
      unsent_dispatch: 0,
      unsent_slot: 0,
      duration_s: 120,
      requests: 60,
      rps_actual: 0.5,
      failed_rate: 0.3,
      latency_ms: { avg: 25000, min: 1000, med: 10000, p90: 55000, p95: 60000, p99: 60000, max: 60200 },
      operations: [
        {
          operation: "buffered",
          method: "POST",
          path: "/chat",
          requests: 20,
          latency_ms: { med: 10000, p95: 10100, p99: 10200 },
          stream: {
            requests: 20,
            events: 1000,
            output_tokens: 0,
            first_event_ms: { med: 9960, p95: 10050, p99: 10150 },
            endings: { done: 20 },
            buffered_streams: 20,
          },
        },
        {
          operation: "reasoning",
          method: "POST",
          path: "/reason",
          requests: 20,
          latency_ms: { med: 16000, p95: 16500, p99: 17000 },
          stream: {
            requests: 20,
            events: 400,
            output_tokens: 400,
            first_event_ms: { med: 15000, p95: 15200, p99: 15500 },
            endings: { done: 20 },
            buffered_streams: 0,
          },
        },
        {
          operation: "feed",
          method: "GET",
          path: "/events",
          requests: 20,
          latency_ms: { med: 60000, p95: 60200, p99: 60200 },
          stream: {
            requests: 20,
            events: 40,
            output_tokens: 0,
            first_event_ms: { med: 100, p95: 150, p99: 200 },
            endings: { broken: 20 },
            hold_ms: 120_000,
            broken_duration_ms: { p10: 59_800, med: 60_000, p90: 60_200 },
            requested_transport: "h2-multiplex",
            http1_streams: 20,
          },
        },
      ],
    }
    const warnings = diagnoseStreams(summary)
    expect(warnings.some((w) => w.includes("Step buffered") && w.includes("Proxy buffering"))).toBe(true)
    expect(warnings.some((w) => w.includes("Step reasoning"))).toBe(false)
    expect(warnings.some((w) => w.includes("Step feed") && w.includes("idle timeout") && w.includes("~60 s"))).toBe(
      true,
    )
    expect(warnings.some((w) => w.includes("Step feed") && w.includes("h2-multiplex") && w.includes("HTTP/1.1"))).toBe(
      true,
    )
  })
})
