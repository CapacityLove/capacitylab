// Группы шагов: имя, пути, пределы и сложение частей.
import { afterEach, describe, expect, test } from "bun:test"
import { groupPaths } from "../contracts/step-groups.js"
import { block, flowNodes, flowPlan, flowRefusal, removeFlowFolders, request } from "./flow-folder.js"

afterEach(removeFlowFolders)

const grouped = (id: string, group: string, steps = [request(`${id}_a`)]) => block(id, steps, {}, { group })

describe("group", () => {
  test("доходит до плана у блока и у шага", () => {
    const steps = [grouped("checkout", "checkout"), request("one", { "x-capacitylab-load": { group: "single" } })]
    expect(flowNodes({ steps })!.map(({ controls }) => controls.group)).toEqual(["checkout", "single"])
    expect(flowPlan({ steps }).requires).toEqual(["flow.block", "metrics.groups"])
  })

  test("вызванный workflow кладёт свои группы под группу вызова", () => {
    const steps = [
      block("checkout", [{ stepId: "go", workflowId: "pay" }], {}, { group: "checkout" }),
      { stepId: "again", workflowId: "pay" },
    ]
    const others = [{ workflowId: "pay", summary: "pay", steps: [grouped("card", "card")] }]
    const { program } = flowPlan({ steps, others }).workflows[0]!.program
    expect([...groupPaths(program!)]).toEqual(["checkout", "checkout/card", "card"])
  })

  test("отказы", () => {
    for (const name of ["order-{$inputs.id}", "a/b", "", "x".repeat(65)])
      expect(flowRefusal({ steps: [grouped("a", name)] })).not.toBe("accepted")
    // Шагов в workflow не больше 64, поэтому групп по две на шаг.
    const pairs = (n: number) => ({
      steps: Array.from({ length: n }, (_, i) =>
        grouped(`s${i}`, `g${i}`, [request(`r${i}`, { "x-capacitylab-load": { group: "one" } })]),
      ),
    })
    expect(flowRefusal(pairs(32))).toBe("accepted")
    expect(flowRefusal(pairs(33))).toContain("here 66; over the limit: buy: g32, buy: g32/one")
  })

  test("исход группы по условию и шаг-заглушка", () => {
    const LOAD = "x-capacitylab-load"
    const simulate = {
      duration: { exponential: { mean: "50ms" }, max: "1s" },
      outcome: { fail: 0.02 },
      outputs: { id: 7 },
    }
    const steps = [
      block(
        "pay",
        [{ stepId: "play", [LOAD]: { simulate } }, request("try")],
        {},
        { group: "pay", successWhen: "$statusCode == 200" },
      ),
      request("bill", { parameters: [{ in: "query", name: "id", value: "$steps.play.outputs.id" }] }),
    ]
    const [pay] = flowNodes({ steps })!
    expect(pay?.controls.successWhen).toHaveLength(1)
    if (pay?.kind !== "block") throw new Error("не блок")
    expect(pay.steps[0]).toMatchObject({ kind: "wait", stepId: "play", simulate: { fail: 0.02 }, outputs: { id: 7 } })
    expect(flowPlan({ steps }).requires).toEqual(["flow.block", "flow.dummy", "flow.group-outcome", "metrics.groups"])

    const refusal = (step: object) => flowRefusal({ steps: [step, request("last")] as never })
    const when = (load: object) => refusal(request("a", { [LOAD]: load }))
    expect(when({ successWhen: "$statusCode == 200" })).toContain("goes with `group`")
    expect(when({ group: "a", successWhen: "$statusCode == 200", failWhen: "$statusCode == 500" })).toContain(
      "not both",
    )
    expect(refusal(request("a", { [LOAD]: { simulate: { duration: "1s" } } }))).toContain("in place of a request")
    expect(refusal({ stepId: "a", [LOAD]: { simulate: { duration: "1s", outcome: { fail: 2 } } } })).toContain("fail")
    expect(refusal({ stepId: "a", [LOAD]: { simulate: { duration: "soon" } } })).toContain("simulate/duration")
    expect(flowRefusal({ steps: [{ stepId: "a", [LOAD]: { simulate: { duration: "1s" } } }] })).toContain(
      "one real request",
    )
  })
})
