// Блок шагов на месте (`x-capacitylab-load.steps`): узел плана, область видимости, ошибки с местом в документе.
import { afterEach, describe, expect, test } from "bun:test"
import { capabilityRefusal } from "../../shared/requirements.js"
import { stepsOf } from "../../shared/views/scenario.js"
import { block, flowNodes, flowPlan, flowRefusal, removeFlowFolders, request } from "./flow-folder.js"

afterEach(removeFlowFolders)

const login = request("login", { outputs: { token: "$response.body#/token" } }, "post")
const cart = request(
  "cart",
  {
    parameters: [{ name: "Authorization", in: "header", value: "Bearer {$steps.login.outputs.token}" }],
    outputs: { id: "$response.body#/id" },
  },
  "post",
)
const pay = request(
  "pay",
  { requestBody: { contentType: "application/json", payload: { cart: "$steps.cart.outputs.id" } } },
  "post",
)
const receipt = {
  ...request("receipt", { parameters: [{ name: "id", in: "path", value: "$steps.cart.outputs.id" }] }),
  operationPath: "{$sourceDescriptions.shop.url}#/paths/~1carts~1{id}/get",
}
const shop = [login, block("checkout", [cart, pay]), receipt]

/** `levels` блоков друг в друге. */
const nested = (levels: number): Readonly<Record<string, unknown>> =>
  block(`level${levels}`, [levels === 1 ? request("deep") : nested(levels - 1)])

describe("блок шагов", () => {
  test("узел плана: свои шаги внутри, выходы общие", () => {
    const nodes = flowNodes({ steps: shop })!
    expect(nodes.map(({ kind }) => kind)).toEqual(["request", "block", "request"])
    const [, checkout, last] = nodes
    if (checkout?.kind !== "block") throw new Error("не блок")
    expect(checkout.steps.map((node) => (node.kind === "request" ? `${node.request.stepId}` : node.kind))).toEqual([
      "cart",
      "pay",
    ])
    expect(checkout.controls.schedule).toEqual({ kind: "dependencies", steps: ["login"] })
    expect(checkout.steps.map(({ controls }) => controls.schedule)).toEqual([
      { kind: "dependencies", steps: [] },
      { kind: "dependencies", steps: ["cart"] },
    ])
    expect(last?.controls.schedule).toEqual({ kind: "dependencies", steps: ["checkout"] })
  })

  test("плоский список запросов тот же, что без блока; план просит flow.block", () => {
    const wrapped = flowPlan({ steps: shop })
    const plain = flowPlan({ steps: [login, cart, pay, receipt] })
    const names = (plan: typeof plain) => plan.workflows[0]!.program.steps.map(({ stepId }) => stepId as string)
    expect(names(wrapped)).toHaveLength(4)
    expect(wrapped.operations.map(({ id }) => id).sort()).toEqual(plain.operations.map(({ id }) => id).sort())
    expect(wrapped.requires).toEqual(["flow.block"])
    expect(plain.requires).toBeUndefined()
    expect(capabilityRefusal(wrapped, { name: "Go", capabilities: [] })?.missing).toEqual(["flow.block"])
    expect(stepsOf(wrapped.workflows[0]!.program).map(({ stepId }) => stepId)).toEqual([
      "login",
      "cart",
      "pay",
      "receipt",
    ])
  })

  test("ссылка внутрь блока — зависимость от блока, ссылка наружу — зависимость блока", () => {
    const steps = [
      login,
      block("checkout", [{ ...cart, dependsOn: [] }], { dependsOn: [] }),
      { ...receipt, dependsOn: [] },
    ]
    const nodes = flowNodes({ steps })!
    expect(nodes.map(({ controls }) => controls.schedule)).toEqual([
      { kind: "dependencies", steps: [] },
      { kind: "dependencies", steps: ["login"] },
      { kind: "dependencies", steps: ["checkout"] },
    ])
  })

  test("8 уровней проходят, 9 — нет", () => {
    expect(flowRefusal({ steps: [nested(8)] })).toBe("accepted")
    expect(flowRefusal({ steps: [nested(9)] })).toContain("Blocks nest at most 8 levels")
  })

  test("ошибки называют место в документе", () => {
    const inner = "/workflows/0/steps/1/x-capacitylab-load/steps"
    const wrapped = (...steps: Readonly<Record<string, unknown>>[]) =>
      flowRefusal({ steps: [login, block("checkout", steps), request("after")] })
    expect(wrapped(cart, { ...request("login") })).toContain(
      `${inner}/1/stepId: Step ids are unique across the workflow and its blocks`,
    )
    expect(wrapped(cart, request("pay", { dependsOn: ["login"] }))).toContain(
      `${inner}/1/dependsOn/0: A step can go to or depend on steps of its own list only`,
    )
    expect(wrapped(request("pay", { onFailure: [{ name: "x", type: "goto", stepId: "after" }] }))).toContain(
      `${inner}/0/onFailure/0/stepId: A step can go to or depend on steps of its own list only`,
    )
    expect(
      flowRefusal({
        steps: [block("checkout", [request("pay", { onFailure: [{ name: "x", type: "goto", workflowId: "other" }] })])],
        others: [{ workflowId: "other", summary: "other", steps: [request("spare")] }],
      }),
    ).toContain(
      "/workflows/0/steps/0/x-capacitylab-load/steps/0/onFailure/0/workflowId: A block cannot leave the workflow; move the action to the workflow's own steps",
    )
    expect(flowRefusal({ steps: [block("checkout", [])] })).toContain("A block is a non-empty list of steps")
    expect(flowRefusal({ steps: [block("checkout", [cart], { outputs: { id: "$response.body" } })] })).toContain(
      "/workflows/0/steps/0/outputs: A block has no `outputs`",
    )
    expect(flowRefusal({ steps: shop, load: { rooms: { buy: { size: 2 } } } })).toContain(
      "Rooms take plain step lists only",
    )
  })

  test("чтение выхода более позднего шага и неизвестной настройки внутри блока", () => {
    expect(flowRefusal({ steps: [block("checkout", [pay, cart]), login] })).toContain("cyclic step dependencies")
    expect(
      flowRefusal({ steps: [block("checkout", [request("home", { "x-capacitylab-load": { redirect: "off" } })])] }),
    ).toContain("/workflows/0/steps/0/x-capacitylab-load/steps/0/x-capacitylab-load/redirect: Unknown setting")
  })
})
