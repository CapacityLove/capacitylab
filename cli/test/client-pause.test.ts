import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"
import { planCapabilities } from "../../shared/capabilities.js"
import { engineDrainS, engineLoadOf, workflowPauseSecondsOf } from "../../shared/engine-load.js"
import type { LoadPlan } from "../../shared/load-plan.js"

const dirs: string[] = []
function writeFolder(arazzo: string): string {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-client-pause-"))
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
Client pause test.
`,
  )
  writeFileSync(join(dir, "scenario.arazzo.yaml"), arazzo)
  return dir
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const wrap = (client: string, steps: string) => `arazzo: "1.1.0"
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

describe("client-pause: format and compilation", () => {
  test("defaults, step override and false compile to resolved ms bounds and capability", () => {
    const plan = compile(
      wrap(
        `  client:
    pause:
      before: 100ms-500ms
      after: 200ms-1s`,
        `      - stepId: "sync"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1sync/post"
        x-capacitylab-client:
          pause: { after: "2s" }
        successCriteria: [{ condition: "$statusCode == 200" }]
      - stepId: "fast"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1fast/post"
        x-capacitylab-client:
          pause: false
        successCriteria: [{ condition: "$statusCode == 200" }]
      - stepId: "list"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1list/get"
        successCriteria: [{ condition: "$statusCode == 200" }]`,
      ),
    )
    const steps = plan.workflows[0]!.program.steps
    expect(steps.find((step) => step.stepId === "sync")?.client).toEqual({
      pause: { beforeMinMs: 100, beforeMaxMs: 500, afterMinMs: 2000, afterMaxMs: 2000 },
    })
    expect(steps.find((step) => step.stepId === "fast")?.client).toBeUndefined()
    expect(steps.find((step) => step.stepId === "list")?.client).toEqual({
      pause: { beforeMinMs: 100, beforeMaxMs: 500, afterMinMs: 200, afterMaxMs: 1000 },
    })
    expect(planCapabilities(plan)).toContain("client.pause")
  })

  test("malformed pause and structural workflows are refused at JSON Pointers", () => {
    const malformed = refused(
      wrap(
        "",
        `      - stepId: "s"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1s/get"
        x-capacitylab-client:
          pause: { before: "5s-1s", after: "11m" }
        successCriteria: [{ condition: "$statusCode == 200" }]`,
      ),
    )
    expect(malformed).toContain("/workflows/0/steps/0/x-capacitylab-client/pause/before")
    expect(malformed).toContain("/workflows/0/steps/0/x-capacitylab-client/pause/after")
    const validStep = `      - stepId: "s"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1s/get"
        successCriteria: [{ condition: "$statusCode == 200" }]`
    expect(refused(wrap("  client:\n    pause: {}", validStep))).toContain("/x-capacitylab-load/client/pause")
    expect(refused(wrap("  client:\n    pause: true", validStep))).toContain("/x-capacitylab-load/client/pause")
  })

  test("pause applies around stream/WebSocket steps in plain lists", () => {
    const plan = compile(
      wrap(
        `  client:
    pause: { after: "250ms" }`,
        `      - stepId: "s"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1s/get"
        x-capacitylab-stream: "sse"
        successCriteria: [{ condition: "$statusCode == 200" }]
      - stepId: "w"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1ws/get"
        x-capacitylab-websocket:
          messages: [{ hold: "1s" }]
        successCriteria: [{ condition: "$statusCode == 101" }]`,
      ),
    )
    for (const step of plan.workflows[0]!.program.steps) {
      expect(step.client?.pause).toEqual({ afterMinMs: 250, afterMaxMs: 250 })
    }
  })
})

describe("client-pause: engine bounds", () => {
  test("workflowPauseSecondsOf and load/drain bounds include plain-list pause maxima", () => {
    const program = {
      steps: [
        {
          stepId: "a",
          operationId: "op",
          client: { pause: { beforeMinMs: 2000, beforeMaxMs: 4000, afterMinMs: 1000, afterMaxMs: 3000 } },
        },
      ],
    }
    expect(workflowPauseSecondsOf({ program } as never)).toBe(7)
    const plan = {
      schema: "capacitylab.load-plan/1",
      workflows: [
        {
          id: "w",
          role: "load",
          arrivals: { kind: "open" },
          phases: [
            { id: "s", startsAfterSeconds: 0, durationSeconds: 30, startRateMilli: 100_000, rateMilli: 100_000 },
          ],
          maxInFlight: 10,
          drainSeconds: 10,
          program: { id: "w", name: "w", ...program },
        },
      ],
      operations: [],
    } as unknown as LoadPlan
    expect(engineLoadOf(plan).inFlight).toBeCloseTo(100 * 7)
    expect(engineDrainS(plan)).toBeGreaterThanOrEqual(7)
  })

  test("existing structured pauses are unchanged", () => {
    expect(
      workflowPauseSecondsOf({ program: { steps: [{ controls: { beforeSeconds: 1, afterSeconds: 2 } }] } } as never),
    ).toBe(3)
  })
})
