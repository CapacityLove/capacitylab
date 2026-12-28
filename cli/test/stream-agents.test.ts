import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"
import { engineDrainS, engineLoadOf, iterationBoundsOf } from "../../shared/engine-load.js"

const tempDirs: string[] = []
function writeFolder(arazzo: string): string {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-stream-agents-"))
  tempDirs.push(dir)
  writeFileSync(
    join(dir, "README.md"),
    `---
capacitylab: load-folder/1
application: stream-agents-test
arazzo: scenario.arazzo.yaml
openapi: { kind: none }
secrets: []
---
Stream agents test.
`,
  )
  writeFileSync(join(dir, "scenario.arazzo.yaml"), arazzo)
  return dir
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const wrap = (steps: string) => `arazzo: 1.1.0
info: { title: stream-agents, version: "1.0" }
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

/** Границы петли: без них цикл по умолчанию держал бы сессии часами, и допуск отказал бы плану. */
const BOUNDED_LOOP = `  inputs: { main: {} }
  execution:
    steps:
      main:
        chat: { maxVisits: 4 }
        call_tool: { maxVisits: 4 }
    limits:
      main: { maxTransitions: 12, maxDurationSeconds: 60 }`

describe("ai-agent-sse: stream outputs, assert, accumulate and structured streaming", () => {
  test("compiles assert, accumulate, $stream outputs and Dograh text-chat SSE", () => {
    const dir = writeFolder(
      wrap(`      - stepId: chat
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1chat/post"
        x-capacitylab-stream:
          format: sse
          accumulate:
            text:
              - { when: { pointer: /type, equals: message }, pointer: /message/text }
          assert:
            - { pointer: /text, contains: "How can I help" }
            - { pointer: /tool_calls/0/name, equals: search }
            - { pointer: /reasoning, present: true }
          capture:
            - { when: { pointer: /type, equals: complete }, on: last, set: { revision: /session/revision } }
        requestBody:
          contentType: application/json
          payload: { text: "hello" }
        successCriteria:
          - condition: "$statusCode == 200"
        outputs:
          answer: "$stream.text"
          tools: "$stream.tool_calls#/0/name"
          revision: "$session.revision"`),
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
    expect(steps[0]!["stream"]).toBe("sse")
    expect(steps[0]!["streamConfig"]).toMatchObject({ assert: expect.any(Array), accumulate: expect.any(Object) })
  })

  test("refuses invalid accumulate/assert and non-stream $stream outputs", () => {
    const cases: [string, string][] = [
      [
        "unknown accumulate field",
        `      - stepId: s
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1chat/post"
        x-capacitylab-stream:
          format: sse
          accumulate: { summary: [{ pointer: /summary }] }
        requestBody: { contentType: application/json, payload: { stream: true } }
        successCriteria: [{ condition: "$statusCode == 200" }]`,
      ],
      [
        "bad assert condition",
        `      - stepId: s
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1chat/post"
        x-capacitylab-stream:
          format: sse
          assert:
            - { pointer: /text, equals: "x", present: true }
        requestBody: { contentType: application/json, payload: { stream: true } }
        successCriteria: [{ condition: "$statusCode == 200" }]`,
      ],
      [
        "$stream on non-stream step",
        `      - stepId: s
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1items/get"
        outputs: { answer: "$stream.text" }
        successCriteria: [{ condition: "$statusCode == 200" }]`,
      ],
    ]
    for (const [label, steps] of cases) {
      const res = readLoadFolder(writeFolder(wrap(steps)))
      expect(Result.isFailure(res), label).toBe(true)
    }
  })

  test("structured streaming tool loop compiles, commands included", () => {
    const dir = writeFolder(
      wrap(`      - stepId: chat
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1v1~1chat~1completions/post"
        timeout: 30000
        requestBody:
          contentType: application/json
          payload: { model: "m", stream: true }
        successCriteria: [{ condition: "$statusCode == 200" }]
        outputs:
          answer: "$stream.text"
          tools: "$stream.tool_calls"
        x-capacitylab-stream:
          format: sse
          assert: [{ pointer: /text, present: true }]
        onSuccess:
          - name: call_tool
            type: goto
            stepId: call_tool
            criteria:
              - condition: "$steps.chat.outputs.tools#/0/name != null"
      - stepId: call_tool
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1v1~1tools~1call/post"
        requestBody:
          contentType: application/json
          payload: { name: "$steps.chat.outputs.tools#/0/name" }
        successCriteria: [{ condition: "$statusCode == 200" }]
        onSuccess:
          - { name: again, type: goto, stepId: chat }`).replace("  inputs: { main: {} }", BOUNDED_LOOP),
    )
    const loaded = readLoadFolder(dir)
    if (Result.isFailure(loaded)) throw new Error(JSON.stringify(loaded.failure))
    const compiled = compileExecutionSpec(loaded.success, {
      targets: { target: "https://api.example.com" },
      rps: 1,
      durationSeconds: 10,
    })
    if (Result.isFailure(compiled)) throw new Error(JSON.stringify(compiled.failure))
    expect((compiled.success.plan.workflows[0]!.program as { program?: unknown }).program).toBeDefined()

    const commands = writeFolder(
      wrap(`      - stepId: chat
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1v1~1chat/post"
        requestBody: { contentType: application/json, payload: { stream: true } }
        successCriteria: [{ condition: "$statusCode == 200" }]
        x-capacitylab-stream:
          format: sse
          commands:
            - { expect: { pointer: /type, equals: done }, timeout: 1s }
        onSuccess:
          - { name: end, type: end }`),
    )
    // Отказ командам в структурном workflow снят работой 4.17.
    const answered = readLoadFolder(commands)
    expect(Result.isSuccess(answered), JSON.stringify(answered)).toBe(true)
  })
  test("structured streaming loop bounds drive drain, sessions, machine and admission", async () => {
    const folder = writeFolder(
      wrap(`      - stepId: chat
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1v1~1chat~1completions/post"
        timeout: 30000
        requestBody:
          contentType: application/json
          payload: { model: "m", stream: true }
        successCriteria: [{ condition: "$statusCode == 200" }]
        outputs:
          tools: "$stream.tool_calls"
        x-capacitylab-stream:
          format: sse
        onSuccess:
          - name: call_tool
            type: goto
            stepId: call_tool
            criteria:
              - { condition: "$steps.chat.outputs.tools#/0/name != null" }
      - stepId: call_tool
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1v1~1tools~1call/post"
        requestBody:
          contentType: application/json
          payload: { name: "$steps.chat.outputs.tools#/0/name" }
        successCriteria: [{ condition: "$statusCode == 200" }]
        onSuccess:
          - { name: again, type: goto, stepId: chat }`).replace("  inputs: { main: {} }", BOUNDED_LOOP),
    )
    const loaded = readLoadFolder(folder)
    if (Result.isFailure(loaded)) throw new Error(JSON.stringify(loaded.failure))
    const compiled = compileExecutionSpec(loaded.success, {
      targets: { target: "https://api.example.com" },
      rps: 1,
      durationSeconds: 60,
    })
    if (Result.isFailure(compiled)) throw new Error(JSON.stringify(compiled.failure))
    const plan = compiled.success.plan
    const workflow = plan.workflows[0]!
    // 4 chat visits × 30 s timeout + 4 tool HTTP steps (no timeout): 120 s held, not one linear chat.
    expect(iterationBoundsOf(workflow).held).toBe(120)
    expect(engineDrainS(plan)).toBe(120)
    const load = engineLoadOf(plan)
    expect(load.load.sessions).toBeGreaterThanOrEqual(120)
    // A default unbounded-looking loop (maxVisits 100, 300s stream timeout, default limits) is refused by admission.
    const loose = writeFolder(
      wrap(`      - stepId: chat
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1v1~1chat~1completions/post"
        timeout: 300000
        requestBody:
          contentType: application/json
          payload: { model: "m", stream: true }
        successCriteria: [{ condition: "$statusCode == 200" }]
        x-capacitylab-stream:
          format: sse
        onSuccess:
          - name: again
            type: goto
            stepId: chat`),
    )
    const looseLoaded = readLoadFolder(loose)
    if (Result.isFailure(looseLoaded)) throw new Error(JSON.stringify(looseLoaded.failure))
    const looseCompiled = compileExecutionSpec(looseLoaded.success, {
      targets: { target: "https://api.example.com" },
      rps: 1,
      durationSeconds: 60,
    })
    // Тот же отказ, что у сервиса, и до запуска.
    expect(Result.isFailure(looseCompiled) ? looseCompiled.failure : "accepted").toStartWith("sessions_over_limit:")
  })
})
