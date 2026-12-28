// Шаг `mcp`: сообщение в теле операции, поле плана, заголовки из схемы инструмента, отказы.
import { afterAll, expect, test } from "bun:test"
import { Result } from "effect"
import { requirementsOf } from "../../shared/requirements.js"
import { formatLoadFolderRefusal } from "../folder.js"
import { argumentIssue, headerParams } from "../mcp/tools-file.js"
import { flowFolder, flowPlan, removeFlowFolders, request } from "./flow-folder.js"

afterAll(removeFlowFolders)

type Fields = Readonly<Record<string, unknown>>
const parts = (mcp: Fields, step: Fields = {}) => ({
  steps: [request("ask", { "x-capacitylab-load": { mcp }, ...step }, "post")],
})
const refusal = (mcp: Fields, step: Fields = {}) => {
  const read = flowFolder(parts(mcp, step))
  return Result.isFailure(read) ? formatLoadFolderRefusal(read.failure) : "accepted"
}

test("новая версия: _meta в теле, старая — без него; план требует возможность", () => {
  const plan = flowPlan(parts({ version: "2026-07-28", call: { tool: "find", arguments: { q: 1 } }, timeout: "5s" }))
  expect(plan.operations[0]?.name).toBe("find")
  expect(JSON.stringify(plan)).toContain("io.modelcontextprotocol/protocolVersion")
  expect(JSON.stringify(plan)).toContain('"mcp":{"version":"2026-07-28","timeoutMs":5000}')
  expect([...requirementsOf(plan).keys()]).toContain("other-protocol.mcp-http")
  const old = flowPlan(parts({ version: "2025-06-18", read: "demo://a" }))
  expect(old.operations[0]?.name).toBe("resources/read")
  expect(JSON.stringify(old)).not.toContain("clientInfo")
})

test("отказы называют место", () => {
  expect(refusal({ version: "2026-07-28" })).toContain("Write one of call, read, prompt, list")
  expect(refusal({ version: "2026-07-28", call: { tool: "a" }, tools: "absent" })).toContain('No data entry "absent"')
  expect(refusal({ version: "2026-07-28", call: { tool: "$inputs.t" } })).toContain("Name the tool itself")
})

test("отброшенные поля и настройки тела — отказ", () => {
  const query = { headers: { Q: "/q" } }
  expect(refusal({ version: "2025-11-25", call: { tool: "a" }, ...query })).toContain("Only 2026-07-28")
  expect(refusal({ version: "2026-07-28", read: "demo://a", ...query })).toContain("no arguments")
  expect(refusal({ version: "2026-07-28", list: "tools", tools: "absent" })).toContain("drop `tools`")
  const call = { version: "2026-07-28", call: { tool: "a" } }
  const withSettings = (settings: Fields, secrets = ["K"]) => {
    const read = flowFolder({ ...parts(call, { "x-capacitylab-load": { mcp: call, ...settings } }), secrets })
    return Result.isFailure(read) ? formatLoadFolderRefusal(read.failure) : "accepted"
  }
  const secret = { secret: "K" }
  expect(withSettings({ requestCompression: "gzip" })).toContain("drop `requestCompression`")
  const sign = { algorithm: "hmac-sha256", key: secret, message: "x", encoding: "hex", into: [{ header: "X-S" }] }
  expect(withSettings({ sign })).toContain("sign: none")
  const aws = { type: "aws-sigv4", service: "lambda", region: "eu-west-1" }
  expect(withSettings({ auth: { ...aws, accessKeyId: secret, secretAccessKey: secret } })).toContain("auth: none")
  expect(withSettings({ sign: "none", auth: "none" }, [])).toBe("accepted")
})

test("пометки x-mcp-header: только доступные клиенту, с верным именем и типом", () => {
  const text = { type: "string" }
  const of = (properties: Fields) => headerParams({ type: "object", properties })
  expect(of({ a: { type: "object", properties: { "b/c": { ...text, "x-mcp-header": "B" } } } })).toEqual(
    Result.succeed({ B: "/a/b~1c" }),
  )
  for (const bad of [
    { a: { ...text, "x-mcp-header": "no space" } },
    { a: { type: "number", "x-mcp-header": "A" } },
    { a: { ...text, "x-mcp-header": "A" }, b: { ...text, "x-mcp-header": "a" } },
    { a: { type: "array", items: { ...text, "x-mcp-header": "A" } } },
  ])
    expect(Result.isFailure(of(bad))).toBe(true)
})

test("аргументы: значение выражения не судят, вложенное место названо", () => {
  const schema = {
    type: "object",
    properties: { n: { type: "integer" }, o: { type: "object", properties: {}, additionalProperties: false } },
  }
  expect(argumentIssue({ n: "$inputs.n" }, schema)).toBeUndefined()
  expect(argumentIssue({ o: { x: 1 } }, schema)?.at).toEqual(["o", "x"])
  expect(argumentIssue({ n: 1.5 }, schema)?.message).toContain("takes integer")
})
