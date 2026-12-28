// Очереди и карты LOAD/: блок `stores`, входы, действие `put`, порядок действий, `requires`, отказы и предупреждения.
import { afterAll, expect, test } from "bun:test"
import { requirementsOf } from "../../shared/requirements.js"
import { storeWarnings } from "../contracts/stores.js"
import { flowFolder, flowPlan, flowRefusal, removeFlowFolders, request, type FlowParts } from "./flow-folder.js"
import { Result } from "effect"
import { formatLoadFolderRefusal } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"

afterAll(removeFlowFolders)

const L = "x-capacitylab-load"
type Fields = Readonly<Record<string, unknown>>
const make = (load: Fields, more: Fields = {}) =>
  request("make", { outputs: { id: "$response.body#/id" }, [L]: load, ...more }, "post")
/** `buy` кладёт, `pay` берёт. */
const shop = (put: Fields, take: Fields, stores: Fields, more: FlowParts = {}): FlowParts => ({
  steps: [make({ put })],
  others: [
    {
      workflowId: "pay",
      summary: "pay",
      inputs: { type: "object", properties: { order: { type: "string" } } },
      steps: [request("pay", { parameters: [{ name: "id", in: "query", value: "$inputs.order" }] })],
    },
  ],
  ...more,
  load: {
    mix: { buy: 1, pay: 1 },
    units: { buy: { one: "order", many: "orders" }, pay: { one: "payment", many: "payments" } },
    stores,
    inputs: { pay: { order: take } },
    ...more.load,
  },
})
const ORDERS = { orders: { kind: "queue" } }
const PUT = { store: "orders", value: "$steps.make.outputs.id" }
const refusal = (parts: FlowParts): string => {
  const read = flowFolder(parts)
  if (Result.isFailure(read)) return formatLoadFolderRefusal(read.failure)
  const plan = compileExecutionSpec(read.success, {
    targets: { shop: "https://shop.example.com" },
    rps: 2,
    durationSeconds: 60,
  })
  return Result.isFailure(plan) ? JSON.stringify(plan.failure) : "accepted"
}

test("очередь: значения по умолчанию, вход и действие шага в плане", () => {
  const plan = flowPlan(shop(PUT, { kind: "take", store: "orders" }, ORDERS))
  expect(plan.stores).toEqual({ orders: { kind: "queue", capacity: 10_000, onFull: "drop-oldest" } })
  const text = JSON.stringify(plan.workflows)
  expect(text).toContain('"effects":[{"do":"put","store":"orders","value":"$steps.make.outputs.id"}]')
  expect(text).toContain('{"kind":"take","store":"orders","waitMs":5000}')
  expect([...requirementsOf(plan).keys()]).toEqual(["data.queue"])
  expect(storeWarnings(plan)).toEqual([expect.stringContaining("kept by each machine")])
  expect(storeWarnings(plan, true)).toEqual([])
})

test("посев из таблицы и из setup", () => {
  const seeded = (seed: Fields, more: FlowParts = {}) =>
    shop(
      PUT,
      { kind: "take", store: "orders", wait: "10s", onEmpty: "skip" },
      { orders: { kind: "queue", capacity: 3, seed } },
      more,
    )
  const tables = { ids: "id\n1\n2\n" }
  expect(flowPlan(seeded({ data: "ids" }, { tables })).stores).toMatchObject({ orders: { seed: { data: "ids" } } })
  expect(refusal(seeded({ data: "ids" }, { tables: { ids: "id\n1\n2\n3\n4\n" } }))).toContain("has 4 rows")
  expect(refusal(seeded({ data: "none" }))).toContain("no data `none`")
  expect(refusal(seeded({ from: "$steps.create.outputs.ids" }))).toContain("no setup step has that output")
})

