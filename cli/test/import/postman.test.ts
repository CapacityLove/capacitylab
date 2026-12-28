import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Result } from "effect"
import { get, importResult, listOf } from "../../import/limits.js"
import { readPostmanScript } from "../../import/postman-script.js"
import { codes, importText, snapshot, sourceFile, requestStepsOf, type SourceOptions } from "./helpers.js"

const DIR = join(import.meta.dir, "samples/postman")
const read = (name: string) => readFileSync(join(DIR, name))
const environments = ["globals.postman_globals.json", "staging.postman_environment.json"].map((name) =>
  sourceFile(name, read(name)),
)
const collection = (name: string, options: SourceOptions = {}) =>
  importText(
    "postman",
    { [name]: read(`${name}.postman_collection.json`) },
    { environments, neighbours: { "files/dot.png": read("files/dot.png") }, ...options },
  )
const titles = (document: unknown) =>
  listOf(get(document, "workflows")).flatMap((flow, index) =>
    requestStepsOf(document, index).map((step) => `${String(get(flow, "workflowId"))}: ${String(step["description"])}`),
  )
const off = (document: unknown) =>
  listOf(get(document, "workflows")).flatMap((_, index) =>
    requestStepsOf(document, index).flatMap((step) => {
      const reason = get(step, "x-capacitylab-load", "disabled")
      return reason === undefined ? [] : [`${String(step["description"])}: ${String(reason)}`]
    }),
  )
const header = (step: unknown, name: string) =>
  listOf(get(step, "parameters")).find((item) => String(get(item, "name")).toLowerCase() === name.toLowerCase())
const refusal = (run: () => unknown) => {
  const result = importResult(run)
  return Result.isFailure(result) ? result.failure.code : undefined
}

