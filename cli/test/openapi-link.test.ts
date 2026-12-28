import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder, type ParsedLoadFolder } from "../folder.js"
import { adviceOf } from "../lint/index.js"
import { unusedOperations } from "../lint/openapi.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const API = `openapi: 3.0.3
info: {title: shop, version: "1"}
servers: [{url: "https://shop.example.com/v1"}]
paths:
  /orders:
    get:
      operationId: listOrders
      parameters: [{$ref: "#/components/parameters/Page"}, {name: X-Tenant, in: header, required: true, schema: {type: string}}]
      responses: {"200": {content: {application/json: {schema: {$ref: "#/components/schemas/Orders"}}}}}
    post: {operationId: addOrder, responses: {"201": {description: made}}}
  /orders/latest:
    get: {operationId: latestOrder, deprecated: true, responses: {"2XX": {description: ok}}}
  /orders/{id}:
    get: {operationId: getOrder, responses: {"200": {description: ok}}}
components:
  parameters: {Page: {name: page, in: query, required: true, schema: {type: integer}}}
  schemas:
    Orders:
      type: object
      properties:
        items: {type: array, items: {allOf: [{type: object, properties: {id: {type: string}}}]}}
        meta: {type: object, additionalProperties: true}
        any: {oneOf: [{type: object}, {type: string}]}
`
type Extra = Readonly<Record<string, unknown>>
const step = (operation: Extra, extra: Extra = {}) => ({
  stepId: "one",
  ...operation,
  successCriteria: [{ condition: "$statusCode == 200" }, { condition: "$response.header.X-Ok == 'yes'" }],
  ...extra,
})
const at = (path: string, method = "get", source = "api") => ({
  operationPath: `{$sourceDescriptions.${source}.url}#/paths/${path.replaceAll("/", "~1")}/${method}`,
})
const full = {
  parameters: [
    { name: "page", in: "query", value: "$inputs.n" },
    { name: "x-tenant", in: "header", value: "a" },
  ],
}
function read(
  steps: readonly unknown[],
  {
    api = API,
    openapi = '{kind: "path", path: "../openapi.yaml"}',
    sources = ["api"],
  }: Readonly<{ api?: string | null; openapi?: string; sources?: readonly string[] }> = {},
) {
  const root = mkdtempSync(join(tmpdir(), "capacitylab-openapi-"))
  dirs.push(root)
  const dir = join(root, "LOAD")
  if (api !== null) writeFileSync(join(root, "openapi.yaml"), api)
  mkdirSync(dir)
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop"\narazzo: "a.arazzo.yaml"\nopenapi: ${openapi}\nsecrets: []\nminCli: "0.39.0"\n---\nx\n`,
  )
  writeFileSync(
    join(dir, "a.arazzo.yaml"),
    JSON.stringify({
      arazzo: "1.1.0",
      info: { title: "shop", version: "1" },
      sourceDescriptions: sources.map((name) => ({ name, url: "./openapi.yaml", type: "openapi" })),
      workflows: [{ workflowId: "buy", inputs: { type: "object", properties: { n: {} } }, steps }],
      "x-capacitylab-load": {
        schema: "capacitylab.workload-arazzo/1",
        model: { kind: "open", nominalRate: 2 },
        mix: { buy: 1 },
        objective: { kind: "none" },
        units: { buy: { one: "order", many: "orders" } },
        inputs: { buy: { n: { kind: "iteration" } } },
        correlation: {
          loadRunIdHeader: "x-capacitylab-load-run-id",
          profile: "capacitylab_target_telemetry",
          traceContext: "w3c",
        },
      },
    }),
  )
  return readLoadFolder(dir)
}
const opened = (...args: Parameters<typeof read>): ParsedLoadFolder => {
  const folder = read(...args)
  if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
  return folder.success
}
const refusal = (...args: Parameters<typeof read>) => {
  const folder = read(...args)
  return Result.isFailure(folder) ? formatLoadFolderRefusal(folder.failure) : "accepted"
}
const advice = (...args: Parameters<typeof read>) =>
  adviceOf(opened(...args))
    .filter(({ code }) => code.startsWith("openapi_"))
    .map(({ code, message }) => `${code}: ${message}`)

test("a step by operationId gets the path of the description with the path of its server", () => {
  const folder = opened([step({ operationId: "listOrders" }, full)])
  expect(folder.workload.operations[0]).toMatchObject({ method: "GET", path: "/v1/orders" })
  expect(advice([step({ operationId: "$sourceDescriptions.api.listOrders" }, full)])).toEqual([])
  expect(folder.digest).toBe(opened([step(at("/v1/orders"), full)]).digest)
})

