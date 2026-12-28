// `defaults` документа, workflow, блока и шага: кто важнее, что не наследуется, адреса ошибок.
import { afterEach, describe, expect, test } from "bun:test"
import { block, flowPlan, flowRefusal, removeFlowFolders, request, type FlowParts } from "./flow-folder.js"

afterEach(removeFlowFolders)

const LOAD = "x-capacitylab-load"
const header = (name: string, value: string) => ({ name, in: "header", value })
const steps = (parts: FlowParts) => {
  const plan = flowPlan(parts)
  return plan.workflows[0]!.program.steps.map((step) => {
    const operation = plan.operations.find(({ id }) => id === step.operationId)
    return {
      step,
      headers: {
        ...operation?.headers,
        ...Object.fromEntries((step.parameters ?? []).map((p) => [JSON.stringify(p), 1])),
      },
    }
  })
}

describe("defaults", () => {
  test("ближний уровень важнее, своё у шага — важнее всех", () => {
    const parts: FlowParts = {
      load: { defaults: { timeout: "5s", pause: { before: "1s" } } },
      workflow: { [LOAD]: { defaults: { timeout: "10s" } } },
      steps: [
        request("a"),
        block(
          "part",
          [
            request("b"),
            request("c", { [LOAD]: { defaults: { timeout: "2s", pause: null } } }),
            request("d", { timeout: 700 }),
          ],
          {},
          {
            defaults: { timeout: "3s" },
          },
        ),
      ],
    }
    const found = steps(parts).map(({ step }) => [step.timeoutMilliseconds, step.client?.pause?.beforeMinMs])
    expect(found.toSorted()).toEqual(
      [
        [10_000, 1000],
        [2000, undefined],
        [3000, 1000],
        [700, 1000],
      ].toSorted(),
    )
  })

  test("заголовки сливаются по имени без учёта регистра, null снимает", () => {
    const found = steps({
      load: { defaults: { headers: { "Accept-Language": "ru", "X-A": "1" } } },
      steps: [
        request("a"),
        request("b", { parameters: [header("accept-language", "en")] }),
        request("c", { [LOAD]: { defaults: { headers: { "ACCEPT-LANGUAGE": null } } } }),
      ],
    }).map(({ headers }) => headers)
    expect(found).toEqual([
      { "Accept-Language": "ru", "X-A": "1" },
      { "accept-language": "en", "X-A": "1" },
      { "X-A": "1" },
    ])
  })

  test("один план с client документа и с defaults; без defaults — прежний", () => {
    const client = { pause: { after: "1s-2s" }, retry: { maxAttempts: 3 } }
    const own = { "x-capacitylab-client": { retry: { delay: "10ms" }, pause: { before: "1s" } } }
    const list = [request("a"), request("b", own)]
    expect(flowPlan({ steps: list, load: { defaults: client } }).workflows).toEqual(
      flowPlan({ steps: list, load: { client } }).workflows,
    )
  })

  test("onError и maxResponseBytes", () => {
    const plan = flowPlan({
      load: { defaults: { onError: "continue", maxResponseBytes: 2048 } },
      steps: [request("a")],
    })
    expect(plan.requires).toEqual(["flow.on-error"])
    expect(plan.operations[0]!.maxResponseBytes).toBe(2048)
  })

  test("отказы называют место умолчания", () => {
    const refusal = (defaults: unknown, more: FlowParts = {}) =>
      flowRefusal({ ...more, workflow: { ...more.workflow, [LOAD]: { defaults } } })
    const at = "/workflows/0/x-capacitylab-load/defaults"
    expect(refusal({ timeout: 5 })).toContain(`${at}/timeout`)
    expect(refusal({ timeout: "11m" })).toContain("1ms to 10m")
    expect(refusal({ redirects: "off" })).toContain("inherited by itself")
    expect(refusal({ colour: 1 })).toContain(at)
    expect(refusal({ headers: { "X-A": "{$steps.a.outputs.b}" } })).toContain("never $steps")
    expect(refusal({ headers: { "X-A": "$inputs.nope" } })).toContain(`${at}/headers/X-A`)
    expect(refusal({ pause: { before: "20m" } })).toContain(`${at}/pause`)
    expect(refusal({ onError: "leave" })).toContain(`${at}/onError`)
    expect(
      flowRefusal({ load: { client: { pause: { before: "1s" } }, defaults: { pause: { before: "1s" } } } }),
    ).toContain("keep one of them")
  })

  test("секрет уходит на один адрес", () => {
    const two = (value: unknown): FlowParts => ({
      load: {
        defaults: { headers: { Authorization: value } },
        inputs: { buy: { token: { kind: "secret", name: "TOKEN" } } },
        secrets: ["TOKEN"],
      },
      workflow: { inputs: { type: "object", properties: { token: {} } } },
    })
    const read = (value: unknown) => flowRefusal({ ...two(value), sources: ["shop", "ads"] })
    expect(read("Bearer {$inputs.token}")).toContain("A secret goes to one target")
    expect(read({ value: "Bearer {$inputs.token}", source: "nope" })).toContain("No source nope")
    const plan = flowPlan({
      ...two({ value: "Bearer {$inputs.token}", source: "shop" }),
      sources: ["shop", "ads"],
      steps: [request("a"), request("b", { operationPath: "{$sourceDescriptions.ads.url}#/paths/~1b/get" })],
    })
    const placed = JSON.stringify(plan.secrets).match(/"operationId":"[^"]+"/gu) ?? []
    expect(placed).toEqual([`"operationId":"${plan.operations.find(({ path }) => path === "/a")!.id}"`])
  })
})
