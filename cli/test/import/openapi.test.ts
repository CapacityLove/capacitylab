import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Result } from "effect"
import { get, importResult, listOf } from "../../import/limits.js"
import { codes, importText, stepsOf, type SourceOptions } from "./helpers.js"

const DIR = join(import.meta.dir, "samples/openapi")
const read = (name: string) => readFileSync(join(DIR, name))
const openapi = (name: string, options: SourceOptions = {}) =>
  importText(
    "openapi",
    { [name]: read(name) },
    { neighbours: { "paths/item.yaml": read("paths/item.yaml"), "common.yaml": read("common.yaml") }, ...options },
  )
const inline = (paths: unknown, extra: Record<string, unknown> = {}) =>
  importText("openapi", {
    "api.json": JSON.stringify({
      openapi: "3.1.0",
      info: { title: "t" },
      servers: [{ url: "https://a.example.com" }],
      paths,
      ...extra,
    }),
  })
const ids = (document: unknown) => listOf(get(document, "workflows")).map((flow) => get(flow, "workflowId"))
const waiting = (document: unknown) =>
  Object.fromEntries(
    listOf(get(document, "workflows")).flatMap((flow) => {
      const reason = get(flow, "x-capacitylab-load", "disabled")
      return reason === undefined ? [] : [[String(get(flow, "workflowId")), String(reason)]]
    }),
  )
const refusal = (run: () => unknown) => {
  const result = importResult(run)
  return Result.isFailure(result) ? result.failure : undefined
}
const ok = { responses: { "200": { description: "ok" } } }

describe("OpenAPI", () => {
  test("три версии одного описания — одна папка", () => {
    const [first, ...others] = ["shop-3.0.yaml", "shop-3.1.json", "shop-2.0.json"].map((name) => openapi(name))
    expect(first!.checked.problem).toBeUndefined()
    for (const other of others) expect(other.document).toEqual(first!.document)
    expect(first!.items[0]!.element).toBe("9 operations → 9 workflows: 3 in the mix, 6 wait for a decision")
    expect(waiting(first!.document)).toEqual({
      create_order: "decide: POST may change data; some fields of its body have no example",
      get_order: "decide: orderId has no example",
      delete_order: "decide: DELETE destroys data; orderId has no example",
      checkout: "decide: it may move money",
      login: "decide: POST may change data; some fields of its body have no example",
      add_to_cart: "decide: POST may change data; some fields of its body have no example",
    })
    // Только обязательные поля и поля с примером, без readOnly.
    expect(get(stepsOf(first!.document, 3)[0], "requestBody", "payload")).toEqual({
      sku: "textte",
      qty: "$inputs.random",
      contact: "user-{$inputs.iteration}@example.com",
      price: { amount: 990.5, currency: "RUB" },
      key: "$inputs.uuid",
      coupon: "NY-10",
    })
  })
  test("отбор: одинаковые флаги — «или», разные — «и»", () => {
    const names = (options: SourceOptions) => ids(openapi("shop-3.0.yaml", options).document)
    expect(names({ tags: ["catalog"] })).toEqual(["list_products", "get_product"])
    expect(names({ operations: ["getProduct", "login"] })).toEqual(["get_product", "login"])
    expect(names({ tags: ["catalog"], paths: ["/products/*"] })).toEqual(["get_product"])
    expect(refusal(() => names({ tags: ["none"] }))!.message).toContain("orders 7, catalog 2")
  })
  test("соседние файлы, параметры сложного вида, места ключей", () => {
    const { document, items } = openapi("split.yaml")
    const [, search, upload, keyed] = [0, 1, 2, 3].map((index) => stepsOf(document, index)[0])
    expect(waiting(document)).not.toHaveProperty("search")
    expect(
      listOf(get(search, "parameters")).map((item) => [get(item, "name"), get(item, "in"), get(item, "value")]),
    ).toEqual([
      ["filter[color]", "query", "red"],
      ["ids", "query", "3,4"],
      ["json", "query", '{"a":1}'],
      ["x-api-key", "header", "$inputs.header_key"],
      ["SESSION", "cookie", "$inputs.cookie_key"],
    ])
    expect(get(upload, "x-capacitylab-load", "disabled")).toContain("the file for the field file")
    expect(get(keyed, "x-capacitylab-load", "disabled")).toContain("goes into the address")
    expect(codes(items)).toContain("lost/secret_position")
  })
  test("рекурсия: необязательное поле обрывается, обязательное выключает операцию", () => {
    const node = (required: string[]) => ({
      type: "object",
      required,
      properties: {
        name: { type: "string", examples: ["a"] },
        next: { $ref: "#/components/schemas/Node" },
        children: { type: "array", items: { $ref: "#/components/schemas/Node" } },
      },
    })
    const post = {
      post: {
        operationId: "send",
        requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Node" } } } },
        ...ok,
      },
    }
    const free = inline(
      { "/n": post, "/ok": { get: ok } },
      { components: { schemas: { Node: node(["name", "children"]) } } },
    )
    expect(get(stepsOf(free.document)[0], "requestBody", "payload")).toEqual({ name: "a", children: [] })
    const endless = inline({ "/n": post, "/ok": { get: ok } }, { components: { schemas: { Node: node(["next"]) } } })
    expect(waiting(endless.document)["send"]).toContain("refers to itself")
  })
  test("пример пути решает, в смеси ли GET", () => {
    const get_ = (schema: unknown) => ({
      get: { operationId: "one", parameters: [{ name: "id", in: "path", required: true, schema }], ...ok },
    })
    expect(waiting(inline({ "/o/{id}": get_({ type: "integer", example: 42 }) }).document)).toEqual({})
    expect(waiting(inline({ "/o/{id}": get_({ type: "integer" }), "/ok": { get: ok } }).document)).toEqual({
      one: "decide: id has no example",
    })
  })
  test("сеть, чужая версия, лишние операции, выход из папки — отказ", () => {
    expect(refusal(() => inline({ "/a": { $ref: "https://example.com/x.yaml" } }))!.code).toBe("remote_ref")
    expect(refusal(() => inline({ "/a": { $ref: "../../etc/x.yaml" } }))!.code).toBe("ref_not_found")
    expect(refusal(() => inline({ "/a": { $ref: "#/paths/~1a" } }))!.code).toBe("ref_cycle")
    expect(refusal(() => importText("openapi", { "a.yaml": "openapi: 3.2.0\npaths: {}" }))!.code).toBe(
      "openapi_version",
    )
    const many = Object.fromEntries(
      Array.from({ length: 51 }, (_, index) => [`/p${index}`, { get: { tags: ["big"], ...ok } }]),
    )
    const failure = refusal(() => inline(many))!
    expect([failure.code, failure.message.includes("big 51")]).toEqual(["too_many_operations", true])
  })
})