describe("Postman", () => {
  test("авторизация наследуется, noauth её снимает", () => {
    const { document, checked, dir, report } = collection("01-auth")
    expect(checked.problem).toBeUndefined()
    const [products, keyed] = requestStepsOf(document, 0)
    const [orders, cashier, open] = requestStepsOf(document, 1)
    expect(header(products, "authorization")).toBeUndefined()
    expect(get(header(keyed, "x-shop-key"), "value")).toBe("$inputs.x_shop_key")
    expect(get(header(orders, "authorization"), "value")).toBe("Bearer {$inputs.api_token}")
    expect(get(header(cashier, "authorization"), "value")).toBe("Basic {$inputs.basic_credentials}")
    expect(header(open, "authorization")).toBeUndefined()
    expect(report.secrets.map(({ name }) => name).toSorted()).toEqual(["API_TOKEN", "BASIC_CREDENTIALS", "X_SHOP_KEY"])
    const text = JSON.stringify(snapshot(dir))
    for (const secret of ["St4ging-Bearer", "Kx9-shop", "Kassa-Pw"]) {
      expect(text).not.toContain(secret)
      expect(JSON.stringify(report)).not.toContain(secret)
    }
  })
  test("четыре уровня переменных: среда сильнее коллекции", () => {
    const [step] = requestStepsOf(collection("02-variables").document)
    const value = (name: string) => get(header(step, name), "value")
    expect(["X-Who", "X-Region", "X-Global", "X-Collection", "X-Nested"].map(value)).toEqual([
      "environment",
      "eu",
      "g1",
      "c1",
      "<environment/eu>",
    ])
    const bare = requestStepsOf(collection("02-variables", { environments: [] }).document)[0]
    expect(get(header(bare, "X-Who"), "value")).toBe("collection")
  })
  test("файлы формы: найденный — в data/, потерянный — запись", () => {
    const { items, document, files } = collection("03-form-file")
    expect(codes(items)).toContain("lost/file_missing")
    expect(off(document)).toHaveLength(1)
    expect(Object.keys(files)).toContain("data/dot.png")
  })
  test("GraphQL, проверки ответа", () => {
    const { document } = collection("04-graphql")
    expect(get(requestStepsOf(document)[0], "requestBody", "payload", "variables")).toEqual({ id: 17 })
    expect(JSON.stringify(get(document, "x-capacitylab-load", "checks"))).toContain('"pointer":"/data/cart/total"')
  })
  test("токен входа идёт в следующий запрос", () => {
    const { document } = collection("05-login")
    const [login, product, order] = requestStepsOf(document)
    expect(login!["outputs"]).toEqual({ token: "$response.body#/token", user_id: "$response.body#/user/id" })
    expect(product!["outputs"]).toEqual({ sku: "$response.body#/id" })
    expect(get(header(order, "authorization"), "value")).toBe("Bearer {$steps.post_api_login.outputs.token}")
    // Без кавычек — число, в кавычках — строка.
    expect(get(order, "requestBody", "payload")).toEqual({
      user: "$steps.post_api_login.outputs.user_id",
      sku: "{$steps.get_api_products_id.outputs.sku}",
      text: "для {$steps.get_api_products_id.outputs.sku}",
    })
    expect(JSON.stringify(document)).toContain('"kind":"duration"')
    expect(off(document)).toEqual([])
  })
  test("v2.0 и папки", () => {
    const old = requestStepsOf(collection("06-v20").document)
    expect(get(header(old[0], "x-client"), "value")).toBe("shop")
    expect(get(header(old[0], "authorization"), "value")).toBe("Bearer {$inputs.token}")
    expect(titles(collection("07-folders").document)).toEqual(
      ["collection: Без папки", "каталог: По цене", "каталог: Витрина"].map((line) =>
        line.replace("каталог", "katalog"),
      ),
    )
    expect(titles(collection("07-folders", { folder: "Каталог/Поиск" }).document)).toEqual(["poisk: По цене"])
    expect(refusal(() => collection("07-folders", { folder: "Нет" }))).toBe("folder_not_found")
  })
  test("случайные данные и тела", () => {
    const { document } = collection("09-dynamic")
    expect(off(document)).toEqual([])
    expect(off(collection("10-bodies").document).map((line) => line.split(":")[0])).toEqual(["Не JSON"])
  })
  test("скрипт внутри if — потеря, читатели переменной выключены", () => {
    const { document, items } = collection("11-scripts")
    const scripts = items.filter(({ code }) => code === "script")
    expect(scripts).toHaveLength(3)
    expect(scripts[0]!.element).toStartWith("if (pm.response.code === 200)")
    expect(scripts[0]!.dependents).toEqual(["collection/get_api_orders"])
    expect(off(document).map((line) => line.split(":")[0])).toEqual(["Кто я"])
  })
  test("чего нет — названо", () => {
    const { document, items, report } = collection("12-mixed")
    for (const code of [
      "lost/variable_across_workflows",
      "lost/auth_scheme",
      "lost/secret_position",
      "changed/target_unknown",
    ])
      expect(codes(items)).toContain(code)
    expect(off(document).map((line) => line.split(":")[0])).toEqual(["Чужой токен", "AWS", "Ключ в адресе"])
    expect(report.secrets.map(({ name }) => name)).toContain("EMPTY_PASSWORD")
  })
  test("v1, не коллекция, цикл переменных — отказ", () => {
    expect(refusal(() => importText("postman", { "a.json": read("v1.json") }))).toBe("postman_v1")
    expect(refusal(() => importText("postman", { "a.json": "{}" }))).toBe("not_postman")
    const cycle = JSON.stringify({
      item: [{ name: "a", request: { method: "GET", url: "https://a.example.com/{{x}}" } }],
      variable: [
        { key: "x", value: "{{y}}" },
        { key: "y", value: "{{x}}" },
      ],
    })
    expect(refusal(() => importText("postman", { "a.json": cycle }))).toBe("variable_cycle")
  })
})

describe("скрипт Postman", () => {
  const lost = (text: string) => readPostmanScript(text).lost.length
  test("узнаётся только целое выражение", () => {
    expect(readPostmanScript('pm.test("x", () => { pm.expect(pm.response.code).to.equal(204) })').expect).toEqual([204])
    expect(readPostmanScript('pm.environment.set("h", pm.response.headers.get("X-Id"))').extracts[0]!.value).toEqual({
      kind: "header",
      name: "x-id",
    })
    expect(readPostmanScript('pm.expect(pm.response.json()).to.have.property("id")').checks[0]!.value).toEqual({
      kind: "present",
      pointer: "/id",
    })
    for (const text of [
      'pm.environment.set("x", pm.response.json().items.length)',
      'pm.environment.set("x", pm.response.json().items.find((i) => i.ok).id)',
      'pm.environment.set("x", Date.now())',
      "pm.expect(pm.response.json().a).to.not.eql(1)",
      "for (const x of [1]) pm.response.to.have.status(200)",
      "let a = pm.response.json().a; a = 5; pm.environment.set('x', a)",
      "не javascript (",
    ])
      expect([text, lost(text)]).toEqual([text, text.startsWith("let") ? 2 : 1])
    expect(readPostmanScript('if (a) pm.environment.set("x", 1)').provides).toEqual(["x"])
  })
})
