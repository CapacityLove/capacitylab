// Нагрузка в запросах: среднее итерации, частоты итераций в плане, прогноз и отказы.
import { afterAll, expect, test } from "bun:test"
import { Result } from "effect"
import { averageRequests } from "../../shared/workflow-nodes.js"
import { requestRateLine } from "../../shared/analysis/run-notes.js"
import { formatLoadFolderRefusal } from "../folder.js"
import { forecastOf } from "../forecast.js"
import { quoteOf } from "../machines.js"
import { selectWorkflows } from "../select-workflows.js"
import { compileExecutionSpec, type CompileSpecOptions } from "../spec.js"
import { flowFolder, flowPlan, removeFlowFolders, request, type FlowParts } from "./flow-folder.js"

afterAll(removeFlowFolders)
const LOAD = "x-capacitylab-load"
const four = {
  workflowId: "browse",
  summary: "browse",
  steps: ["a", "b", "c", "d"].map((id) => request(id)) as never,
}
const parts = (run: object = {}, buy: object[] = ["1", "2", "3", "4", "5", "6"].map((id) => request(`s${id}`))) =>
  ({
    others: [four],
    steps: buy as never,
    load: {
      mix: { buy: 50, browse: 50 },
      units: { buy: { one: "order", many: "orders" }, browse: { one: "visit", many: "visits" } },
      runs: { peak: { requestsPerSecond: 500, duration: "10m", ...run } },
    },
  }) as FlowParts
const read = (from: FlowParts) => Result.mapError(flowFolder(from), formatLoadFolderRefusal)
const compile = (from: FlowParts, options: CompileSpecOptions) =>
  compileExecutionSpec(Result.getOrThrow(read(from)), { targets: { shop: "https://shop.example.com" }, ...options })
const failure = (result: ReturnType<typeof compile>) => (Result.isFailure(result) ? result.failure : "compiled")
const average = (...steps: object[]) => {
  const found = averageRequests(flowPlan({ steps: steps as never }).workflows[0]!.program)
  return typeof found === "string" ? found : [...found.values()].reduce((sum, n) => sum + n, 0)
}

test("4 и 6 запросов поровну: 500 запросов/с — 100 итераций/с", () => {
  const built = Result.getOrThrow(compile(parts(), { requestsPerSecond: 500, durationSeconds: 600, engine: "blood" }))
  expect(built.plan.workflows.map(({ id, phases }) => [id, phases[0]!.rateMilli])).toEqual([
    ["buy", 50_000],
    ["browse", 50_000],
  ])
  expect(built.plan.requestRateMilli).toBe(500_000)
  expect(built.plan.requires).toContain("load-model.rate-in-requests")
  const forecast = forecastOf(built.plan, { engine: "blood" })
  expect(forecast).toMatchObject({ peak_iterations_per_s: 100, iterations: 60_000, requests: 300_000, bytes_in: null })
  const quote = Result.getOrThrow(quoteOf(built.plan, { engine: "blood" }))
  expect([forecast.machines, forecast.price]).toEqual([quote.machines, quote.price])
})

test("часть смеси берёт свою долю запросов профиля", () => {
  const folder = Result.getOrThrow(read(parts()))
  const options = { requestsPerSecond: 500, targets: { shop: "https://shop.example.com" } }
  const rateOf = (explicit: object) =>
    Result.getOrThrow(selectWorkflows(folder, options, ["buy"], explicit)).options.rps
  expect(rateOf({})).toBe(50)
  expect(rateOf({ requestsPerSecond: 500 })).toBeCloseTo(500 / 6)
})

test("среднее: ветки по весам, повтор числом, цикл — нет", () => {
  const block = (steps: object[], own: object = {}) => ({ stepId: "box", [LOAD]: { ...own, steps } })
  expect(average(request("a"), block([request("b"), request("c")], { repeat: 3 }))).toBe(7)
  const choose = {
    stepId: "way",
    [LOAD]: {
      choose: [
        { name: "one", weight: 3, steps: [request("b")] },
        { name: "none", weight: 1, steps: [] },
      ],
    },
  }
  expect(average(request("a"), choose)).toBe(1.75)
  expect(average(request("a"), block([request("b")], { during: "10s" }))).toBe("box (during)")
  expect(average(request("a"), { ...request("b"), [LOAD]: { atMostEvery: "10s" } })).toBe("b (atMostEvery)")
})

test("отказы", () => {
  const loop = [request("a"), { ...request("b"), [LOAD]: { atMostEvery: "10s" } }]
  expect(failure(compile(parts({}, loop), { requestsPerSecond: 500 }))).toContain("requestsPerIteration: {buy:")
  expect(failure(compile(parts({}, loop), { requestsPerSecond: 500, requestsPerIteration: { buy: 2 } }))).toBe(
    "compiled",
  )
  const refused = (run: object) => {
    const folder = read(parts(run))
    return Result.isFailure(folder) ? folder.failure : "accepted"
  }
  expect(refused({ rps: 5 })).toContain("drop rps")
  expect(refused({ requestsPerIteration: { bui: 2 } })).toContain("did you mean")
  expect(refused({ unit: "requests" })).toContain("goes with stages")
})

test("отчёт объясняет расхождение больше 5 %", () => {
  const base = { requests: 4000, business_operations: 1000, unsent_slot: 0, unsent_dispatch: 0 } as const
  const line = (actual: number, more: object = {}) =>
    requestRateLine({ ...base, request_rate: { target: 500, actual, retries: 0 }, ...more })
  expect(line(490)).toBe("500 requests/s asked, 490 sent")
  expect(line(400)).toContain("sent 4 requests on average: check requestsPerIteration")
  expect(line(400, { unsent_slot: 120 })).toContain("120 iterations not sent: no free slot")
})
