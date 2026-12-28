// Спутник итерации: план, число запросов и отказы.
import { afterEach, describe, expect, test } from "bun:test"
import { block, flowNodes, flowPlan, flowRefusal, removeFlowFolders, request } from "./flow-folder.js"

afterEach(removeFlowFolders)

const LOAD = "x-capacitylab-load"
const news = (clock: object = { every: "5s", after: "1s" }, load: object = {}, id = "news") =>
  block(id, [request(`${id}_poll`)], {}, { background: clock, ...load })
const stop = (target = "news") => ({ stepId: "bye", [LOAD]: { stopBackground: target } })
const plan = (...steps: object[]) => flowPlan({ steps: steps as never })
const refusal = (...steps: object[]) => flowRefusal({ steps: steps as never })

describe("background", () => {
  test("доходит до плана с часами, пределом и остановкой", () => {
    const nodes = flowNodes({ steps: [news({ every: "5s", after: "1s", maxTimes: 9 }), request("read"), stop()] })!
    expect(nodes[0]).toMatchObject({ kind: "background", stepId: "news", everyMs: 5000, afterMs: 1000, maxTimes: 9 })
    expect(nodes[0]!.controls.affectsOutcome).toBeUndefined()
    expect(nodes[2]).toMatchObject({ kind: "stop-background", stepId: "bye", target: "news" })
    expect(plan(news(), request("read"), stop()).requires).toEqual(["flow.background-steps"])
  })

  test("запросов — сколько проходов помещается в итерацию", () => {
    const most = (...steps: object[]) => plan(...steps).workflows[0]!.program.steps.map((step) => step.maxExecutions)
    // 300 с на итерацию: проходы в 1, 6, … 296.
    expect(most(news(), request("read"))).toEqual([60, 1])
    expect(most(news({ every: "5s", maxTimes: 3 }), request("read"))).toEqual([3, 1])
  })

  test("отказы", () => {
    const read = request("read")
    expect(refusal(news({ every: "50ms" }), read)).toContain("every is from 100ms to 1h")
    expect(refusal(news(undefined, { repeat: 2 }), read)).toContain("does not go with `background`")
    expect(refusal(news(undefined, { retry: { times: 1 } }), read)).toContain("does not go with `background`")
    expect(refusal(news(undefined, { onError: "continue" }), read)).toContain("needs `affectsOutcome: true`")
    expect(refusal(read, stop())).toContain("no background news before this step")
    expect(refusal({ ...read, [LOAD]: { background: { every: "5s" } } })).toContain("`background` goes with `steps`")
    const inside = block("outer", [news()], {}, { background: { every: "5s" } })
    expect(refusal(inside, read)).toContain("no background inside")
    const many = [1, 2, 3, 4, 5].map((n) => news(undefined, {}, `news${n}`))
    expect(refusal(...many.slice(0, 4), read)).toBe("accepted")
    expect(refusal(...many, read)).toContain("5 backgrounds in one iteration, at most 4")
  })
})
