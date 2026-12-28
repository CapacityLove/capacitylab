// Сквозные доставки LOAD/: блок `deliveries`, действия `delivers` и `await`, `requires`, метрика условия и отказы.
import { afterAll, expect, test } from "bun:test"
import { Result } from "effect"
import { deliveryLines } from "../../shared/analysis/run-notes.js"
import { requirementsOf } from "../../shared/requirements.js"
import { formatLoadFolderRefusal } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"
import { flowFolder, flowPlan, removeFlowFolders, request } from "./flow-folder.js"

afterAll(removeFlowFolders)

const L = "x-capacitylab-load"
type Fields = Readonly<Record<string, unknown>>
const ORDER = { key: { pointer: "/orderId" }, receive: { mqtt: { target: "broker", topic: "orders/done" } } }
const parts = (step: Fields, deliveries: Fields = { order: ORDER }, load: Fields = {}) => ({
  steps: [request("make", { [L]: step, parameters: [{ name: "id", in: "query", value: "$inputs.orderId" }] }, "post")],
  workflow: { inputs: { type: "object", properties: { orderId: { type: "string" } } } },
  load: { endpoints: { broker: { url: "mqtt://127.0.0.1:1883" } }, deliveries, ...load },
})
const SEND = { delivers: { order: "$inputs.orderId" } }
const INPUTS = { inputs: { buy: { orderId: { kind: "uuid" } } } }
const refusal = (...args: Parameters<typeof parts>): string => {
  const read = flowFolder(parts(...args) as never)
  if (Result.isFailure(read)) return formatLoadFolderRefusal(read.failure)
  const plan = compileExecutionSpec(read.success, {
    targets: { shop: "https://shop.example.com" },
    rps: 2,
    durationSeconds: 60,
  })
  return Result.isFailure(plan) ? JSON.stringify(plan.failure) : "accepted"
}

test("доставка в плане: срок по умолчанию, действие шага и ожидание", () => {
  const plan = flowPlan(parts({ ...SEND, await: "order" }, undefined, INPUTS) as never)
  expect(plan.deliveries).toEqual({
    order: { key: { pointer: "/orderId" }, target: "broker", topic: "orders/done", timeoutMs: 60_000 },
  })
  expect(JSON.stringify(plan.workflows)).toContain(
    '"effects":[{"do":"deliver","delivery":"order","key":"$inputs.orderId"},{"do":"await","delivery":"order"}]',
  )
  expect([...requirementsOf(plan).keys()]).toContain("messaging.correlation")
})

test("свойство MQTT включает версию 5", () => {
  const plan = flowPlan(parts(SEND, { order: { ...ORDER, key: { property: "id" }, timeout: "5s" } }, INPUTS) as never)
  expect(plan.deliveries!["order"]).toMatchObject({ version: 5, timeoutMs: 5000 })
})

test.each([
  ["нет такой доставки", { delivers: { other: "$inputs.orderId" } }, { order: ORDER }, "no delivery `other`"],
  ["никто не отправляет", {}, { order: ORDER }, "No step sends delivery `order`"],
  ["ждёт чужого", { await: "order" }, { order: ORDER }, "waits for what the step sends"],
  ["не брокер", SEND, { order: { ...ORDER, receive: { mqtt: { target: "shop", topic: "t" } } } }, "`shop` is not one"],
  ["заголовок у MQTT", SEND, { order: { ...ORDER, key: { header: "id" } } }, "belong to Kafka"],
  ["срок", SEND, { order: { ...ORDER, timeout: "11m" } }, "timeout"],
  [
    "фильтр",
    SEND,
    { order: { ...ORDER, receive: { mqtt: { target: "broker", topic: "a/#/b" } } } },
    "only as the last",
  ],
])("отказ: %s", (_, step, deliveries, says) => {
  expect(refusal(step, deliveries, INPUTS)).toContain(says)
})

const stop = (when: Fields) => ({ ...INPUTS, stop: { when: [{ name: "arrival", ...when }] } })
test("условие на доставку: доля потерь и время; незнакомое имя и сужение — отказ", () => {
  const on = { metric: "delivery:order", stat: "share", under: "1%" }
  expect(refusal(SEND, { order: ORDER }, stop(on))).toBe("accepted")
  expect(refusal(SEND, { order: ORDER }, stop({ ...on, stat: "p95", under: "1s" }))).toBe("accepted")
  expect(refusal(SEND, { order: ORDER }, stop({ ...on, metric: "delivery:ordre" }))).toContain("does not declare")
  expect(refusal(SEND, { order: ORDER }, stop({ ...on, stat: "count", under: 3 }))).toContain(
    "a percentile, avg, max or share",
  )
  expect(refusal(SEND, { order: ORDER }, stop({ ...on, workflows: ["buy"] }))).toContain("is of the whole run")
})

test("строка сводки", () => {
  const row = { name: "order", sent: 10_000, delivered: 9900, lost: 100, late: 3, duplicates: 200, evicted: 0 }
  const [line] = deliveryLines({ deliveries: [{ ...row, latency_ms: { med: 204, p95: 209, p99: 220 } as never }] })
  expect(line).toContain("100 lost · 3 of them came late · 204 ms median, 209 ms p95 · 200 came again")
})
