// `choose` и `probability`: веса, ветки, места ошибок и расчёт запросов.
import { afterEach, describe, expect, test } from "bun:test"
import { scenarioGraphOf, skeletonOf, stepsOf } from "../../shared/views/scenario.js"
import { flowNodes, flowPlan, flowRefusal, removeFlowFolders, request } from "./flow-folder.js"

afterEach(removeFlowFolders)

const LOAD = "x-capacitylab-load"
const choose = (branches: readonly unknown[], extra = {}) => ({
  stepId: "next",
  [LOAD]: { choose: branches, ...extra },
})
const three = [
  { name: "filter", weight: 0.3, steps: [request("filter")] },
  { name: "search", weight: 0.2, steps: [request("search"), request("open")] },
  { name: "nothing", weight: 0.5 },
]

describe("случайная ветка", () => {
  test("дробные веса становятся целыми, пустая ветка остаётся", () => {
    const steps = [choose(three), request("bill")]
    const [next, bill] = flowNodes({ steps })!
    if (next?.kind !== "choose") throw new Error("не choose")
    expect(next.pick).toBe("random")
    expect(next.branches.map(({ name, weight, steps }) => [name, weight, steps.length])).toEqual([
      ["filter", 3, 1],
      ["search", 2, 2],
      ["nothing", 5, 0],
    ])
    expect(bill?.controls.schedule).toEqual({ kind: "dependencies", steps: ["next"] } as never)
    const plan = flowPlan({ steps })
    expect(plan.requires).toEqual(["flow.random-branch"])
    const program = plan.workflows[0]!.program
    const visits = (walked: ReturnType<typeof stepsOf>) => walked.map(({ stepId, visits }) => [stepId, visits.max])
    expect(visits(stepsOf(program))).toEqual([
      ["filter", 0.3],
      ["search", 0.2],
      ["open", 0.2],
      ["bill", 1],
    ])
    expect(visits(stepsOf(skeletonOf(program)))).toEqual(visits(stepsOf(program)))
    expect(scenarioGraphOf(plan)).toBeDefined()
  })

  test("probability — выбор из двух веток, который ждут по имени шага", () => {
    const [chance, after] = flowNodes({
      steps: [
        request("banner", { [LOAD]: { probability: 0.3, onError: "continue" } }),
        request("bill", { dependsOn: ["banner"] }),
      ],
    })!
    expect(chance).toMatchObject({
      kind: "choose",
      stepId: "banner_chance",
      branches: [
        { name: "yes", weight: 3, steps: [{ kind: "request", controls: { onError: "continue" } }] },
        { name: "no", weight: 7, steps: [] },
      ],
    })
    expect(after?.controls.schedule).toEqual({ kind: "dependencies", steps: ["banner_chance"] } as never)
    expect(flowNodes({ steps: [request("banner", { [LOAD]: { probability: 0.3 } })] })).toHaveLength(1)
  })

  test("имя человека, похожее на внутреннее, не сталкивается с ним", () => {
    const only = [{ name: "filter", weight: 1, steps: [request("one")] }]
    // Имя внутри ветки, рядом с выбором и раньше него.
    for (const steps of [
      [choose([{ name: "filter", weight: 1, steps: [request("next_filter")] }])],
      [choose(only), request("next_filter")],
      [request("next_filter"), choose(only)],
    ])
      expect(flowNodes({ steps })!.some(({ kind }) => kind === "choose")).toBe(true)
    // Два выбора, чьи ветки дают одно имя.
    expect(
      flowNodes({
        steps: [
          { stepId: "a", [LOAD]: { choose: [{ name: "b_c", weight: 1, steps: [request("one")] }] } },
          { stepId: "a_b", [LOAD]: { choose: [{ name: "c", weight: 1, steps: [request("two")] }] } },
        ],
      }),
    ).toHaveLength(2)
    const nodes = flowNodes({
      steps: [
        request("banner", { [LOAD]: { probability: 0.3 } }),
        request("banner_chance"),
        request("bill", { dependsOn: ["banner"] }),
        request("pay", { dependsOn: ["banner_chance"] }),
      ],
    })!
    expect(nodes[0]).toMatchObject({ kind: "choose", stepId: "banner_chance_" })
    expect(nodes[2]!.controls.schedule).toEqual({ kind: "dependencies", steps: ["banner_chance_"] } as never)
    expect(nodes[3]!.controls.schedule).toEqual({ kind: "dependencies", steps: ["banner_chance"] } as never)
    // Повтор имени, которое написал человек, остаётся ошибкой с местом.
    expect(flowRefusal({ steps: [choose(only), request("one")] })).toContain("Step ids are unique")
  })

  test("отказы", () => {
    const refusal = (...steps: readonly object[]) => flowRefusal({ steps: steps as never })
    const at = `steps/0/${LOAD}/choose`
    expect(refusal(choose([{ name: "a", weight: "x" }]))).toContain(`${at}/0/weight`)
    expect(refusal(choose([{ name: "a", weight: -1 }]))).toContain(`${at}/0/weight`)
    expect(refusal(choose([{ name: "a", weight: 0 }]))).toContain("add up to nothing")
    expect(
      refusal(
        choose([
          { name: "a", weight: 1 },
          { name: "a", weight: 1 },
        ]),
      ),
    ).toContain(`${at}/1/name`)
    expect(refusal(choose([{ name: "a", weight: 2_000_000 }]))).toContain("at most 1000000")
    expect(refusal(choose([]))).toContain("1 to 32")
    expect(refusal(choose(three, { pick: "turns" }))).toContain("random, rotate or cycle")
    expect(refusal(request("a", { [LOAD]: { probability: 2 } }))).toContain("from 0 to 1")
    const broken = request("in", { parameters: [{ in: "query", name: "v", value: "$inputs.nope" }] })
    expect(
      refusal(
        choose([
          { name: "a", weight: 1 },
          { name: "b", weight: 1, steps: [broken] },
        ]),
      ),
    ).toContain(`${at}/1/steps/0`)
  })
})
