import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"
import { planCapabilities } from "../../shared/capabilities.js"
import { engineDrainS, engineLoadOf, maxTimeoutSecondsOf, retryWaitMsOf } from "../../shared/engine-load.js"
import { clientRetryWarning } from "../client.js"
import type { LoadPlan } from "../../shared/load-plan.js"

const dirs: string[] = []
function writeFolder(arazzo: string): string {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-client-retry-"))
  dirs.push(dir)
  writeFileSync(
    join(dir, "README.md"),
    `---
capacitylab: "load-folder/1"
application: "client.example.com"
arazzo: "scenario.arazzo.yaml"
openapi: { kind: "none" }
secrets: []
---
Client retry test.
`,
  )
  writeFileSync(join(dir, "scenario.arazzo.yaml"), arazzo)
  return dir
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const wrap = (client: string, steps: string, extra = "") => `arazzo: "1.1.0"
info: { title: "client", version: "1" }
sourceDescriptions:
  - { name: "target", url: "https://client.example.com", type: "openapi" }
workflows:
  - workflowId: "main"
    summary: "main"
    steps:
${steps}
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  model: { kind: "open", nominalRate: 2 }
  mix: { main: 1 }
  objective: { kind: "none" }
  units: { main: { one: "iteration", many: "iterations" } }
  correlation: { profile: "capacitylab_target_telemetry", traceContext: "w3c", loadRunIdHeader: "x-capacitylab-load-run-id" }
${client}
${extra}
`

const compile = (text: string) => {
  const folder = readLoadFolder(writeFolder(text))
  if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
  const compiled = compileExecutionSpec(folder.success, { target: "https://client.example.com", durationSeconds: 30 })
  if (Result.isFailure(compiled)) throw new Error(compiled.failure)
  return compiled.success.plan
}
const refused = (text: string) => {
  const folder = readLoadFolder(writeFolder(text))
  if (Result.isSuccess(folder)) throw new Error("expected refusal")
  return formatLoadFolderRefusal(folder.failure)
}

describe("client-retry: format and compilation", () => {
  test("defaults, step override and false compile to a resolved policy and capability", () => {
    const plan = compile(
      wrap(
        `  client:
    retry: { maxAttempts: 4, delay: "250ms", maxDelay: "4s", backoff: exponential, jitter: full }`,
        `      - stepId: "sync"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1sync/post"
        x-capacitylab-client:
          retry: { maxAttempts: 2 }
        successCriteria: [{ condition: "$statusCode == 200" }]
      - stepId: "fast"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1fast/post"
        x-capacitylab-client:
          retry: false
        successCriteria: [{ condition: "$statusCode == 200" }]
      - stepId: "stream"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1events/get"
        x-capacitylab-stream: "sse"
        successCriteria: [{ condition: "$statusCode == 200" }]`,
      ),
    )
    const steps = plan.workflows[0]!.program.steps
    expect(steps.find((step) => step.stepId === "sync")?.client?.retry).toEqual({
      maxAttempts: 2,
      on: ["429", "5xx", "network", "timeout"],
      backoff: "exponential",
      delayMs: 250,
      maxDelayMs: 4000,
      jitter: "full",
      respectRetryAfter: true,
    })
    expect(steps.find((step) => step.stepId === "fast")?.client?.retry).toBeUndefined()
    expect(steps.find((step) => step.stepId === "stream")?.client?.retry).toBeUndefined()
    expect(planCapabilities(plan)).toContain("client.retry")
  })

  test("malformed fields, conflicts and structural/stream placement are refused at pointers", () => {
    const bad = refused(
      wrap(
        "",
        `      - stepId: "s"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1s/post"
        x-capacitylab-client:
          retry: { maxAttempts: 1, on: ["418", "banana", "418"], maxDelay: "100ms", delay: "500ms" }
        successCriteria: [{ condition: "$statusCode == 200" }]`,
      ),
    )
    for (const pointer of [
      "/x-capacitylab-client/retry/maxAttempts",
      "/x-capacitylab-client/retry/on/1",
      "/x-capacitylab-client/retry/on/2",
      "/x-capacitylab-client/retry/maxDelay",
    ]) {
      expect(bad).toContain(pointer)
    }
    const conflict = refused(
      wrap(
        "",
        `      - stepId: "s"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1s/post"
        x-capacitylab-client:
          retry: { maxAttempts: 3, on: ["409", "5xx"] }
        successCriteria: [{ condition: "$statusCode == 200" }]`,
        `  businessRefusals:
    main:
      s:
        - id: sold_out
          statuses: [409]`,
      ),
    )
    expect(conflict).toContain("/workflows/0/steps/0/x-capacitylab-client/retry/on/0")
    const defaultConflict = refused(
      wrap(
        "",
        `      - stepId: "s"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1s/post"
        x-capacitylab-client:
          retry: { maxAttempts: 2 }
        successCriteria: [{ condition: "$statusCode == 200" }]`,
        `  businessRefusals:
    main:
      s:
        - id: rate_limited
          statuses: [429]`,
      ),
    )
    expect(defaultConflict).toContain("/workflows/0/steps/0/x-capacitylab-client/retry:")
    expect(defaultConflict).not.toContain("/x-capacitylab-load/client/retry/on")
    const rangeDelay = refused(
      wrap(
        "",
        `      - stepId: "s"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1s/post"
        x-capacitylab-client:
          retry: { maxAttempts: 2, delay: "100ms-500ms" }
        successCriteria: [{ condition: "$statusCode == 200" }]`,
      ),
    )
    expect(rangeDelay).toContain("/workflows/0/steps/0/x-capacitylab-client/retry/delay")
    const emptyBlocks = refused(
      wrap(
        "",
        `      - stepId: "s"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1s/post"
        x-capacitylab-client: {}
        successCriteria: [{ condition: "$statusCode == 200" }]`,
      ),
    )
    expect(emptyBlocks).toContain("/workflows/0/steps/0/x-capacitylab-client")
    const validStep = `      - stepId: "s"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1s/post"
        successCriteria: [{ condition: "$statusCode == 200" }]`
    expect(refused(wrap("  client: {}", validStep))).toContain("/x-capacitylab-load/client")
    expect(refused(wrap("  client:\n    retry: false", validStep))).toContain("/x-capacitylab-load/client/retry")
    expect(refused(wrap("  client:\n    pause: false", validStep))).toContain("/x-capacitylab-load/client/pause")
    const delay8s = compile(
      wrap(
        "",
        `      - stepId: "s"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1s/post"
        x-capacitylab-client:
          retry: { maxAttempts: 2, delay: 8s }
        successCriteria: [{ condition: "$statusCode == 200" }]`,
      ),
    )
    expect(delay8s.workflows[0]!.program.steps[0]!.client?.retry?.maxDelayMs).toBe(8000)
    const streamStep = refused(
      wrap(
        "",
        `      - stepId: "s"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1events/get"
        x-capacitylab-stream: "sse"
        x-capacitylab-client:
          retry: { maxAttempts: 2 }
        successCriteria: [{ condition: "$statusCode == 200" }]`,
      ),
    )
    expect(streamStep).toContain("/workflows/0/steps/0/x-capacitylab-client/retry")
  })
})

describe("client-retry: bounds and warning", () => {
  test("request rate, drain and max timeout count worst-case attempts; old plan unchanged", () => {
    expect(
      retryWaitMsOf({
        maxAttempts: 4,
        backoff: "exponential",
        delayMs: 250,
        maxDelayMs: 4000,
        respectRetryAfter: true,
      }),
    ).toBe(12_000)
    expect(
      retryWaitMsOf({
        maxAttempts: 4,
        backoff: "exponential",
        delayMs: 250,
        maxDelayMs: 4000,
        respectRetryAfter: false,
      }),
    ).toBe(250 + 500 + 1000)
    const program = {
      steps: [
        {
          stepId: "a",
          operationId: "op",
          timeoutMilliseconds: 2000,
          client: {
            retry: {
              maxAttempts: 4,
              on: ["429", "5xx", "network", "timeout"],
              backoff: "exponential",
              delayMs: 250,
              maxDelayMs: 4000,
              jitter: "none",
              respectRetryAfter: true,
            },
          },
        },
      ],
    }
    expect(maxTimeoutSecondsOf(program)).toBe(8)
    const withRetry = {
      schema: "capacitylab.load-plan/1",
      workflows: [
        {
          id: "w",
          role: "load",
          arrivals: { kind: "open" },
          phases: [{ id: "s", startsAfterSeconds: 0, durationSeconds: 30, startRateMilli: 2000, rateMilli: 2000 }],
          maxInFlight: 10,
          drainSeconds: 10,
          program: { id: "w", name: "w", ...program },
        },
      ],
      operations: [],
    } as unknown as LoadPlan
    expect(engineLoadOf(withRetry).load.requestRate).toBe(8)
    expect(engineDrainS(withRetry)).toBe(20)
    const old = {
      ...withRetry,
      workflows: [
        {
          ...withRetry.workflows[0]!,
          program: { id: "w", name: "w", steps: [{ stepId: "a", operationId: "op", timeoutMilliseconds: 2000 }] },
        },
      ],
    } as unknown as LoadPlan
    expect(engineLoadOf(old).load.requestRate).toBe(2)
    expect(engineDrainS(old)).toBe(2)
    expect(clientRetryWarning(withRetry.workflows[0]!.program.steps)).toContain("unsent_slot")
  })
})
