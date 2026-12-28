// Таблица учётных записей: в плане только столбцы, строки — отдельно, места значений — как у секрета.
import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { secretTableSlots } from "../../shared/program/secret-table.js"
import { requirementsOf } from "../../shared/requirements.js"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { readSecretData } from "../secret-data.js"
import { compileExecutionSpec } from "../spec.js"

const root = mkdtempSync(join(tmpdir(), "capacitylab-secret-table-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function compiled(
  more: Readonly<{ row?: string; login?: string; payload?: string; query?: string; data?: string }> = {},
) {
  const dir = mkdtempSync(join(root, "load-"))
  mkdirSync(join(dir, "data"))
  if (more.data !== undefined) writeFileSync(join(dir, "data", "t.csv"), "id,password\n1,x\n")
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi: {kind: "none"}\nsecrets: []\nsecretData: {accounts: {columns: [${more.login ?? "login"}, password]}}\ndata: {${more.data ?? ""}}\n---\nx\n`,
  )
  writeFileSync(
    join(dir, "shop.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: shop, version: "1"}
sourceDescriptions: [{name: shop, url: ./a.yaml, type: openapi}]
workflows:
  - workflowId: buy
    summary: buy
    inputs: {type: object, properties: {who: {}}}
    steps:
      - stepId: login
        operationPath: "{$sourceDescriptions.shop.url}#/paths/~1login/post"
        parameters: [${more.query ?? '{name: X-Pass, in: header, value: "Basic {$inputs.who#/password}"}'}]
        requestBody: {contentType: application/json, payload: ${more.payload ?? '{u: "$inputs.who#/login", p: "$inputs.who#/password"}'}}
        successCriteria: [{condition: "$statusCode == 200"}]
x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model: {kind: open, nominalRate: 2}
  mix: {buy: 1}
  objective: {kind: none}
  units: {buy: {one: order, many: orders}}
  correlation: {loadRunIdHeader: x-capacitylab-load-run-id, profile: capacitylab_target_telemetry, traceContext: w3c}
  inputs: {buy: {who: {kind: row, data: accounts, ${more.row ?? "order: once"}}}}
`,
  )
  const read = readLoadFolder(dir)
  if (Result.isFailure(read)) return Result.fail(formatLoadFolderRefusal(read.failure))
  return compileExecutionSpec(read.success, {
    target: "https://shop.example.com",
    engine: "blood",
    rps: 10,
    durationSeconds: 10,
  })
}
const planOf = (more?: Parameters<typeof compiled>[0]) => Result.getOrThrow(compiled(more)).plan
const why = (more: Parameters<typeof compiled>[0]) => {
  const result = compiled(more)
  return Result.isFailure(result) ? result.failure : "компилируется"
}
const file = (name: string, text: string) => {
  writeFileSync(join(root, name), text)
  return `accounts=${join(root, name)}`
}

test("в плане столбцы и слот, строк нет", () => {
  const plan = planOf({ login: "{name: login, public: true}" })
  expect(plan.secretData).toEqual({
    accounts: { env: "CAPACITYLAB_DATA_0", columns: ["login", "password"], public: ["login"] },
  })
  expect(plan.requiredSecretEnv).toEqual(["CAPACITYLAB_DATA_0"])
  expect(plan.workflows[0]!.program.inputs["who"]).toEqual({ kind: "row", data: "accounts", order: "once" })
  expect(requirementsOf(plan).has("auth.secret-table")).toBe(true)
})

test("места значений — как у секрета, открытый столбец — везде", () => {
  const query = (column: string) => `{name: q, in: query, value: "$inputs.who#/${column}"}`
  expect(why({ query: query("password") })).toContain("never in the path or the query")
  expect(why({ query: query("login") })).toContain("never in the path or the query")
  expect(why({ query: query("login"), login: "{name: login, public: true}" })).toBe("компилируется")
  expect(why({ payload: '{u: "x-{$inputs.who#/password}"}' })).toContain("whole existing string")
  expect(why({ payload: '{u: "$inputs.who#/phone"}' })).toContain("phone")
  expect(why({ row: "order: random, count: 2" })).toContain("one row at a time")
  expect(why({ data: 'accounts: "data/t.csv"' })).toContain("is in `data` too")
  expect(why({ data: 't: "data/t.csv"' })).toContain("secretData")
})

test("строки читаются из CSV и JSON; отказ значений не печатает", () => {
  const plan = planOf()
  const rows = Result.getOrThrow(readSecretData(plan, [file("a.csv", "password,login\npw-1,ann\npw-2,bob\n")]))
  expect(rows).toEqual({
    accounts: [
      ["ann", "pw-1"],
      ["bob", "pw-2"],
    ],
  }) // prettier-ignore
  expect(secretTableSlots(plan.secretData!, rows)).toEqual({
    CAPACITYLAB_DATA_0: '[["ann","pw-1"],["bob","pw-2"]]',
  })
  expect(Result.getOrThrow(readSecretData(plan, [file("a.json", '[{"login": 7, "password": "pw-3"}]')]))).toEqual({
    accounts: [["7", "pw-3"]],
  })
  const refusal = (flags: string[]) => {
    const read = readSecretData(plan, flags)
    return Result.isFailure(read) ? read.failure : "прочитано"
  }
  expect(refusal([])).toContain("accounts needs its rows: --secret-data accounts=")
  expect(refusal(["other=x.csv"])).toContain("no such secretData")
  for (const text of ["login,pass\nann,hunter2-pw\n", "login,password\nann\n", 'login,password\n"ann,hunter2-pw\n']) {
    expect(refusal([file("bad.csv", text)])).toContain("accounts")
    expect(refusal([file("bad.csv", text)])).not.toContain("hunter2")
  }
  expect(refusal([file("big.csv", `login,password\n${"a,b\n".repeat(10_001)}`)])).toContain("10000 rows")
})
