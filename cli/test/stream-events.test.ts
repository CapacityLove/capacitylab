import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"

const tempDirs: string[] = []
function writeFolder(arazzo: string): string {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-stream-test-"))
  tempDirs.push(dir)
  writeFileSync(
    join(dir, "README.md"),
    `---
capacitylab: load-folder/1
application: stream-test
arazzo: scenario.arazzo.yaml
openapi: { kind: none }
secrets: []
---
Stream test.
`,
  )
  writeFileSync(join(dir, "scenario.arazzo.yaml"), arazzo)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const wrap = (steps: string, inputs = "") => `arazzo: 1.1.0
info: { title: stream, version: "1.0" }
sourceDescriptions:
  - { name: target, url: "https://api.example.com", type: openapi }
workflows:
  - workflowId: main
    summary: main
${inputs}    steps:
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

describe("sse-events-and-outputs: LOAD/ check and compile", () => {
  test("accepts shorthand sse, empty object {}, and {hold: 30s}", () => {
    for (const stream of ['"sse"', "{}", "{ hold: 30s }"]) {
      const dir = writeFolder(
        wrap(`      - stepId: s
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1events/get"
        x-capacitylab-stream: ${stream}
        successCriteria:
          - condition: "$statusCode == 200"`),
      )
      const res = readLoadFolder(dir)
      if (Result.isFailure(res)) throw new Error(`${stream}: ${JSON.stringify(res.failure)}`)
      expect(Result.isSuccess(res), stream).toBe(true)
    }
  })

  test("compiles SSE + NDJSON, capture -> outputs, unambiguous StreamMatch error/expect/tally", () => {
    const dir = writeFolder(
      wrap(`      - stepId: turn1
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1chat/post"
        x-capacitylab-stream:
          format: sse
          capture:
            - when: { event: meta }
              on: first
              set: { conversation_id: /conversation_id, raw: "$data" }
          expect:
            - all:
                - { event: done }
                - { pointer: /status, equals: ok }
          error:
            - { event: failed }
            - { pointer: /status, equals: error }
          tally:
            tool_calls: { event: tool_call }
        requestBody:
          contentType: application/json
          payload: { model: "m", stream: true }
        outputs:
          conversation_id: "$session.conversation_id"
          req_model: "$request.body#/model"
          req_id: "$response.header.x-req-id"
        successCriteria:
          - condition: "$statusCode == 200"
      - stepId: turn2
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1follow/post"
        x-capacitylab-stream:
          format: ndjson
          error:
            - { pointer: /error, present: true }
        requestBody:
          contentType: application/json
          payload: { cid: "$steps.turn1.outputs.conversation_id" }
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
        const steps = compiled.success.plan.workflows[0]!.program.steps as readonly Record<string, unknown>[]
        expect(steps[0]!["stream"]).toBe("sse")
        expect(steps[0]!["streamConfig"]).toBeDefined()
        expect(steps[1]!["stream"]).toBe("ndjson")
      }
    }
  })

  test("refuses {event} on format: ndjson", () => {
    const dir = writeFolder(
      wrap(`      - stepId: s
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1chat/post"
        x-capacitylab-stream:
          format: ndjson
          expect:
            - { event: done }
        requestBody:
          contentType: application/json
          payload: { stream: true }
        successCriteria:
          - condition: "$statusCode == 200"`),
    )
    const res = readLoadFolder(dir)
    expect(Result.isFailure(res)).toBe(true)
    if (Result.isFailure(res)) expect(JSON.stringify(res.failure)).toContain("format: sse")
  })

  test("refuses mixed-key condition object in StreamMatch", () => {
    const dir = writeFolder(
      wrap(`      - stepId: s
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1events/get"
        x-capacitylab-stream:
          expect:
            - { event: done, pointer: /status, equals: ok }
        successCriteria:
          - condition: "$statusCode == 200"`),
    )
    const res = readLoadFolder(dir)
    expect(Result.isFailure(res)).toBe(true)
  })

  test("refuses undeclared $session output, $response.body output, $session in successCriteria, and $session on non-stream step", () => {
    const cases: [string, string][] = [
      [
        "undeclared session var",
        wrap(`      - stepId: s
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1events/get"
        x-capacitylab-stream: sse
        outputs: { cid: "$session.missing" }
        successCriteria: [{ condition: "$statusCode == 200" }]`),
      ],
      [
        "$response.body on stream",
        wrap(`      - stepId: s
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1events/get"
        x-capacitylab-stream: sse
        outputs: { id: "$response.body#/id" }
        successCriteria: [{ condition: "$statusCode == 200" }]`),
      ],
      [
        "$session in successCriteria",
        wrap(`      - stepId: s
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1events/get"
        x-capacitylab-stream:
          capture: [{ set: { ok: /ok } }]
        successCriteria:
          - condition: "$statusCode == 200"
          - condition: "$session.ok == true"`),
      ],
      [
        "$session on non-streaming step",
        wrap(`      - stepId: s
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1items/get"
        outputs: { id: "$session.id" }
        successCriteria: [{ condition: "$statusCode == 200" }]`),
      ],
    ]
    for (const [label, arazzo] of cases) {
      const res = readLoadFolder(writeFolder(arazzo))
      expect(Result.isFailure(res), label).toBe(true)
    }
  })
})