test("a step inside a block is linked too, and a disabled one may name what is gone", () => {
  const block = {
    stepId: "twice",
    "x-capacitylab-load": { repeat: 2, steps: [step({ operationId: "listOrders" }, full)] },
  }
  expect(opened([block]).workload.operations[0]!.path).toBe("/v1/orders")
  const gone = step(
    { operationId: "removed" },
    { stepId: "off", "x-capacitylab-load": { disabled: "gone from the API" } },
  )
  expect(opened([block, gone]).workload.operations).toHaveLength(1)
})

test("white space keeps the digest, a renamed path changes it", () => {
  const steps = [step({ operationId: "listOrders" }, full)]
  const digest = (api: string) => opened(steps, { api }).digest
  expect(digest(API.replaceAll("info:", "\n\ninfo:"))).toBe(digest(API))
  expect(digest(API.replace("  /orders:", "  /purchases:"))).not.toBe(digest(API))
})

test("an operationId that leads nowhere is an error", () => {
  const id = (operationId: string, options = {}) => refusal([step({ operationId })], options)
  expect(id("listOrder")).toContain(
    'workflows/0/steps/0/operationId: ../openapi.yaml has no operationId "listOrder"; did you mean listOrders?',
  )
  expect(id("addOrder", { api: API.replace("getOrder", "addOrder") })).toContain(
    "2 times: POST /orders, GET /orders/{id}",
  )
  expect(id("listOrders", { api: null })).toContain("no file ../openapi.yaml")
  expect(id("listOrders", { openapi: '{kind: "none"}' })).toContain("resolves only against an OpenAPI description")
  expect(id("listOrders", { sources: ["api", "auth"] })).toContain("say which one the description is of")
  expect(
    id("$sourceDescriptions.auth.x", {
      sources: ["api", "auth"],
      openapi: '{kind: "path", path: "../openapi.yaml", source: "api"}',
    }),
  ).toContain("a description of `api` only")
  expect(id("listOrders", { openapi: '{kind: "path", path: "../openapi.yaml", source: "apy"}' })).toContain(
    'No sourceDescriptions named "apy"',
  )
  expect(id("listOrders", { openapi: '{kind: "path", path: "https://x.example.com/a.yaml"}' })).toContain(
    "repository-relative path",
  )
  expect(refusal([step({ operationId: "listOrders", ...at("/v1/orders") }, full)])).toContain(
    "exactly one of operationPath, operationId",
  )
})

test.each<readonly [string, Extra, Extra]>([
  [
    "openapi_unknown_path: GET /v2/orders is not in ../openapi.yaml; the nearest path: /v1/orders",
    at("/v2/orders"),
    {},
  ],
  [
    "openapi_unknown_method: ../openapi.yaml describes GET, POST of /v1/orders, not DELETE",
    at("/v1/orders", "delete"),
    {},
  ],
  [
    "openapi_missing_parameter: the required query parameter page is not sent",
    at("/v1/orders"),
    { parameters: [full.parameters[1]] },
  ],
  [
    "openapi_unexpected_status: the step expects 202, and the description has 201",
    at("/v1/orders", "post"),
    { successCriteria: [{ condition: "$statusCode == 202" }] },
  ],
  [
    "openapi_unknown_field: the 2xx response of the description has no field /items/0/price",
    at("/v1/orders"),
    {
      ...full,
      outputs: {
        a: "$response.body#/items/0/price",
        b: "$response.body#/items/0/id",
        c: "$response.body#/meta/x",
        d: "$response.body#/any/x",
      },
    },
  ],
  ["openapi_deprecated: GET /v1/orders/latest is marked deprecated in the description", at("/v1/orders/latest"), {}],
])("only %s", (expected, operation, extra) => expect(advice([step(operation, extra)])).toEqual([expected]))

test("a path without the server's prefix and a literal id match too", () => {
  expect(advice([step(at("/orders/42"))])).toEqual([])
})

test("no file or no source is no advice while the scenario needs neither", () => {
  expect(advice([step(at("/x"))], { api: null })).toEqual([])
  expect(advice([step(at("/x"))], { sources: ["api", "auth"] })).toEqual([])
})

test("the unused operations", () => {
  expect(unusedOperations(opened([step({ operationId: "listOrders" }, full)]))).toEqual([
    "POST /v1/orders (addOrder)",
    "GET /v1/orders/latest (latestOrder)",
    "GET /v1/orders/{id} (getOrder)",
  ])
})
