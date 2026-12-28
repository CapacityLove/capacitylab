// Сценарий из нескольких файлов: тот же план, digest без порядка списка и ошибки в своём файле.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"

const root = mkdtempSync(join(tmpdir(), "capacitylab-files-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const SHOP = "{name: shop, url: ./a.yaml, type: openapi}"
const AUTH = "{name: auth, url: ./auth.arazzo.yaml, type: arazzo}"
const file = (sources: string, workflows: readonly string[], rest: string) => `arazzo: "1.1.0"
info: {title: shop, version: "1"}
sourceDescriptions: [${sources}]
workflows:
${workflows.join("\n")}
${rest}`
const request = (id: string, more = "") =>
  `{stepId: ${id}, operationPath: "{$sourceDescriptions.shop.url}#/paths/~1${id}/get", successCriteria: [{condition: "$statusCode == 200"}]${more}}`
const login = `  - {workflowId: login, summary: login, steps: [${request("token", ", outputs: {t: $response.body#/t}")}], outputs: {t: $steps.token.outputs.t}}`
const buy = (call: string) =>
  `  - {workflowId: buy, summary: buy, inputs: {type: object, properties: {r: {}}}, steps: [{stepId: enter, workflowId: ${call}}, ${request("cart", `, parameters: [{name: r, in: query, value: $inputs.r}, {name: t, in: query, value: $workflows.login.outputs.t}]`)}]}`
const main = (more = "") => `x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model: {kind: open, nominalRate: 2}
  mix: {buy: 1}
  objective: {kind: none}
  units: {buy: {one: order, many: orders}}
  correlation: {loadRunIdHeader: x-capacitylab-load-run-id, profile: capacitylab_target_telemetry, traceContext: w3c}
${more}`
const INPUTS = "  inputs: {buy: {r: {kind: uuid}}}\n"

function read(arazzo: string, files: Readonly<Record<string, string>>) {
  const dir = mkdtempSync(join(root, "load-"))
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: ${arazzo}\nopenapi: {kind: "none"}\nsecrets: []\n---\nx\n`,
  )
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  return readLoadFolder(dir)
}
const why = (result: ReturnType<typeof read>) =>
  Result.isFailure(result) ? formatLoadFolderRefusal(result.failure) : "accepted"
const good = (result: ReturnType<typeof read>) => {
  if (Result.isFailure(result)) throw new Error(why(result))
  return result.success
}
const plan = (result: ReturnType<typeof read>) => {
  const spec = compileExecutionSpec(good(result), { target: "https://shop.example.com" })
  if (Result.isFailure(spec)) throw new Error(spec.failure)
  const { loadPlanDigest: _, ...rest } = spec.success.plan
  return JSON.stringify(rest)
}

const three = {
  "shop.arazzo.yaml": file(`${SHOP}, ${AUTH}`, [buy("$sourceDescriptions.auth.login")], main()),
  "auth.arazzo.yaml": file(SHOP, [login], ""),
  "data.arazzo.yaml": file(SHOP, ["  []"], `x-capacitylab-load:\n${INPUTS}`),
}

test("разрезанный на три сценарий даёт тот же план, порядок списка — тот же digest", () => {
  const whole = read("s.arazzo.yaml", { "s.arazzo.yaml": file(SHOP, [login, buy("login")], main(INPUTS)) })
  const cut = read("[shop.arazzo.yaml, auth.arazzo.yaml, data.arazzo.yaml]", three)
  expect(plan(cut)).toBe(plan(whole))
  expect(good(read("[data.arazzo.yaml, auth.arazzo.yaml, shop.arazzo.yaml]", three)).digest).toBe(good(cut).digest)
})

test("повтор имени называет оба места, ошибка — свой файл", () => {
  const list = "[shop.arazzo.yaml, auth.arazzo.yaml]"
  const shop = (workflows: readonly string[], more = INPUTS) => file(SHOP, workflows, main(more))
  const auth = file(SHOP, [login], "")
  expect(why(read(list, { "shop.arazzo.yaml": shop([buy("login"), login]), "auth.arazzo.yaml": auth }))).toContain(
    "workflow login is declared in auth.arazzo.yaml#/workflows/0 and shop.arazzo.yaml#/workflows/1",
  )
  const typo = auth.replace("$statusCode == 200", "$statusCode is 200")
  expect(why(read(list, { "shop.arazzo.yaml": shop([buy("login")]), "auth.arazzo.yaml": typo }))).toContain(
    "/LOAD/auth.arazzo.yaml/workflows/0/steps/0",
  )
  expect(why(read(list, { "shop.arazzo.yaml": shop([buy("login")]), "auth.arazzo.yaml": auth + main() }))).toContain(
    "mix is in auth.arazzo.yaml and shop.arazzo.yaml",
  )
  expect(why(read(list, { "shop.arazzo.yaml": auth, "auth.arazzo.yaml": auth }))).toContain("No file has")
  expect(
    why(
      read(list, {
        "shop.arazzo.yaml": shop([buy("login")]),
        "auth.arazzo.yaml": `${auth}x-capacitylab-load: {stop: {}}`,
      }),
    ),
  ).toContain("stop belongs to the main file shop.arazzo.yaml")
  expect(why(read("[../shop.arazzo.yaml]", {}))).toContain("arazzo")
})
