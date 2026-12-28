import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"
import { parseStopBlock, parseStopWhen } from "../stop.js"
import { parseSlo, searchFromRefusal } from "../search.js"
import { histogramOf } from "../../shared/analysis/histogram.js"
import { describeStop } from "../commands/print.js"
import {
  stageMinAnswers,
  stageVerdict,
  type SharedStageSummary,
  type SharedStopCondition,
} from "../../shared/analysis/verdict.js"

const tempDirs: string[] = []
function writeFolder(arazzo: string): string {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-llm-metrics-"))
  tempDirs.push(dir)
  writeFileSync(
    join(dir, "README.md"),
    `---
capacitylab: load-folder/1
application: llm-metrics-test
arazzo: scenario.arazzo.yaml
openapi: { kind: none }
secrets: []
---
LLM metrics test.
`,
  )
  writeFileSync(join(dir, "scenario.arazzo.yaml"), arazzo)
  return dir
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const wrap = (steps: string) => `arazzo: 1.1.0
info: { title: llm-metrics, version: "1.0" }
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

const step = (streamBlock: string, timeout?: string) => `      - stepId: chat
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1v1~1chat~1completions/post"${
          timeout === undefined
            ? ""
            : `
        timeout: ${timeout}`
        }
        x-capacitylab-stream:
