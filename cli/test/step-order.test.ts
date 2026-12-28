// `pick: cycle`, `order: random`, `maxTotal`, `atMostEvery`: что попадает в план и что отвергнуто.
import { afterEach, describe, expect, test } from "bun:test"
import { limitLines } from "../../shared/analysis/run-notes.js"
import { stepsOf } from "../../shared/views/scenario.js"
import { block, flowNodes, flowPlan, flowRefusal, removeFlowFolders, request } from "./flow-folder.js"

afterEach(removeFlowFolders)

const LOAD = "x-capacitylab-load"
const closed = { model: { kind: "closed", users: 2, maxRate: 1 } }
const branches = [
  { name: "a", weight: 2, steps: [request("a")] },
  { name: "b", weight: 1, steps: [request("b")] },
]

describe("порядок и число проходов", () => {
  test("поля доходят до плана вместе с requires", () => {
    const steps = [
      { stepId: "next", [LOAD]: { choose: branches, pick: "cycle" } },
      block("browse", [request("x"), request("y")], {}, { order: "random" }),
      block("order", [request("pay")], {}, { maxTotal: 100, onLimit: "end" }),
      request("token", { [LOAD]: { atMostEvery: "5s", jitter: 0.1 } }),
    ]
    const [next, browse, order, token] = flowNodes({ steps })!
    expect(next).toMatchObject({ kind: "choose", pick: "cycle" })
    expect(browse?.controls.shuffle).toBe(true)
    if (browse?.kind !== "block") throw new Error("не блок")
    expect(browse.steps.map(({ controls }) => controls.schedule)).toEqual([
      { kind: "dependencies", steps: [] },
      { kind: "dependencies", steps: [] },
    ] as never)
    expect(order?.controls.limit).toEqual({ total: 100, onLimit: "end" })
    expect(token?.controls.every).toEqual({ ms: 5000, jitter: 0.1 })
    const plan = flowPlan({ steps })
    expect(plan.requires).toEqual([
      "flow.at-most-every",
      "flow.block",
      "flow.limited-times",
      "flow.random-branch",
      "flow.round-robin",
      "flow.shuffle",
    ])
    const pay = stepsOf(plan.workflows[0]!.program).find(({ stepId }) => stepId === "pay")
    expect(pay?.visits.min).toBe(0)
  })

  test("отказы", () => {
    const refusal = (step: object, load = {}) => flowRefusal({ steps: [step] as never, load })
    const inside = (extra: object) => block("b", [request("x"), request("y", extra as never)], {}, { order: "random" })
    expect(refusal(inside({ dependsOn: ["x"] }))).toContain("needs x")
    expect(refusal(inside({ parameters: [{ in: "query", name: "v", value: "$steps.x.outcome" }] }))).toContain(
      "The order of this block is random",
    )
    expect(refusal(request("a", { [LOAD]: { order: "random" } }))).toContain("belongs to a block")
    expect(refusal(request("a", { [LOAD]: { maxTotal: 1, scope: "user" } }))).toContain("closed model")
    expect(refusal(request("a", { [LOAD]: { scope: "run" } }))).toContain("`scope` goes with")
    expect(refusal(request("a", { [LOAD]: { onLimit: "end" } }))).toContain("maxTotal")
    expect(refusal(request("a", { [LOAD]: { atMostEvery: "10ms" } }))).toContain("from 1s to 24h")
    expect(refusal(request("a", { [LOAD]: { maxTotal: 0 } }))).toContain("maxTotal")
    expect(refusal(request("a", { [LOAD]: { maxTotal: 1, scope: "user" } }), closed)).toBe("accepted")
  })

  test("сводка говорит, сколько из разрешённого выполнено", () => {
    const flow_nodes = [
      { workflow: "buy", step: "order", executed: 97, allowed: 100 },
      { workflow: "buy", step: "other", passes: 3 },
    ]
    expect(limitLines({ flow_nodes })).toEqual(["buy.order  executed 97 of 100"])
  })
})
