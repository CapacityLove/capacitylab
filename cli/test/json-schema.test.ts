// 6.22 authoring.json-schema, cli.api-contract: the schemas take what `check` takes, refuse what is wrong in form, name
// every field, and are the files of the site.
import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Ajv from "ajv/dist/2020"
import { Result } from "effect"
import { parse } from "yaml"
import { removedFields, renderSchemas } from "../../scripts/site-schemas.js"
import { authoredArazzoSchema, described, jsonSchemaOf, type JsonSchema } from "../contracts/json-schema.js"
import { loadFolderManifestSchema } from "../contracts/load-folder.js"
import { readLoadFolder } from "../folder.js"
import { compileExecutionSpec, estimateTargets } from "../spec.js"
import { render, TEMPLATES } from "../templates.js"

const SITE = join(import.meta.dir, "../../landing/site")
const schemas = renderSchemas()
const validator = (path: string) => new Ajv({ strict: false }).compile(schemas.get(path)!)
const scenario = validator("schemas/load-folder/1/arazzo.json")
const manifest = validator("schemas/load-folder/1/readme.json")

test("the files of the site are the generated ones (bun run site:schemas)", () => {
  for (const [path, document] of schemas)
    expect(JSON.parse(readFileSync(join(SITE, path), "utf8")), path).toEqual(JSON.parse(JSON.stringify(document)))
})

test("every field a person writes is described", () => {
  const missing = new Set<string>()
  described(authoredArazzoSchema(), missing)
  described(jsonSchemaOf(loadFolderManifestSchema), missing)
  expect([...missing]).toEqual([])
})

/** Описание поля по пути имён от корня; `items`, `anyOf` и имена, данные автором, в пути не пишутся. */
function descriptionsAt(root: JsonSchema, path: readonly string[]): readonly string[] {
  const defs = root["$defs"] as Readonly<Record<string, JsonSchema>>
  const inside = (value: unknown, rest: readonly string[], seen: ReadonlySet<unknown>): readonly string[] => {
    if (Array.isArray(value)) return value.flatMap((item) => inside(item, rest, seen))
    if (typeof value !== "object" || value === null || seen.has(value)) return []
    const { $ref, $defs: _defs, properties, description, ...others } = value as JsonSchema
    const next = new Set([...seen, value])
    if (typeof $ref === "string") return inside(defs[$ref.replace("#/$defs/", "")], rest, next)
    const found = (properties as Readonly<Record<string, JsonSchema>> | undefined)?.[rest[0]!]
    const own =
      found === undefined
        ? []
        : rest.length === 1
          ? [String(found["description"])]
          : inside(found, rest.slice(1), new Set())
    return [...own, ...inside(Object.values(others), rest, next)]
  }
  return [...new Set(inside(root, path, new Set()))]
}
const L = "x-capacitylab-load"
const S = ["workflows", "steps"]
test.each([
  [[...S, "parameters", "in"], "Where the value goes"],
  [[...S, "x-capacitylab-websocket", "messages", "reply", "in"], "Any of these"],
  [[...S, "x-capacitylab-websocket", "messages", "reply", "not", "in"], "Any of these"],
  [[...S, "x-capacitylab-websocket", "messages", "collect", "match"], "belong to the series"],
  [[...S, "x-capacitylab-websocket", "reconnect", "maxAttempts"], "default 10"],
  [[...S, "x-capacitylab-stream", "reconnect", "maxAttempts"], "required"],
  [[...S, "onFailure", L, "stop"], "End the user"],
  [[...S, L, "background"], "beside the steps"],
  [[L, "background"], "beside the mix"],
  [[...S, L, "session"], "SSE"],
  [[...S, L, "grpc", "schema"], "Name in `data`"],
  [[...S, L, "grpc", "messageTime", "from"], "start of the call"],
  [[...S, L, "form", "choose"], "first or random"],
  [[...S, "outputs", "choose"], "first or random"],
  [[...S, L, "sign", "into", "header"], "Header the value goes to"],
  [[...S, L, "record", "metric"], "Name of a metric"],
  [[L, "stores", "seed", "key"], "Key of the map"],
  [[L, "stores", "ttl"], "value of the map"],
  [[L, "dns", "ttl"], "new connections"],
  [[L, "dns", "warmup", "connections"], "0 to 1000"],
  [[L, "runs", "unit"], "requests"],
  [[L, "tls", "min"], "Oldest TLS"],
  [[L, "setup", "for"], "need this setup"],
  [[L, "deliveries", "receive", "mqtt", "target"], "`endpoints`"],
  [[L, "sources", "balance", "url"], "without a path"],
] as const)("%j is described by its place: %s", (path, words) => {
  const found = descriptionsAt(described(authoredArazzoSchema()), path)
  expect(found.length).toBeGreaterThan(0)
  for (const text of found) expect(text).toContain(words)
})