${streamBlock}
        requestBody:
          contentType: application/json
          payload: { model: m, stream: true, messages: [] }
        successCriteria:
          - condition: "$statusCode == 200"`

describe("llm-inference-metrics: pricing, check, stop/search", () => {
  test("compiles pricing into streamConfig and structured workflows", () => {
    const dir = writeFolder(
      wrap(step("          format: sse\n          pricing: { input_per_mtok: 0.15, output_per_mtok: 0.6 }")),
    )
    const loaded = readLoadFolder(dir)
    if (Result.isFailure(loaded)) throw new Error(JSON.stringify(loaded.failure))
    const compiled = compileExecutionSpec(loaded.success, {
      targets: { target: "https://api.example.com" },
      rps: 1,
      durationSeconds: 10,
    })
    if (Result.isFailure(compiled)) throw new Error(JSON.stringify(compiled.failure))
    const steps = compiled.success.plan.workflows[0]!.program.steps as readonly Record<string, unknown>[]
    expect(steps[0]!["streamConfig"]).toMatchObject({ pricing: { input_per_mtok: 0.15, output_per_mtok: 0.6 } })
  })

  test("compiles pricing on a structured workflow streaming step", () => {
    const dir = writeFolder(
      wrap(`      - stepId: chat
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1v1~1chat~1completions/post"
        requestBody: { contentType: application/json, payload: { model: m, stream: true } }
        successCriteria:
          - { condition: "$statusCode == 200" }
        x-capacitylab-stream:
          format: sse
          pricing: { output_per_mtok: 0.6 }
        onSuccess:
          - { name: end, type: end }`),
    )
    const loaded = readLoadFolder(dir)
    if (Result.isFailure(loaded)) throw new Error(JSON.stringify(loaded.failure))
    const compiled = compileExecutionSpec(loaded.success, {
      targets: { target: "https://api.example.com" },
      rps: 1,
      durationSeconds: 10,
    })
    if (Result.isFailure(compiled)) throw new Error(JSON.stringify(compiled.failure))
    expect(JSON.stringify(compiled.success.plan.workflows)).toContain('"pricing":{"output_per_mtok":0.6}')
  })

  test("refuses invalid pricing values, unknown fields and wrong place", () => {
    const cases: readonly string[] = [
      "          format: sse\n          pricing: {}",
      "          format: sse\n          pricing: { input_per_mtok: -1 }",
      "          format: sse\n          pricing: { input_per_mtok: 100001 }",
      '          format: sse\n          pricing: { output_per_mtok: "0.6" }',
      "          format: sse\n          pricing: { input_per_mtok: 0.1, extra: 1 }",
    ]
    for (const block of cases) {
      const res = readLoadFolder(writeFolder(wrap(step(block))))
      expect(Result.isFailure(res)).toBe(true)
    }
    const wrongPlace = `      - stepId: chat
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1v1~1chat/post"
        pricing: { input_per_mtok: 0.15 }
        x-capacitylab-stream: sse
        successCriteria:
          - condition: "$statusCode == 200"`
    expect(Result.isFailure(readLoadFolder(writeFolder(wrap(wrongPlace))))).toBe(true)
  })

  test("parses tpot in stop.when, --stop-when and --slo, refuses non-streaming scenarios", () => {
    const scope = {
      workflows: ["main"],
      operations: ["chat"],
      streamOperations: ["chat"],
      streamWorkflows: ["main"],
      wsOperations: [],
      wsReplyOperations: [],
      streamReplyOperations: [],
    }
    const ok = parseStopBlock({ when: [{ tpot: { p95: "50ms" } }] }, scope, "/stop")
    if (Result.isFailure(ok)) throw new Error(JSON.stringify(ok.failure))
    expect(ok.success.conditions[0]).toMatchObject({ bounds: [{ metric: "tpot", percentile: 95, maxMs: 50 }] })
    expect(
      Result.isFailure(
        parseStopBlock({ when: [{ tpot: { p95: "50ms" } }] }, { ...scope, streamOperations: [] }, "/stop"),
      ),
    ).toBe(true)
    const when = parseStopWhen("tpot_p95>50ms")
    if (Result.isFailure(when)) throw new Error(when.failure)
    expect(when.success).toMatchObject({
      kind: "conditions",
      condition: { bounds: [{ metric: "tpot", percentile: 95, maxMs: 50 }] },
    })
    const slo = parseSlo("tpot_p50<40ms")
    if (Result.isFailure(slo)) throw new Error(slo.failure)
    expect(slo.success).toMatchObject({ bounds: [{ metric: "tpot", percentile: 50, maxMs: 40 }] })
    expect(Result.isFailure(parseSlo("tpot_p95<0ms"))).toBe(true)
    expect(
      describeStop({
        windowSeconds: 20,
        conditions: [{ label: "tpot", bounds: [{ metric: "tpot", percentile: 95, maxMs: 50 }] }],
      }),
    ).toContain("tpot p95 >= 50ms")
  })

  test("tpot search coverage accounts for stream timeout T and p50/p95 minima", () => {
    const stop = {
      windowSeconds: 20,
      conditions: [{ label: "tpot", bounds: [{ metric: "tpot" as const, percentile: 95 as const, maxMs: 50 }] }],
    }
    const refused = searchFromRefusal(
      { fromRps: 1, toRps: 8, precision: 0.1, holdMinSeconds: 20, holdMaxSeconds: 180 },
      stop,
      30,
    )
    expect(refused).toContain("145 s after the transition")
    expect(refused).toContain("30 s stream timeout")
    expect(
      searchFromRefusal({ fromRps: 2, toRps: 8, precision: 0.1, holdMinSeconds: 20, holdMaxSeconds: 200 }, stop, 30),
    ).toBeUndefined()
    expect(stageMinAnswers([{ label: "p50", bounds: [{ metric: "tpot", percentile: 50, maxMs: 40 }] }]).answers).toBe(4)
  })

  test("verdict counts no_tpot as a violation in the denominator and p50 minimum is 4", () => {
    const stageOf = (samples: number, noTpot: number, us: number): SharedStageSummary =>
      ({
        id: "s1",
        duration_s: 10,
        start_rps: 10,
        target_rps: 10,
        requests: samples + noTpot,
        failed_rate: 0,
        latency_ms: { med: 1, p95: 1, p99: 1 },
        stream: {
          requests: samples + noTpot,
          events: samples,
          output_tokens: samples,
          first_event_ms: { med: 1, p95: 1, p99: 1 },
          tpot_ms: { med: us / 1000, p95: us / 1000, p99: us / 1000 },
          tpot_hist: histogramOf([[us, samples]], 7),
          no_tpot: noTpot,
        },
      }) as SharedStageSummary
    const p95: SharedStopCondition[] = [
      { label: "tpot_p95<50ms", bounds: [{ metric: "tpot", percentile: 95, maxMs: 50 }] },
    ]
    expect(stageVerdict(stageOf(100, 0, 30_000), { conditions: p95 }).outcome).toBe("pass")
    const hidden = stageVerdict(stageOf(73, 1000, 30_000), { conditions: p95 })
    expect(hidden.outcome).toBe("fail")
    expect(hidden.conditions[0]).toMatchObject({ n: 1073, good: 73 })
    expect(stageVerdict(stageOf(40, 0, 30_000), { conditions: p95 }).outcome).toBe("too_few")
    const p50: SharedStopCondition[] = [
      { label: "tpot_p50<50ms", bounds: [{ metric: "tpot", percentile: 50, maxMs: 50 }] },
    ]
    expect(stageVerdict(stageOf(4, 0, 30_000), { conditions: p50 }).outcome).toBe("pass")
  })
})

test("prices of cache and reasoning reach the plan and need the engine that counts them", () => {
  const plan = (pricing: string, output = "$stream.text") => {
    const folder = readLoadFolder(
      writeFolder(
        wrap(`      - stepId: chat
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1chat/post"
        x-capacitylab-stream: { format: sse, pricing: ${pricing} }
        successCriteria: [{ condition: "$statusCode == 200" }]
        outputs: { got: "${output}" }`),
      ),
    )
    if (Result.isFailure(folder)) return folder.failure
    return Result.getOrThrow(
      compileExecutionSpec(folder.success, {
        targets: { target: "https://api.example.com" },
        rps: 1,
        durationSeconds: 10,
      }),
    )
  }
  const priced = "{ input_per_mtok: 3, output_per_mtok: 15, cache_read_per_mtok: 0.3, reasoning_per_mtok: 20 }"
  const wire = JSON.stringify(plan(priced))
  expect(wire).toContain('"cache_read_per_mtok":0.3')
  expect(JSON.stringify(plan("{ cache_read_per_mtok: 1 }"))).toContain("pricing needs input_per_mtok")
  expect(JSON.stringify(plan("{ input_per_mtok: 1, cached: 1 }"))).toContain("cached")
  expect(JSON.stringify(plan("{ input_per_mtok: 1 }", "$stream.usage.cache_read_tokens"))).toContain(
    "$stream.usage.cache_read_tokens",
  )
})
