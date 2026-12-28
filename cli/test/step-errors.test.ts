// `onError`, `affectsOutcome` и `retry` блока: план, пределы запросов, отказы `check`.
import { afterEach, describe, expect, test } from "bun:test"
import { nodeExecutions, nodeRetryWaits } from "../../shared/workflow-nodes.js"
import { block, flowNodes, flowPlan, flowRefusal, removeFlowFolders, request } from "./flow-folder.js"

afterEach(removeFlowFolders)

const LOAD = "x-capacitylab-load"
const aside = { [LOAD]: { onError: "continue", affectsOutcome: false } }
const closed = { model: { kind: "closed", users: 5, maxRate: 5 } }

describe("после провала", () => {
  test("onError и повтор блока доходят до плана", () => {
    const steps = [
      request("analytics", aside),
      block(
        "signin",
        [request("login", { [LOAD]: { onError: "leave" } })],
        {},
        { retry: { times: 2, delay: "1s", reset: true } },
      ),
    ]
    const nodes = flowNodes({ steps })!
    expect(nodes[0]?.controls).toMatchObject({ onError: "continue", affectsOutcome: false })
    expect(nodes[1]?.controls.blockRetry).toEqual({ times: 2, delayMs: 1000, reset: true })
    expect(nodeExecutions(nodes, 300)).toEqual([1, 3])
    expect(nodeRetryWaits(nodes[1]!) * 3).toBeCloseTo(2)
    const plan = flowPlan({ steps })
    expect(plan.requires).toEqual(["flow.block", "flow.on-error", "robustness.block-retry"])
    expect(plan.workflows[0]!.program.steps.find(({ stepId }) => stepId.includes("login"))?.maxExecutions).toBe(3)
  })

  test("end — значение по умолчанию, план прежний", () => {
    expect(flowPlan({ steps: [request("home", { [LOAD]: { onError: "end" } })] }).requires).toBeUndefined()
  })

  test("отказы", () => {
    const step = (load: Readonly<Record<string, unknown>>, more = {}) =>
      flowRefusal({ steps: [request("home", { [LOAD]: load })], load: more })
    expect(step({ onError: "leave" })).toContain("there is none")
    expect(step({ onError: "end-user" })).toContain("closed model")
    expect(step({ onError: "end-user" }, closed)).toBe("accepted")
    expect(step({ affectsOutcome: false })).toContain("goes with `onError: continue`")
    expect(step({ onError: "next" })).toContain("onError")
    const again = (retry: unknown) => flowRefusal({ steps: [block("one", [request("a")], {}, { retry })] })
    expect(again({ times: 11 })).toContain("retry")
    expect(again({ times: 1, delay: "11m" })).toContain("at most 10m")
    expect(again({ times: 1 })).toBe("accepted")
  })
})
