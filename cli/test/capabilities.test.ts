// shared/capabilities.ts на задании, которое собрал настоящий компилятор LOAD/.
import type { LoadPlan } from "../../shared/load-plan.js"
import { afterAll, expect, test } from "bun:test"
import { planCapabilities } from "../../shared/capabilities.js"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"

const dirs: string[] = []
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

function compiled() {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-capabilities-"))
  dirs.push(dir)
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "crm.example.com"\narazzo: "crm.arazzo.yaml"\nopenapi:\n  kind: "none"\nsecrets: []\n---\nx\n`,
  )
  writeFileSync(
    join(dir, "crm.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: "CRM", version: "1"}
sourceDescriptions:
  - {name: "target", url: "./openapi.yaml", type: "openapi"}
workflows:
  - workflowId: "tickets"
    summary: "tickets"
    steps:
      - stepId: "list"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1tickets/get"
        successCriteria:
          - condition: "$statusCode == 200"
        outputs:
          first: "$response.body#/0/id"
        onFailure:
          - {name: "again", type: "retry", retryLimit: 2, retryAfter: 1}
      - stepId: "one"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1tickets~1{id}/get"
        parameters:
          - {name: "id", in: "path", value: "$steps.list.outputs.first"}
        successCriteria:
          - condition: "$statusCode == 200"
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  model: {kind: open, nominalRate: 2}
  mix: {tickets: 1}
  objective: {kind: "none"}
  units: {tickets: {one: "ticket", many: "tickets"}}
  execution:
    steps:
      tickets:
        one: {afterSeconds: 1}
  correlation: {loadRunIdHeader: "x-capacitylab-load-run-id", profile: "capacitylab_target_telemetry", traceContext: "w3c"}
`,
  )
  const folder = readLoadFolder(dir)
  if (Result.isFailure(folder)) throw new Error(JSON.stringify(folder.failure))
  const c = compileExecutionSpec(folder.success, { target: "https://crm.example.com", durationSeconds: 60 })
  if (Result.isFailure(c)) throw new Error(JSON.stringify(c.failure))
  return c.success.plan
}

test("a compiled workflow lists only the capabilities it uses", () => {
  // Повтор при ошибке и пауза после шага; шаги идут друг за другом, без параллели.
  expect(planCapabilities(compiled())).toEqual(["action_retry", "pauses"])
})

test("capabilities name features, never the client's values", () => {
  const base = compiled()
  const workflow = base.workflows[0]!
  const program = (steps: ReadonlyArray<Record<string, unknown>>) => ({
    id: "p",
    name: "p",
    steps: steps.map((step, index) => ({ stepId: `s${index}`, operationId: `op${index}`, ...step })),
  })
  const spec = {
    ...base,
    setup: { id: "s", deploymentId: "primary", program: program([{}]) },
    stopConditions: { windowSeconds: 30, conditions: [] },
    requiredSecretEnv: ["TOKEN"],
    data: { users: [{ query: "search(x)" }] },
    targets: { a: "https://a.example.com", b: "https://b.example.com" },
    workflows: [
      {
        ...workflow,
        arrivals: {
          kind: "closed" as const,
          maxRateMilli: 1,
          thinkMinMs: 0,
          thinkMaxMs: 0,
          rampUpSeconds: 0,
          holdSeconds: 1,
        },
        program: program([{ websocket: { messages: [] } }, { stream: "sse" }]),
      },
      {
        ...workflow,
        role: "background" as const,
        program: program([
          { successCriteria: [{ kind: "jsonpath", context: "$response.body", condition: "$[?match(@.id, 'a.*')]" }] },
        ]),
      },
    ],
  }
  expect(planCapabilities(spec as unknown as LoadPlan)).toEqual([
    "background",
    "closed_model",
    "criteria_jsonpath",
    "data",
    "jsonpath_regex",
    "multi_target",
    "secrets",
    "setup",
    "stop_conditions",
    "stream",
    "websocket",
  ])
  // Слово search( в данных клиента — не выражение JSONPath.
  expect(planCapabilities({ ...spec, workflows: [] } as unknown as LoadPlan)).not.toContain("jsonpath_regex")
})