test("a document of another protocol passes: endpoints and their steps", () => {
  const document = {
    arazzo: "1.1.0",
    info: { title: "t", version: "1" },
    [L]: {
      schema: "capacitylab.workload-arazzo/1",
      model: { kind: "open", nominalRate: 1 },
      objective: { kind: "none" },
      units: {},
      correlation: {},
      endpoints: { broker: { url: "tcp://broker.example.com:1883" } },
      mix: { w: 1 },
    },
    workflows: [
      { workflowId: "w", steps: [{ stepId: "in", [L]: { mqtt: { target: "broker", connection: "c", connect: {} } } }] },
    ],
  }
  expect([scenario(document), scenario.errors]).toEqual([true, null])
  expect(scenario(broken(["workflows", 0, "steps", 0, L, "mqtt", "target"], undefined, document))).toBe(false)
})

test("whole examples of the guides and the templates pass", () => {
  let scenarios = 0
  let fronts = 0
  const texts = readdirSync(join(SITE, "docs"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => readFileSync(join(SITE, "docs", name), "utf8"))
  for (const text of texts) {
    for (const [, block] of text.matchAll(/^```yaml\n([\s\S]*?)^```$/gmu)) {
      if (!/^arazzo: "?1/mu.test(block!) || !/^workflows:/mu.test(block!)) continue
      scenarios++
      expect([scenario(parse(block!)), scenario.errors, block!.slice(0, 80)]).toEqual([true, null, block!.slice(0, 80)])
    }
    for (const [, front] of text.matchAll(/^```markdown\n---\n([\s\S]*?)^---$/gmu)) {
      fronts++
      expect([manifest(parse(front!)), manifest.errors]).toEqual([true, null])
    }
  }
  expect(scenarios).toBeGreaterThan(5)
  expect(fronts).toBeGreaterThan(3)
  for (const template of Object.values(TEMPLATES))
    expect(scenario(parse(render(template.scenario, "shop.example.com")))).toBe(true)
})

type Path = readonly (string | number)[]
const STEP: Path = ["workflows", 0, "steps", 1]
const LOAD: Path = ["x-capacitylab-load"]
/** What to put where: 30 mistakes of form. */
const BROKEN: readonly (readonly [Path, unknown])[] = [
  [["arazzo"], "2.0"],
  [["info"], undefined],
  [["inf"], {}],
  [["workflows"], []],
  [["sourceDescriptions"], []],
  [["sourceDescriptions", 0, "name"], undefined],
  [["sourceDescriptions", 0, "type"], "graphql"],
  [[...STEP, "stepId"], undefined],
  [[...STEP, "stepID"], "orders"],
  [[...STEP, "timeout"], "5s"],
  [[...STEP, "timeout"], 0],
  [[...STEP, "operationPath"], 5],
  [[...STEP, "onSuccess"], 5],
  [[...STEP, "onFailure"], [{ name: "x", type: "stop" }]],
  [[...STEP, "successCriteria"], "$statusCode == 200"],
  [[...STEP, "outputs"], ["id"]],
  [[...STEP, "parameters"], [{ name: "a", in: "body", value: 1 }]],
  [[...STEP, "requestBody"], { contentType: "application/json", payloads: {} }],
  [[...STEP, "dependsOn"], "login"],
  [[...STEP, "x-capacitylab-load"], { redirect: { max: 1 } }],
  [[...STEP, "x-capacitylab-load"], { probability: 2 }],
  [[...STEP, "x-capacitylab-load"], { disabled: true }],
  [[...STEP, "x-capacitylab-load"], { onError: "ignore" }],
  [[...LOAD, "schema"], "capacitylab.workload-arazzo/2"],
  [[...LOAD, "model"], { kind: "burst" }],
  [[...LOAD, "model"], { kind: "open", nominalRate: -1 }],
  [[...LOAD, "mixx"], {}],
  [[...LOAD, "slo"], { default: { latency: { percentile: "p42", maxMs: 1 } } }],
  [[...LOAD, "runs"], { quick: { rsp: 5 } }],
  [[...LOAD, "measures"], "full"],
]

/** The document with one value replaced; undefined removes it. */
function broken([key, ...rest]: Path, value: unknown, at: unknown): unknown {
  const copy = Array.isArray(at) ? [...at] : { ...(at as object) }
  const next = rest.length === 0 ? value : broken(rest, value, Reflect.get(copy, key!))
  if (next === undefined) Reflect.deleteProperty(copy, key!)
  else Reflect.set(copy, key!, next)
  return copy
}

/** Whether `check` takes the folder with this scenario. */
function passesCheck(document: unknown): boolean {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-schema-"))
  writeFileSync(join(dir, "README.md"), render(TEMPLATES["rest-login"]!.readme, "shop.example.com"))
  writeFileSync(join(dir, "scenario.arazzo.yaml"), JSON.stringify(document))
  const folder = readLoadFolder(dir)
  const passes =
    Result.isSuccess(folder) &&
    Result.isSuccess(compileExecutionSpec(folder.success, { targets: estimateTargets(folder.success) }))
  rmSync(dir, { recursive: true })
  return passes
}

test.each(BROKEN)("%j: %j is refused by the schema and by check", (path, value) => {
  const good: unknown = parse(render(TEMPLATES["rest-login"]!.scenario, "shop.example.com"))
  expect([scenario(good), passesCheck(good)]).toEqual([true, true])
  const wrong = broken(path, value, good)
  expect(scenario(wrong)).toBe(false)
  expect(passesCheck(wrong)).toBe(false)
})

test("an extension of ours with a typo is shown, another tool's is not", () => {
  const good: unknown = parse(render(TEMPLATES["rest-login"]!.scenario, "shop.example.com"))
  expect(scenario(broken([...STEP, "x-capacitylab-loads"], {}, good))).toBe(false)
  expect(scenario(broken([...STEP, "x-other"], {}, good))).toBe(true)
})

test("a removed field of the summary or of the API is found", () => {
  const without = (path: string, ...key: readonly string[]): JsonSchema =>
    broken(key, undefined, schemas.get(path)) as JsonSchema
  const summary = schemas.get("schemas/summary/2.json")!
  expect(removedFields(summary, summary)).toEqual([])
  expect(removedFields(summary, without("schemas/summary/2.json", "properties", "requests"))).toEqual([".requests"])
  const api = schemas.get("api/openapi.json")!
  expect(removedFields(api, without("api/openapi.json", "paths", "/runs/{id}", "patch"))).toContain("./runs/{id}.patch")
})

test("the API document holds what customers may call and nothing of ours", () => {
  const paths = Object.keys(schemas.get("api/openapi.json")!["paths"] as object)
  expect(paths).toContain("/runs/{id}")
  expect(paths.filter((path) => /^\/admin|\/job$|\/result$|\/progress$/u.test(path))).toEqual([])
})
