// `set`, правка тела, экранирование и пределы выходов: путь до плана, requires и отказы.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"

const root = mkdtempSync(join(tmpdir(), "capacitylab-set-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const request = (id: string, more = "") =>
  `{stepId: ${id}, operationPath: "{$sourceDescriptions.shop.url}#/paths/~1${id}/post", successCriteria: [{condition: "$statusCode == 200"}]${more}}`
const body = (payload: string, replacements: string) =>
  `, requestBody: {contentType: application/json, payload: ${payload}, replacements: ${replacements}}`

function compiled(steps: readonly string[], execution = "") {
  const dir = mkdtempSync(join(root, "load-"))
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi: {kind: "none"}\nsecrets: []\n---\nx\n`,
  )
  writeFileSync(
    join(dir, "shop.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: shop, version: "1"}
sourceDescriptions: [{name: shop, url: ./a.yaml, type: openapi}]
workflows:
  - workflowId: buy
    summary: buy
    inputs: {type: object, properties: {r: {}}}
    steps:
${steps.map((step) => `      - ${step}`).join("\n")}
x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model: {kind: open, nominalRate: 2}
  mix: {buy: 1}
  objective: {kind: none}
  units: {buy: {one: order, many: orders}}
  inputs: {buy: {r: {kind: uuid}}}
  correlation: {loadRunIdHeader: x-capacitylab-load-run-id, profile: capacitylab_target_telemetry, traceContext: w3c}
${execution}`,
  )
  const read = readLoadFolder(dir)
  if (Result.isFailure(read)) return Result.fail(formatLoadFolderRefusal(read.failure))
  return Result.map(
    compileExecutionSpec(read.success, { target: "https://shop.example.com", rps: 10, durationSeconds: 10 }),
    ({ plan }) => plan,
  )
}
const plan = (steps: readonly string[], execution?: string) =>
  Result.getOrThrowWith(compiled(steps, execution), (why) => new Error(why))
const why = (steps: readonly string[], execution?: string) => {
  const result = compiled(steps, execution)
  return Result.isFailure(result) ? result.failure : "accepted"
}
const set = (id: string, values: string) => `{stepId: ${id}, x-capacitylab-load: {set: ${values}}}`

test("шаг из одного `set` и `set` рядом с запросом", () => {
  const made = plan([
    request(
      "cart",
      `, outputs: {price: $response.body#/price}, x-capacitylab-load: {set: {twice: "$fn.calc($steps.cart.outputs.price * 2)"}}`,
    ),
    set("sum", `{total: "$fn.calc($steps.cart.outputs.twice + 1)", text: "№{$steps.sum.outputs.total}"}`),
    request("pay", `, parameters: [{name: t, in: query, value: $steps.sum.outputs.text}]`),
  ])
  expect(made.requires).toContain("data.set")
  const nodes = made.workflows[0]!.program.program!.workflows["buy"]!.steps
  expect(nodes.map((node) => node.kind)).toEqual(["request", "set", "request"])
  expect(nodes[1]).toMatchObject({
    set: { total: "$fn.calc($steps.cart.outputs.twice + 1)", text: "№{$steps.sum.outputs.total}" },
    controls: { schedule: { kind: "dependencies", steps: ["cart"] } },
  })
})

test("`set` отказывает неизвестному имени, ответу и блоку", () => {
  expect(why([set("sum", "{a: $steps.sum.outputs.b, b: 1}"), request("pay")])).toContain("declares no output `b`")
  expect(why([request("pay", `, x-capacitylab-load: {set: {a: "$fn.len($response.body#/x)"}}`)])).toContain(
    "not the response",
  )
  expect(why([`{stepId: many, x-capacitylab-load: {repeat: 2, set: {a: 1}, steps: [${request("pay")}]}}`])).toContain(
    "`set` goes with",
  )
  expect(
    why([
      `{stepId: sum, successCriteria: [], outputs: {a: $statusCode}, x-capacitylab-load: {set: {b: 1}}}`,
      request("pay"),
    ]),
  ).toContain("`set` step has no `outputs`")
})

test("замены: списки, `add`, `remove`", () => {
  const made = plan([
    request(
      "pay",
      body(
        "{items: [], tags: [a], coupon: x}",
        `[{target: /items, value: [{id: $inputs.r, n: 1}]}, {target: /tags/-, value: t, mode: add}, {target: /coupon, value: $inputs.r, mode: remove, when: empty}, {target: /gone, mode: remove}]`,
      ),
    ),
  ])
  expect(made.requires).toEqual(["data.replace-structure"])
  expect(made.workflows[0]!.program.steps[0]!.replacements).toEqual([
    { target: "/items", value: [{ id: "$inputs.r", n: 1 }] },
    { target: "/tags/-", value: "t", mode: "add" },
    { target: "/coupon", value: "$inputs.r", mode: "remove", when: "empty" },
    { target: "/gone", value: null, mode: "remove" },
  ])
  expect(why([request("pay", body("{a: 1}", `[{target: /b, value: 1}]`))])).toContain("has no value at `/b`")
  expect(why([request("pay", body("{a: 1}", `[{target: /a, value: {x: $inputs.nope}}]`))])).toContain("nope")
  expect(why([request("pay", body("{a: 1}", `[{target: /a, value: 1, when: empty}]`))])).toContain("mode: remove")
  expect(why([request("pay", body("{a: 1}", `[{target: /a}]`))])).toContain("`value`")
})

test("экранированные знаки остаются движку и просят возможность", () => {
  const made = plan([
    request(
      "pay",
      `, parameters: [{name: a, in: query, value: "$$5"}, {name: b, in: query, value: "{$$x}-{$inputs.r}"}], requestBody: {contentType: application/json, payload: {v: "{$$name}"}}`,
    ),
  ])
  expect(made.requires).toEqual(["data.literal-escape"])
  const [step] = made.workflows[0]!.program.steps
  expect(step!.parameters.map(({ value }) => value)).toEqual(["$$5", "{$$x}-{$inputs.r}"])
  expect(step!.replacements).toEqual([{ target: "/v", value: "{$$name}" }])
})

test("пределы выходов не делают простой список программой", () => {
  const limits = "  execution: {limits: {buy: {maxOutputBytes: 8192, maxOutputsBytes: 65536}}}\n"
  const made = plan([request("pay")], limits)
  expect(made.requires).toEqual(["data.output-size"])
  expect(made.workflows[0]!.program).toMatchObject({ outputLimits: { maxOutputBytes: 8192, maxOutputsBytes: 65536 } })
  expect(made.workflows[0]!.program.program).toBeUndefined()
  expect(why([request("pay")], "  execution: {limits: {buy: {maxOutputBytes: 9999999}}}\n")).not.toBe("accepted")
})
