// `$vars`: объявление в README, источники по старшинству, подстановка до схемы, отказы до сети, `--data`, digest.
import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { variablesDiffer } from "../../shared/analysis/comparability.js"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"
import { folderInputs } from "../variables.js"

const root = mkdtempSync(join(tmpdir(), "capacitylab-vars-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const DECLARED = `variables:
  tenant: {default: demo, enum: [demo, big], description: "Whose shop"}
  rate: {type: number, default: 20}
`
type Folder = Partial<{
  variables: string
  rate: string
  header: string
  data: string
  secrets: string
  condition: string
}>
function folder(options: Folder = {}): string {
  const dir = mkdtempSync(join(root, "load-"))
  mkdirSync(join(dir, "data"))
  writeFileSync(join(dir, "data", "demo.csv"), "id,n\nd1,1\n")
  writeFileSync(join(dir, "data", "big.csv"), "id,n\nb1,1\nb2,2\n")
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi: {kind: "none"}\nsecrets: ${options.secrets ?? "[]"}\n${options.variables ?? DECLARED}data: {buyers: "${options.data ?? "data/{$vars.tenant}.csv"}"}\n---\nx\n`,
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
      - stepId: cart
        operationPath: "{$sourceDescriptions.shop.url}#/paths/~1cart/post"
        parameters: [{name: X-Tenant, in: header, value: "${options.header ?? "t-{$vars.tenant}"}"}]
        requestBody: {contentType: application/json, payload: {v: "$inputs.r#/id"}}
        successCriteria: [{condition: "${options.condition ?? "$statusCode == 200"}"}]
x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model: {kind: open, nominalRate: ${options.rate ?? "$vars.rate"}}
  mix: {buy: 1}
  objective: {kind: none}
  units: {buy: {one: order, many: orders}}
  inputs: {buy: {r: {kind: row, data: buyers, order: random}}}
  runs: {big: {rps: 5, duration: 10s, vars: {tenant: big, rate: 30}}}
  correlation: {loadRunIdHeader: x-capacitylab-load-run-id, profile: capacitylab_target_telemetry, traceContext: w3c}
`,
  )
  return dir
}

type Given = Partial<{ var: string[]; vars: string; profile: string; data: string[]; env: Record<string, string> }>
const read = (dir: string, given: Given = {}) =>
  Result.flatMap(
    folderInputs({ var: given.var ?? [], vars: given.vars, profile: given.profile }, given.data ?? [], given.env ?? {}),
    (inputs) => Result.mapError(readLoadFolder(dir, inputs), formatLoadFolderRefusal),
  )
const parsed = (dir: string, given: Given = {}) => Result.getOrThrowWith(read(dir, given), (why) => new Error(why))
const refusal = (dir: string, given: Given = {}) => {
  const result = read(dir, given)
  return Result.isFailure(result) ? result.failure : "accepted"
}
const plan = (dir: string, given: Given = {}, engine: "blood" | "go" = "blood") =>
  Result.getOrThrow(
    compileExecutionSpec(parsed(dir, given), { target: "https://shop.example.com", durationSeconds: 10, engine }),
  ).plan

test("значения доходят до расписания, заголовка и таблицы; план показывает их движку Blood", () => {
  const big = plan(folder(), { var: ["tenant=big", "rate=80"] })
  expect(big.workflows[0]!.phases[0]!.rateMilli).toBe(80_000)
  expect(big.data!["buyers"]).toHaveLength(2)
  expect(JSON.stringify(big)).toContain("t-big")
  expect(big.variables).toEqual({ tenant: "big", rate: "80" })
  expect(big.requires).toEqual(["cli.params"])
  const go = plan(folder(), {}, "go")
  expect(go).not.toHaveProperty("variables")
  expect(go).not.toHaveProperty("requires")
  expect(go.workflows[0]!.phases[0]!.rateMilli).toBe(20_000)
})

test("старшинство источников", () => {
  const dir = folder()
  const file = join(root, "v.yaml")
  writeFileSync(file, "rate: 40\n")
  const env = { CAPACITYLAB_VAR_RATE: "50", CAPACITYLAB_VAR_OTHER: "x" }
  const rate = (given: Given) => parsed(dir, given).variables.find(({ name }) => name === "rate")!
  const all = rate({ var: ["rate=60"], vars: file, profile: "big", env })
  expect([all.value, all.source]).toEqual([60, "--var"])
  expect(all.overridden).toEqual([
    { source: "--vars", value: 40 },
    { source: "profile big", value: 30 },
    { source: "environment", value: "50" },
    { source: "default", value: 20 },
  ])
  expect(rate({ vars: file, profile: "big", env }).value).toBe(40)
  expect(rate({ profile: "big", env }).value).toBe(30)
  expect(rate({ env }).value).toBe(50)
  expect(rate({}).value).toBe(20)
})

test("отказы до сети", () => {
  const dir = folder()
  expect(refusal(dir, { var: ["rate=many"] })).toContain('variable `rate` (--var): "many" is not a number')
  expect(refusal(dir, { var: ["tenat=big"] })).toContain("did you mean `tenant`?")
  expect(refusal(dir, { var: ["tenant=other"] })).toContain("not one of demo, big")
  expect(refusal(dir, { var: ["tenant"] })).toContain("takes name=value")
  expect(refusal(folder({ variables: "variables: {tenant: {}}\n", rate: "1" }))).toContain("pass --var tenant=<string>")
  const open = folder({
    variables: "variables: {tenant: {default: demo}, who: {default: a}}\n",
    rate: "1",
    header: "$vars.who",
  })
  for (const value of ["$steps.x", "a{$inputs.token}"])
    expect(refusal(open, { var: [`who=${value}`] })).toContain("read as an expression")
  expect(
    refusal(folder({ variables: "variables: {tenant: {default: demo}, api_key: {default: a}}\n", rate: "1" })),
  ).toContain("make it a secret")
  expect(refusal(folder({ header: "$vars.tenan" }))).toContain("did you mean `tenant`?")
  expect(refusal(folder({ header: "a-$vars.tenant" }))).toContain("write {$vars.name}")
  expect(refusal(folder({ secrets: '["$vars.tenant"]' }))).toContain("not allowed here")
  const quoted = folder({
    variables: 'variables: {tenant: {default: demo}, who: {default: "a\'b"}}\n',
    rate: "1",
    condition: "$response.body#/x == '{$vars.who}'",
  })
  expect(refusal(quoted)).toContain("has quotes")
})

test("digest — папки, а не значений; --data его меняет", () => {
  const dir = folder()
  const digest = parsed(dir).digest
  expect(parsed(dir, { var: ["tenant=big", "rate=1"] }).digest).toBe(digest)
  const other = join(root, "other.csv")
  writeFileSync(other, "id,n,more\nz1,1,x\n")
  const replaced = parsed(dir, { data: [`buyers=${other}`] })
  expect(replaced.parsedData["buyers"]).toEqual([{ id: "z1", n: "1", more: "x" }])
  expect(replaced.digest).not.toBe(digest)
  writeFileSync(other, "id\nz1\n")
  expect(refusal(dir, { data: [`buyers=${other}`] })).toContain("has no column `n`")
  expect(refusal(dir, { data: [`buyer=${other}`] })).toContain("did you mean `buyers`?")
  expect(refusal(dir, { data: ["buyers=/nowhere.csv"] })).toContain("no file /nowhere.csv")
})

test("сравнение называет разные параметры", () => {
  expect(variablesDiffer({ tenant: "demo", rate: "1" }, { tenant: "big", rate: "1" })).toEqual([
    { key: "$vars.tenant", base: "demo", run: "big" },
  ])
  expect(variablesDiffer(undefined, undefined)).toEqual([])
})
