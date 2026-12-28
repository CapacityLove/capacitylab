// Действие `stop`: остановка прогона, пометка и уход пользователя.
import { afterEach, describe, expect, test } from "bun:test"
import { runEnding } from "../../shared/analysis/ending.js"
import { evaluateGate } from "../gate.js"
import type { CloudRunSummary } from "../cloud-runner.js"
import { flowNodes, flowPlan, flowRefusal, removeFlowFolders, request } from "./flow-folder.js"

afterEach(removeFlowFolders)

const action = (stop: object, extra = {}) => ({
  name: "no_money",
  type: "end",
  criteria: [{ condition: "$statusCode == 402" }],
  "x-capacitylab-load": { stop },
  ...extra,
})
const broke = { mode: "graceful", after: 5, verdict: "inconclusive", reason: "balance: {$response.body#/message}" }
const pay = (stop: object, extra = {}) => request("pay", { onFailure: [action(stop, extra)] })
const closed = { model: { kind: "closed", users: 3, maxRate: 10 } }

describe("stop", () => {
  test("доходит до плана", () => {
    const steps = [pay(broke)]
    expect(flowNodes({ steps })![0]!.controls.onFailure[0]).toMatchObject({ kind: "stop", stop: broke })
    expect(flowPlan({ steps }).requires).toEqual(["flow.stop-run"])
    expect(flowNodes({ steps: [pay({ mode: "now" })] })![0]!.controls.onFailure[0]).toMatchObject({
      stop: { mode: "now", after: 1, verdict: "fail", reason: "no_money" },
    })
  })

  test("действие workflow наследуют все шаги", () => {
    const nodes = flowNodes({ steps: [request("a"), request("b")], workflow: { failureActions: [action(broke)] } })!
    for (const node of nodes) expect(node.controls.onFailure[0]).toMatchObject({ kind: "stop", stop: broke })
  })

  test("отказы", () => {
    const refusal = (stop: object, extra = {}, load = {}) => flowRefusal({ steps: [pay(stop, extra)], load })
    expect(refusal({ mode: "user" })).toContain("closed model")
    expect(refusal({ mode: "user" }, {}, closed)).toBe("accepted")
    expect(refusal({ mode: "user", after: 2 }, {}, closed)).toContain("no `after`")
    expect(refusal({ mode: "soon" })).not.toBe("accepted")
    expect(refusal({ mode: "now", after: 0 })).not.toBe("accepted")
    expect(refusal(broke, { type: "goto", stepId: "pay" })).toContain("type end")
    expect(refusal({ mode: "now", reason: "$steps.none.outputs.x" })).not.toBe("accepted")
    const two = [pay(broke), request("next", { onFailure: [action({ mode: "now" })] })]
    expect(flowRefusal({ steps: two })).toContain("are called no_money")
    const many = Array.from({ length: 17 }, (_, i) =>
      request(`s${i}`, { onFailure: [action({ mode: "now" }, { name: `stop_${i}` })] }),
    )
    expect(flowRefusal({ steps: many })).toContain("At most 16")
  })

  test("исход прогона", () => {
    const summary = (verdict: "fail" | "inconclusive") =>
      ({
        requests: 10,
        failed_rate: 0,
        latency_ms: { med: 1, p95: 1, p99: 1 },
        operations: [],
        stages: [],
        scenario_stop: {
          workflow: "buy",
          step: "pay",
          action: "no_money",
          mode: "mark",
          verdict,
          reason: "empty",
          count: 5,
          at_s: 2,
        },
      }) as unknown as CloudRunSummary
    expect(runEnding({ status: "done", summary: summary("fail") })).toMatchObject({ reason: "gate_failed" })
    expect(runEnding({ status: "done", summary: summary("inconclusive") })).toMatchObject({ reason: "not_measured" })
    const gate = evaluateGate(summary("inconclusive"), { maxErrorRatio: 0.5, maxP95Regression: 0.2 })
    expect(gate.ending.reason).toBe("not_measured")
    expect(gate.failures[0]).toContain("marked the run at buy.pay")
  })
})
