// Счётчик, `$run.*`, дробь, строка, байты, выбор: путь до плана, requires и отказы.
import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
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
    inputs: {type: object, properties: {r: {}${input.includes(", seed:") ? ", seed: {}" : ""}}}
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
  inputs: {buy: {r: ${input}}}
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

const requires = (input: string, value?: string, options?: CompileSpecOptions, model?: string) =>
  Result.getOrThrowWith(compiled(input, value, options, model), (why) => new Error(why)).requires
const why = (input: string, value?: string, options?: CompileSpecOptions, model?: string) => {
  const result = compiled(input, value, options, model)
  return Result.isFailure(result) ? result.failure : "accepted"
}

test("новые входы доходят до плана и называют свою возможность", () => {
  expect(requires("{kind: counter, start: 5000, pad: 8}", "$inputs.r")).toEqual(["data.counter"])
  expect(requires("{kind: random, min: 1, max: 1.5, digits: 2, as: string}", "$inputs.r")).toEqual([
    "data.random-decimal",
  ])
  expect(requires("{kind: string, length: [8, 20]}", "$inputs.r")).toEqual(["data.random-string"])
  expect(requires("{kind: bytes, size: 16, encoding: hex}", "$inputs.r")).toEqual(["data.random-string"])
  expect(requires("{kind: choice, values: [a, b], weights: [1, 2]}", "$inputs.r")).toEqual(["data.choice"])
  expect(requires("{kind: random, min: 1, max: 2}", "$inputs.r")).toBeUndefined()
  expect(requires("{kind: counter, scope: user}", "$inputs.r", {}, CLOSED)).toEqual(["data.counter"])
})

test("одноразовый код: ключ — ссылка, повтор и предупреждение об общем ключе", () => {
  const code = "{kind: totp, secret: $inputs.seed#/id}, seed: {kind: row, data: t, order: once}"
  expect(requires(code, "$inputs.r")).toEqual(["auth.totp", "data.rows-unique"])
  expect(why("{kind: totp, secret: GEZDGNBV}", "$inputs.r")).toContain("Base32")
  expect(why("{kind: totp, secret: $inputs.nope}", "$inputs.r")).toContain("nope")
  expect(why("{kind: totp, secret: $inputs.r}", "$inputs.r")).toContain("one-time code")
  expect(why("{kind: totp, secret: $inputs.r, counter: 1, period: 30}", "$inputs.r")).toContain("`counter` replaces")
})

test("правдоподобные данные: поля, виды и отказы", () => {
  expect(requires("{kind: fake, type: person, locale: ru}", "$inputs.r#/middle_name")).toEqual(["data.fake"])
  expect(why("{kind: fake, type: person}", "$inputs.r#/middle_name")).toContain("no field")
  expect(why("{kind: fake, type: email}", "$inputs.r#/a")).toContain("one text")
  expect(why("{kind: fake, type: inn}", "$inputs.r")).toContain("locale: ru")
  expect(why("{kind: fake, type: city, unique: true}", "$inputs.r")).toContain("unique")
})

test("$run в значении и внутри строки", () => {
  for (const value of ["$run.iteration", "lt-{$run.id}-{$run.region}", "$workflow.id", "$fn.string($step.id)"])
    expect(requires("{kind: uuid}", value)).toContain("data.context")
  expect(requires("{kind: uuid}", "$inputs.r")).toBeUndefined()
  expect(why("{kind: uuid}", "$run.stge")).toContain("$run.stge")
  expect(
    why("{kind: uuid}", "$run.progress", {
      search: { unit: "rps", from: 1, to: 100, holdSeconds: { min: 20, max: 60 } } as never,
      slo: undefined as never,
    }),
  ).not.toBe("accepted")
})

test("отказы до сети", () => {
  expect(why("{kind: counter, step: 0}", "$inputs.r")).toContain("step")
  expect(why("{kind: counter, start: 5, max: 1}", "$inputs.r")).toContain("max")
  expect(why("{kind: counter, onMax: wrap}", "$inputs.r")).toContain("onMax")
  expect(why("{kind: counter, scope: user}", "$inputs.r")).toContain("closed model")
  expect(why("{kind: random, min: 1, max: 1.5}", "$inputs.r")).toContain("digits")
  expect(why("{kind: random, min: 1, max: 2, digits: 2, pad: 3}", "$inputs.r")).toContain("pad")
  expect(why("{kind: choice, values: [a, b], weights: [1]}", "$inputs.r")).toContain("weights")
  expect(why("{kind: choice, values: [a, b], unique: 3}", "$inputs.r")).toContain("unique")
  expect(why('{kind: choice, values: "$steps.none.outputs.x"}', "$inputs.r")).not.toBe("accepted")
})
