// Входы `row`: без повтора, на пользователя, пачками — путь до плана, отказы, предупреждения и строка отчёта.
import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { dataLines } from "../../shared/analysis/run-notes.js"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { shortTableWarnings } from "../repeats.js"
import { compileExecutionSpec, type CompileSpecOptions } from "../spec.js"

const root = mkdtempSync(join(tmpdir(), "capacitylab-rows-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const CLOSED = "{kind: closed, users: 10, maxRate: 100, rampUp: 1s}"

function compiled(
  input: string,
  value = "$inputs.r#/id",
  options: CompileSpecOptions = { rps: 100, durationSeconds: 10 },
  model = "{kind: open, nominalRate: 2}",
  rows = 20,
) {
  const dir = mkdtempSync(join(root, "load-"))
  mkdirSync(join(dir, "data"))
  writeFileSync(
    join(dir, "data", "t.csv"),
    `id,owner\n${Array.from({ length: rows }, (_, i) => `r${i},o${i % 4}`).join("\n")}\n`,
  )
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi: {kind: "none"}\nsecrets: []\ndata: {t: "data/t.csv"}\n---\nx\n`,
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
        requestBody: {contentType: application/json, payload: {v: "${value}"}}
        successCriteria: [{condition: "$statusCode == 200"}]
x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model: ${model}
  mix: {buy: 1}
  objective: {kind: none}
  units: {buy: {one: order, many: orders}}
  inputs: {buy: {r: {kind: row, data: t, ${input}}}}
  correlation: {loadRunIdHeader: x-capacitylab-load-run-id, profile: capacitylab_target_telemetry, traceContext: w3c}
`,
  )
  const read = readLoadFolder(dir)
  if (Result.isFailure(read)) return Result.fail(formatLoadFolderRefusal(read.failure))
  return Result.map(
    compileExecutionSpec(read.success, { target: "https://shop.example.com", ...options }),
    ({ plan }) => plan,
  )
}
const plan = (...args: Parameters<typeof compiled>) => Result.getOrThrow(compiled(...args))
const refusal = (...args: Parameters<typeof compiled>) => {
  const result = compiled(...args)
  return Result.isFailure(result) ? result.failure : "accepted"
}

test("поля доходят до плана, и план называет возможности; прежний вход — нет", () => {
  expect(plan("order: random").requires).toBeUndefined()
  expect(plan("order: once").requires).toEqual(["data.rows-unique"])
  const items = plan("order: random, count: 3", "$inputs.r")
  expect(items.requires).toEqual(["data.rows-batch"])
  expect(items.workflows[0]!.program.inputs["r"]).toEqual({
    kind: "row",
    data: "t",
    order: "random",
    count: 3,
  } as never)
  expect(plan("order: sequential, scope: user, block: 2", "$inputs.r#/id", {}, CLOSED).requires).toEqual([
    "data.rows-per-user",
  ])
})

test("чтение: строка списка, группа, список целиком", () => {
  expect(refusal("order: random, count: 3", "$inputs.r#/2/id")).toBe("accepted")
  expect(refusal("order: random, count: 3", "$inputs.r#/3/id")).toContain("the list has 3 rows")
  expect(refusal("order: random, count: 3", "$inputs.r#/id")).toContain("list of rows")
  expect(refusal("order: random, count: 3", "$inputs.r#/0/nope")).toContain("no column `nope`")
  expect(refusal("order: sequential, groupBy: owner", "$inputs.r#/rows/0/id")).toBe("accepted")
  expect(refusal("order: sequential, groupBy: owner", "$inputs.r#/key")).toBe("accepted")
  expect(refusal("order: sequential, groupBy: owner", "$inputs.r#/id")).toContain("a group is")
  expect(refusal("order: random, all: true", "$inputs.r")).toBe("accepted")
})

test("отказы check", () => {
  expect(refusal("order: once, scope: step")).toContain("scope: step")
  expect(refusal("order: random, block: 2")).toContain("needs `scope: user`")
  expect(refusal("order: random, all: true, count: 2", "$inputs.r")).toContain("takes the whole table")
  expect(refusal("order: random, onExhausted: stop")).toContain("never runs out")
  expect(refusal("order: random, count: 21", "$inputs.r")).toContain("count 21 is more than the 20 rows")
  expect(refusal("order: sequential, groupBy: nope", "$inputs.r")).toContain("no column `nope` to group by")
  expect(refusal("order: random, all: true", "$inputs.r", {}, undefined, 1001)).toContain("at most 1000 rows")
  expect(refusal("order: sequential, scope: user")).toContain("only the closed model has users")
  expect(refusal("order: sequential, scope: user", "$inputs.r#/id", {}, CLOSED, 9)).toContain("10 users need 10 rows")
  expect(refusal("order: sequential, scope: user, block: 3", "$inputs.r#/id", {}, CLOSED)).toContain(
    "10 users need 30 rows",
  )
})

test("check говорит, на сколько хватит строк", () => {
  const once = plan("order: once", "$inputs.r#/id", { rps: 1, durationSeconds: 30 })
  expect(shortTableWarnings([once])).toEqual(["buy.r (t): 20 rows, the plan needs 30. The run ends after about 20s"])
  const skip = plan("order: shuffle, onExhausted: skip, count: 2", "$inputs.r", { rps: 1, durationSeconds: 30 })
  expect(shortTableWarnings([skip])).toEqual([
    "buy.r (t): 20 rows, the plan needs 60. Later iterations are skipped after about 10s",
  ])
  expect(shortTableWarnings([plan("order: once", "$inputs.r#/id", { rps: 1, durationSeconds: 20 })])).toEqual([])
})

test("отчёт: расход таблицы", () => {
  const row = {
    workflow: "buy",
    input: "r",
    rows: 1000,
    used: 1000,
    left: 0,
    rounds: 1,
    skipped: 500,
    exhausted_at_s: 5,
  }
  expect(dataLines({ data: [row] })).toEqual([
    "buy.r  1 000 of 1 000 rows used · ran out at 5 s · 500 iterations skipped",
  ])
})
