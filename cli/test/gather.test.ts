// Точка сбора: план, число итераций в полёте и отказы.
import { afterEach, expect, test } from "bun:test"
import { block, flowNodes, flowPlan, flowRefusal, removeFlowFolders, request } from "./flow-folder.js"

afterEach(removeFlowFolders)

const LOAD = "x-capacitylab-load"
const gather = (value: object = { users: 5, timeout: "30s" }, stepId = "sale") => ({
  stepId,
  [LOAD]: { gather: value },
})
const steps = (...middle: object[]) => ({ steps: [request("home"), ...middle, request("buy")] as never })
const plan = (...middle: object[]) => flowPlan(steps(...middle))
const refusal = (...middle: object[]) => {
  try {
    const text = flowRefusal(steps(...middle))
    if (text !== "accepted") return text
    plan(...middle)
    return "accepted"
  } catch (error) {
    return String(error)
  }
}

test("доходит до плана, и его ожидание держит место", () => {
  expect(flowNodes(steps(gather()))![1]).toMatchObject({ kind: "gather", stepId: "sale", users: 5, timeoutMs: 30_000 })
  const built = plan(gather())
  expect(built.requires).toEqual(["flow.rendezvous"])
  expect(built.workflows[0]!.maxInFlight).toBeGreaterThanOrEqual(60)
})

test("отказы", () => {
  expect(refusal(gather({ users: 1, timeout: "30s" }))).toContain("gather")
  expect(refusal(gather({ users: 5 }))).toContain("timeout")
  expect(refusal(gather({ users: 5, timeout: "500ms" }))).toContain("timeout of gather is from 1s to 10m")
  expect(refusal(gather({ users: "all", timeout: "30s" }))).toContain("needs the closed model")
  expect(refusal(gather({ users: 5, timeout: "300s" }))).toContain("one iteration may last 300 s")
  expect(refusal(gather({ users: 20_000, timeout: "2s" }))).toContain("the batch would never be full")
  expect(refusal({ ...request("x"), [LOAD]: { gather: { users: 5, timeout: "30s" } } })).toContain("a step of its own")
  expect(refusal(block("news", [request("poll"), gather()], {}, { background: { every: "5s" } }))).toContain(
    "no gather inside",
  )
  const many = Array.from({ length: 9 }, (_, n) => gather({ users: 5, timeout: "2s" }, `g${n}`))
  expect(refusal(...many.slice(1))).toBe("accepted")
  expect(refusal(...many)).toContain("9 points in one run, at most 8")
})