test("отказы: имена, виды, кто кладёт и кто берёт, секреты", () => {
  const take = { kind: "take", store: "orders" }
  expect(refusal(shop(PUT, { ...take, store: "other" }, ORDERS))).toContain("no store `other`")
  expect(refusal(shop({ ...PUT, store: "other" }, take, ORDERS))).toContain("no store `other`")
  expect(refusal(shop(PUT, { kind: "size", store: "orders" }, ORDERS))).toContain("Nothing takes from store `orders`")
  expect(refusal(shop({ ...PUT, key: "a" }, take, ORDERS))).toContain("it has no `key`")
  expect(refusal(shop(PUT, { ...take, wait: "2m" }, ORDERS))).toContain("`wait` is 0 to 60s")
  expect(refusal(shop(PUT, take, { orders: { kind: "queue", capacity: 100_001 } }))).toContain("1 to 100,000")
  expect(refusal({ ...shop(PUT, take, ORDERS), steps: [make({})] })).toContain("Nothing puts into store `orders`")
  const secret = shop({ store: "orders", value: "$inputs.key" }, take, ORDERS, {
    secrets: ["API_KEY"],
    workflow: { inputs: { type: "object", properties: { key: { type: "string" } } } },
    load: { secrets: ["API_KEY"], inputs: { buy: { key: { kind: "secret", name: "API_KEY" } }, pay: { order: take } } },
  })
  expect(refusal(secret)).toContain("secret_in_store")
  expect(flowRefusal(shop({ ...PUT, add: 1 }, take, ORDERS))).toContain("one of `value`, `add` and `delete`")
})

test("карта: ключ, срок, счёт и писатель только в фоне", () => {
  const TOKENS = { tokens: { kind: "map", ttl: "2h" } }
  const put = { store: "tokens", key: "admin", value: "$steps.make.outputs.id" }
  const get = { kind: "get", store: "tokens", key: "admin", wait: "5s", onMissing: "skip" }
  const plan = flowPlan(shop(put, get, TOKENS))
  expect(plan.stores).toEqual({ tokens: { kind: "map", capacity: 1000, ttlMs: 7_200_000 } })
  expect(JSON.stringify(plan.workflows)).toContain('"key":"admin","waitMs":5000,"onEmpty":"skip"')
  expect([...requirementsOf(plan).keys()]).toEqual(["data.store"])
  const no = (key: Fields, input: Fields = get) => refusal(shop({ store: "tokens", ...key }, input, TOKENS))
  expect(no({ value: 1 })).toContain("name the `key`")
  expect(no({ key: "n", add: 1, value: 2 })).toContain("one of `value`, `add` and `delete`")
  expect(no({ key: "n", value: 1 }, { kind: "take", store: "tokens" })).toContain("read it with `kind: get`")
  expect(no({ key: "n", value: 1 }, { ...get, key: "$inputs.none" })).toContain("`$inputs.none` is not declared here")
  expect(no({ key: "n", value: 1 }, { kind: "get", store: "tokens" })).toContain("one of `key` and `random: true`")
  expect(refusal(shop({ store: "tokens", key: "n", add: 1, as: "n" }, get, TOKENS))).toBe("accepted")
  const own = shop(put, get, TOKENS)
  const back = { ...own, load: { ...own.load, mix: { pay: 1 }, background: { buy: { rate: 1 } } } }
  expect(refusal(back)).toBe("accepted")
  const two = refusal({ ...back, load: { ...back.load, regions: { fra: 1, iad: 1 } } })
  expect(two).toContain("Only background workflows write to map `tokens`")
})

test("действия шага: сначала память пользователя, затем хранилища", () => {
  const parts = shop(PUT, { kind: "take", store: "orders" }, ORDERS)
  const steps = [make({ put: [PUT, { ...PUT, on: "always" }], user: { set: { last: "$steps.make.outputs.id" } } })]
  const read = flowFolder({ ...parts, steps, workflow: { [L]: { user: { values: { last: null } } } } })
  if (Result.isFailure(read)) throw new Error(formatLoadFolderRefusal(read.failure))
  const step = read.success.workload.businessOperations[0]!.steps[0]!
  expect(step.effects?.map((effect) => effect.do)).toEqual(["user", "put", "put"])
})

test("число из `add` с `as` — выход шага для следующих", () => {
  const parts = (as: Fields): FlowParts => ({
    steps: [
      request("visit", { [L]: { put: { store: "seen", key: "all", add: 1, ...as } } }),
      request("home", { parameters: [{ name: "n", in: "query", value: "$steps.visit.outputs.n" }] }),
    ],
    load: { stores: { seen: { kind: "map" } } },
  })
  expect(refusal(parts({ as: "n" }))).toBe("accepted")
  expect(refusal(parts({}))).toContain("declares no output `n`")
})
