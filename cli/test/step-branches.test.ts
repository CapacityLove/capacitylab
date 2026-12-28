// `when`, `else`, `switch` и исходы шагов: раскладка в блоки, зависимости, отказы `check`.
import { afterEach, describe, expect, test } from "bun:test"
import { block, flowNodes, flowPlan, flowRefusal, removeFlowFolders, request } from "./flow-folder.js"

afterEach(removeFlowFolders)

const LOAD = "x-capacitylab-load"
const roles = {
  workflow: { inputs: { type: "object", properties: { role: {} } } },
  load: { inputs: { buy: { role: { kind: "iteration" } } } },
}
const steps = (nodes: ReturnType<typeof flowNodes>) =>
  nodes!.map((node) => ({
    id: node.kind === "request" ? (node.request.stepId as string) : node.stepId,
    after: node.controls.schedule.kind === "dependencies" ? node.controls.schedule.steps : [],
    when: node.controls.when?.map((criterion) => ("tokens" in criterion ? criterion.tokens.length : 0)),
  }))
const promo = request("promo", { [LOAD]: { when: "$inputs.role == 'vip'", else: { steps: [request("ads")] } } })

describe("условия", () => {
  test("else — соседний блок, который ждут вместе с шагом", () => {
    const nodes = flowNodes({ ...roles, steps: [promo, request("pay"), request("bill", { dependsOn: ["promo"] })] })
    expect(steps(nodes)).toEqual([
      { id: "promo", after: [], when: [3] },
      { id: "promo_else", after: ["promo"], when: [3] },
      { id: "pay", after: ["promo_else"], when: undefined },
      { id: "bill", after: ["promo", "promo_else"], when: undefined },
    ])
    const plan = flowPlan({ ...roles, steps: [promo] })
    expect(plan.requires).toEqual(["flow.block", "flow.last-outcome", "flow.when"])
  })

  test("имя человека, похожее на ветку else или switch, не сталкивается с ней", () => {
    const nodes = flowNodes({
      ...roles,
      steps: [
        promo,
        request("promo_else"),
        request("bill", { dependsOn: ["promo"] }),
        {
          stepId: "by",
          [LOAD]: {
            switch: "$inputs.role",
            cases: { admin: { steps: [request("by_1")] }, vip: { steps: [request("b")] } },
            default: "skip",
          },
        },
      ],
    })
    expect(steps(nodes).map(({ id }) => id)).toEqual(["promo", "promo_else_", "promo_else", "bill", "by"])
    expect(steps(nodes)[3]!.after).toEqual(["promo", "promo_else_"])
    // Вторая ветка смотрит на исход первой, а не на шаг человека.
    expect(JSON.stringify(nodes![4])).toContain('"stepId":"by_1_"')
  })

  test("switch — блок с цепочкой веток", () => {
    const [chosen, after] = flowNodes({
      ...roles,
      steps: [
        {
          stepId: "by",
          [LOAD]: {
            switch: "$inputs.role",
            cases: { admin: { steps: [request("a")] }, "o'neil": { steps: [request("b")] } },
            default: { steps: [request("c")] },
          },
        },
        request("home"),
      ],
    })!
    if (chosen?.kind !== "block") throw new Error("не блок")
    expect(steps(chosen.steps)).toEqual([
      { id: "by_1", after: [], when: [3] },
      { id: "by_2", after: ["by_1"], when: [3, 3] },
      { id: "by_3", after: ["by_2", "by_1"], when: [3, 3] },
    ])
    expect(after?.controls.schedule).toEqual({ kind: "dependencies", steps: ["by"] })
  })

  test("исход шага: структурная программа, whenEach", () => {
    const nodes = flowNodes({
      steps: [
        request("home"),
        block(
          "rest",
          [request("a", { [LOAD]: { when: ["$steps.home.ok == true", "$iteration.failed == false"] } })],
          {},
          {
            when: "$steps.home.outcome != 'failed'",
            whenEach: true,
          },
        ),
      ],
    })!
    expect(nodes[1]?.controls.whenEach).toBe(true)
    const plan = flowPlan({
      steps: [
        request("home"),
        request("a", { parameters: [{ name: "o", in: "query", value: "$steps.home.outcome" }] }),
      ],
    })
    expect(plan.requires).toEqual(["flow.last-outcome"])
  })

  test("отказы", () => {
    const refusal = (load: Readonly<Record<string, unknown>>) =>
      flowRefusal({ ...roles, steps: [{ stepId: "by", [LOAD]: load }] })
    const cases = { a: { steps: [request("a")] } }
    expect(refusal({ switch: "$inputs.role", cases })).toContain("needs `default`")
    expect(refusal({ switch: "$inputs.role", cases: {}, default: "skip" })).toContain("1 to 32 cases")
    expect(refusal({ switch: "role", cases, default: "skip" })).toContain("names one value")
    expect(refusal({ switch: "$inputs.role", cases: { a: {} }, default: "skip" })).toContain("cases/a: A branch is")
    expect(refusal({ steps: [request("a")], else: { steps: [request("b")] } })).toContain("`else` belongs to")
    const step = (load: Readonly<Record<string, unknown>>) =>
      flowRefusal({ ...roles, steps: [request("a", { [LOAD]: load })] })
    expect(step({ when: "$steps.nope.ok == true" })).toContain("nope")
    expect(step({ when: "$inputs.role ==" })).toContain("steps/0/x-capacitylab-load/when")
    expect(step({ when: "$inputs.role == 1", whenEach: true })).toContain("belongs to a block")
    expect(step({ when: "$inputs.role == 1", else: { steps: [request("b", { operationPath: "nope" })] } })).toContain(
      "steps/0/x-capacitylab-load/else/steps/0",
    )
  })
})
