// Несколько подготовок и уборок: план, чтение выходов, время машины, отказы.
import { afterEach, describe, expect, test } from "bun:test"
import { Result } from "effect"
import { roleSeconds, setupSeconds } from "../../shared/plan-roles.js"
import { failedSetup, setupNotes } from "../../shared/analysis/setups.js"
import { setupArgs } from "../run-options.js"
import { flowPlan, flowRefusal, removeFlowFolders, request } from "./flow-folder.js"

afterEach(removeFlowFolders)

const workflow = (id: string, step = "create") => ({
  workflowId: id,
  summary: id,
  steps: [request(step, { outputs: { ids: "$response.body#/ids" } })],
})
const reads = (from = "$steps.create.outputs.ids", extra: object = {}) => ({ kind: "setup", from, ...extra })
const using = {
  steps: [
    request("home", {
      parameters: [{ name: "ids", in: "query", value: "$inputs.ids" }],
    }),
  ],
}
const inputs = { type: "object", properties: { ids: {} } }
const parts = (load: Record<string, unknown>, others: readonly object[]) =>
  ({ ...using, workflow: { inputs }, others, load }) as Parameters<typeof flowPlan>[0]

describe("setup списком", () => {
  test("имя даёт прежние поля плана", () => {
    const plan = flowPlan(
      parts({ setup: "seed", teardown: "clean", inputs: { buy: { ids: reads() } } }, [
        workflow("seed"),
        workflow("clean", "drop"),
      ]),
    )
    expect(Object.keys(plan.setup!)).toEqual(["id", "deploymentId", "program"])
    expect([plan.setups, plan.teardowns, plan.requires]).toEqual([undefined, undefined, undefined])
    expect(plan.workflows[0]!.program.inputs).toEqual({ ids: { kind: "setup", from: "$steps.create.outputs.ids" } })
    expect(roleSeconds(plan)).toBe(120)
  })

  test("строки со сроками; вход называет свою подготовку", () => {
    const plan = flowPlan(
      parts(
        {
          setup: [
            { workflow: "seed", timeout: "5m" },
            { workflow: "buyers", for: ["buy"], required: false },
          ],
          teardown: ["clean"],
          inputs: { buy: { ids: reads("$steps.make.outputs.ids") } },
        },
        [workflow("seed"), workflow("buyers", "make"), workflow("clean", "drop")],
      ),
    )
    expect(plan.setups!.map(({ program: _program, deploymentId: _deployment, ...row }) => row)).toEqual([
      { id: "seed", required: true, timeoutSeconds: 300, dependsOn: [] },
      { id: "buyers", for: ["buy"], required: false, timeoutSeconds: 60, dependsOn: [] },
    ])
    expect(plan.teardowns!.map(({ id }) => id)).toEqual(["clean"])
    expect(plan.setup).toBeUndefined()
    expect(plan.workflows[0]!.program.inputs["ids"]).toMatchObject({ kind: "setup", workflow: "buyers" })
    expect(plan.requires).toEqual(["flow.scenario-setup", "flow.setup-options"])
    expect(roleSeconds(plan)).toBe(360)
  })

  test("чтение чужого выхода — ожидание, и время складывается по пути", () => {
    const second = {
      ...workflow("second", "make"),
      inputs,
      steps: [
        request("make", {
          parameters: [{ name: "ids", in: "query", value: "$inputs.ids" }],
          outputs: { ids: "$response.body#/ids" },
        }),
      ],
    }
    const plan = flowPlan(
      parts({ setup: ["seed", "second"], inputs: { buy: { ids: reads() }, second: { ids: reads() } } }, [
        workflow("seed"),
        second,
      ]),
    )
    expect(plan.setups![1]!.dependsOn).toEqual(["seed"])
    expect(plan.requires).toEqual(["flow.scenario-setup"])
    expect(roleSeconds(plan)).toBe(120)
  })

  test("очередь сверх четырёх сразу", () => {
    const row = (id: string) => ({ id, timeoutSeconds: 60, dependsOn: [] })
    expect(setupSeconds(["a", "b", "c", "d"].map(row))).toBe(60)
    expect(setupSeconds(["a", "b", "c", "d", "e"].map(row))).toBe(120)
  })

  test("отказы", () => {
    const both = [workflow("a"), workflow("b")]
    const refusal = (setup: unknown, input: object, others: readonly object[] = both) =>
      flowRefusal(parts({ setup, inputs: { buy: { ids: input } } }, others))
    expect(refusal(["a", "b"], reads(undefined, { workflow: "b" }))).toBe("accepted")
    expect(refusal(["a", "b"], reads())).toContain("name one with `workflow`")
    expect(refusal(["a", "b"], reads(undefined, { workflow: "c" }))).toContain("not a workflow of `setup`")
    expect(refusal([{ workflow: "a", for: ["x"] }], reads(), [workflow("a")])).toContain(
      "`x` is not a workflow of the mix",
    )
    expect(refusal([{ workflow: "a", timeout: "11m" }], reads(), [workflow("a")])).toContain(
      "timeout is from 1s to 10m",
    )
    const circle = [
      { workflow: "a", dependsOn: ["b"] },
      { workflow: "b", dependsOn: ["a"] },
    ]
    expect(refusal(circle, reads(undefined, { workflow: "a" }))).toContain("circle: a, b")
  })
})

test("сводка: кто остановил нагрузку и что сказать о снятых", () => {
  const row = { workflow: "seed", outcome: "failed" as const, ok: false }
  const dropped = [{ workflow: "buy", reason: "setup seed: failed" }]
  expect(failedSetup({ setups: [row], requests: 0 })).toBe(row)
  const optional = { setups: [{ ...row, required: false }], workflows_dropped: dropped }
  expect(failedSetup({ ...optional, requests: 5 })).toBeUndefined()
  expect(failedSetup({ ...optional, requests: 0 })).toMatchObject({ ok: false, workflow: "seed: failed" })
  expect(setupNotes({ ...optional, setup_reused: true, requests: 5 })).toHaveLength(3)
})

test("ключи отдельной подготовки", () => {
  const none = { saveSetupOutputs: undefined, noSetup: false, onlyTeardown: false, setupOutputs: undefined }
  expect(Result.getOrThrow(setupArgs(none))).toEqual([])
  expect(Result.getOrThrow(setupArgs({ ...none, noSetup: true }))).toEqual(["--no-setup"])
  expect(Result.isFailure(setupArgs({ ...none, noSetup: true, onlyTeardown: true }))).toBe(true)
  expect(Result.isFailure(setupArgs({ ...none, setupOutputs: "s.json" }))).toBe(true)
})
