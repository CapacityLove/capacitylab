// Проверка `json_schema`: файл схемы папки и ответы из OpenAPI → `schemas` плана.
import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Parts = Readonly<{ checks: readonly object[]; order?: unknown; openapi?: unknown; extra?: string }>
function folder({ checks, order, openapi, extra }: Parts) {
  const root = mkdtempSync(join(tmpdir(), "capacitylab-schemas-"))
  dirs.push(root)
  const dir = join(root, "LOAD")
  mkdirSync(join(dir, "schemas"), { recursive: true })
  const manifest = openapi === undefined ? `{kind: "none"}` : `{kind: "path", path: "../api.json"}`
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi: ${manifest}\nsecrets: []\n---\nx\n`,
  )
  if (order !== undefined) writeFileSync(join(dir, "schemas/order.json"), JSON.stringify(order))
  if (openapi !== undefined) writeFileSync(join(root, "api.json"), JSON.stringify(openapi))
  if (extra !== undefined) writeFileSync(join(dir, extra), "{}")
  writeFileSync(
    join(dir, "shop.arazzo.yaml"),
    JSON.stringify({
      arazzo: "1.1.0",
      info: { title: "shop", version: "1" },
      sourceDescriptions: [{ name: "shop", url: "./a.yaml", type: "openapi" }],
      workflows: [
        {
          workflowId: "buy",
          summary: "buy",
          steps: [
            {
              stepId: "pay",
              operationPath: "{$sourceDescriptions.shop.url}#/paths/~1orders~1{id}/get",
              parameters: [{ name: "id", in: "path", value: "1" }],
              successCriteria: [{ condition: "$statusCode == 200" }],
            },
          ],
        },
      ],
      "x-capacitylab-load": {
        schema: "capacitylab.workload-arazzo/1",
        model: { kind: "open", nominalRate: 2 },
        mix: { buy: 1 },
        objective: { kind: "none" },
        units: { buy: { one: "order", many: "orders" } },
        correlation: {
          loadRunIdHeader: "x-capacitylab-load-run-id",
          profile: "capacitylab_target_telemetry",
          traceContext: "w3c",
        },
        checks: { buy: { pay: checks } },
      },
    }),
  )
  return readLoadFolder(dir)
}
const refusal = (parts: Parts) => {
  const read = folder(parts)
  return Result.isFailure(read) ? formatLoadFolderRefusal(read.failure) : "accepted"
}
const compiled = (parts: Parts) => {
  const read = folder(parts)
  if (Result.isFailure(read)) throw new Error(formatLoadFolderRefusal(read.failure))
  const spec = Result.getOrThrow(
    compileExecutionSpec(read.success, { target: "https://shop.example.com", durationSeconds: 10 }),
  )
  const [workflow] = spec.plan.workflows
  if (workflow === undefined || !("steps" in workflow.program)) throw new TypeError("a plain workflow")
  return {
    plan: spec.plan,
    checks: workflow.program.steps[0]?.checks,
    notes: read.success.notes,
    digest: read.success.digest,
  }
}

const own = { kind: "json_schema", schema: "./schemas/order.json", sample: 0.1 }
const order = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Order",
  type: "object",
  required: ["id"],
  properties: { id: { type: "integer", example: 7 }, parent: { $ref: "#" }, tag: { $ref: "#/$defs/tag" } },
  $defs: { tag: { type: "string", format: "uuid", pattern: "^[a-f0-9-]+$" }, unused: { contains: true } },
}

test("a schema file goes into the plan with what it refers to", () => {
  const { plan, checks, notes, digest } = compiled({ checks: [own], order })
  expect(checks).toEqual([{ kind: "json_schema", schema: "schemas/order.json", sample: 0.1 }] as never)
  const root = {
    type: "object",
    required: ["id"],
    properties: { id: { type: "integer" }, parent: { $ref: "#/$defs/root" }, tag: { $ref: "#/$defs/tag" } },
  }
  expect(plan.schemas).toEqual({
    "schemas/order.json": { ...root, $defs: { root, tag: { type: "string", pattern: "^[a-f0-9-]+$" } } },
  } as never)
  expect(plan.requires).toContain("check.json-schema")
  expect(notes).toContain("response schemas: example, format describe a value and are not checked")
  expect(compiled({ checks: [own], order: { ...order, required: [] } }).digest).not.toBe(digest)
})

const api = (schema: object, version = "3.0.3") => ({
  openapi: version,
  paths: {
    "/orders/{id}": {
      get: {
        responses: {
          200: {
            content: { "application/json; charset=utf-8": { schema }, "text/csv": { schema: { type: "string" } } },
          },
          204: { description: "nothing" },
          default: { $ref: "#/components/responses/Failure" },
        },
      },
    },
  },
  components: {
    responses: {
      Failure: { content: { "application/problem+json": { schema: { $ref: "#/components/schemas/Order" } } } },
    },
    schemas: {
      Order: {
        type: "object",
        required: ["price", "password"],
        properties: {
          price: { type: "number", nullable: true, minimum: 0, exclusiveMinimum: true },
          password: { type: "string", writeOnly: true },
          owner: { nullable: true, allOf: [{ $ref: "#/components/schemas/Owner" }] },
        },
      },
      Owner: { type: "object" },
    },
  },
})

test("schema: openapi takes the operation's answers by status and type", () => {
  const { plan, checks } = compiled({
    checks: [{ kind: "json_schema", schema: "openapi" }],
    openapi: api({ $ref: "#/components/schemas/Order", description: "ignored in 3.0" }),
  })
  const name = "GET /orders/{id} 200"
  expect(checks).toEqual([
    {
      kind: "json_schema",
      responses: [
        { status: "200", contentType: "application/json", schema: name },
        { status: "200", contentType: "text/csv" },
        { status: "204" },
        { status: "default", contentType: "application/problem+json", schema: name },
      ],
    },
  ] as never)
  expect(plan.schemas).toEqual({
    [name]: {
      $ref: "#/$defs/Order",
      $defs: {
        Owner: { type: "object" },
        Order: {
          type: "object",
          required: ["price"],
          properties: {
            price: { type: ["number", "null"], minimum: 0, exclusiveMinimum: 0 },
            password: { type: "string" },
            owner: { anyOf: [{ type: "null" }, { allOf: [{ $ref: "#/$defs/Owner" }] }] },
          },
        },
      },
    },
  } as never)
})

test("refusals name the place in the schema file", () => {
  const with_ = (more: object) => refusal({ checks: [own], order: { ...order, ...more } })
  expect(with_({ properties: { tags: { type: "array", contains: { type: "string" } } } })).toMatch(
    /LOAD\/schemas\/order\.json#\/properties\/tags\/contains.*does not check "contains"/su,
  )
  expect(with_({ properties: { a: { pattern: "(?=x)" } } })).toMatch(/#\/properties\/a\/pattern.*not RE2/su)
  expect(with_({ properties: { a: { $ref: "https://x.test/a.json" } } })).toContain("leaves the file")
  expect(with_({ properties: { a: { $ref: "#/$defs/none" } } })).toContain("leads nowhere")
  expect(with_({ $defs: { a: { $ref: "#/$defs/tag" }, tag: { $ref: "#/$defs/a" } } })).toContain("reference cycle")
  expect(with_({ minimum: "1" })).toContain('Invalid value of "minimum"')
  expect(with_({ properties: { a: { pattern: "x".repeat(300_000) } } })).toContain("at most 256 KiB")
  expect(refusal({ checks: [own] })).toContain("is missing")
  expect(refusal({ checks: [own], order, extra: "schemas/other.json" })).toContain("does not name")
  expect(refusal({ checks: [{ kind: "json_schema", schema: "openapi" }] })).toContain("needs `openapi: {kind: path")
  expect(refusal({ checks: [{ kind: "json_schema", schema: "order" }] })).toContain("./schemas/order.json")
  expect(refusal({ checks: [{ kind: "json_schema" }] })).toContain("needs `schema`")
  expect(refusal({ checks: [{ ...own, sample: 2 }], order })).not.toBe("accepted")
  const other = { openapi: "3.1.0", paths: { "/x": {} } }
  expect(refusal({ checks: [{ kind: "json_schema", schema: "openapi" }], openapi: other })).toContain(
    "has no responses in",
  )
  expect(refusal({ checks: [{ kind: "json_schema", schema: "openapi" }], openapi: { swagger: "2.0" } })).toContain(
    "OpenAPI 3.x",
  )
})
