// Таблица вне плана: в плане размер, отпечаток, столбцы и число строк; строки остаются в файле.
import { afterAll, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync, zstdCompressSync } from "node:zlib"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { admitPlan } from "../../shared/admission.js"
import { engineCpus } from "../../shared/generator-size.js"
import type { LoadPlan } from "../../shared/load-plan.js"
import { profileCredits } from "../profiles.js"
import { checkedPlan, compileExecutionSpec, engineRefusal } from "../spec.js"

const root = mkdtempSync(join(tmpdir(), "capacitylab-external-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function compiled(file: string, bytes: string | Uint8Array, fields = "", row = "order: once", tables = {}) {
  const dir = mkdtempSync(join(root, "load-"))
  mkdirSync(join(dir, "data"))
  writeFileSync(join(dir, "data", file), bytes)
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi: {kind: "none"}\nsecrets: []\ndata: {users: ${fields === "" ? `data/${file}` : `{path: data/${file}, ${fields}}`}}\n---\nx\n`,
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
        requestBody: {contentType: application/json, payload: {u: "$inputs.who#/id"}}
        successCriteria: [{condition: "$statusCode == 200"}]
x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model: {kind: open, nominalRate: 2}
  mix: {buy: 1}
  objective: {kind: none}
  units: {buy: {one: order, many: orders}}
  correlation: {loadRunIdHeader: x-capacitylab-load-run-id, profile: capacitylab_target_telemetry, traceContext: w3c}
  inputs: {buy: {who: {kind: row, data: users, ${row}}}}
`,
  )
  const read = readLoadFolder(dir, {
    flags: [],
    environment: { source: "environment", values: {} },
    tables,
  })
  if (Result.isFailure(read)) return Result.fail(formatLoadFolderRefusal(read.failure))
  return Result.map(
    compileExecutionSpec(read.success, {
      target: "https://shop.example.com",
      engine: "blood",
      rps: 10,
      durationSeconds: 10,
    }),
    (spec) => ({ ...spec, folder: read.success }),
  )
}
const planOf = (...given: Parameters<typeof compiled>) => Result.getOrThrow(compiled(...given)).plan
const refusalOf = (...given: Parameters<typeof compiled>) => {
  const made = compiled(...given)
  return Result.isFailure(made) ? made.failure : "accepted"
}
const text = 'id,name\r\n1,"a ""b"", c"\r\n\r\n2,"two\nlines"\r\n3,x'

test("the plan has the digest, the size and the columns of the file and no row", () => {
  for (const [file, bytes, compression] of [
    ["users.csv", text, undefined],
    ["users.csv.gz", gzipSync(text), "gzip"],
    ["users.csv.zst", zstdCompressSync(text), "zstd"],
  ] as const) {
    const plan = planOf(file, bytes, "external: true, columns: {id: integer}")
    expect(plan.dataFiles).toEqual({
      users: {
        bytes: bytes.length,
        ...(compression === undefined ? {} : { compression, unpackedBytes: text.length }),
        sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
        format: "csv",
        rows: 3,
        columns: [{ name: "id", type: "integer" }, { name: "name" }],
      },
    })
    expect(plan.data).toBeUndefined()
    expect(plan.requires).toContain("data.external-files")
    expect(engineRefusal(plan, "go")).toContain("data.external-files")
  }
})

test("a table too large for the plan stays a file by itself, a small one does not", () => {
  const large = compiled("users.csv", `id\n${Array.from({ length: 100_001 }, (_, index) => index).join("\n")}\n`)
  const { plan, dataPaths, folder } = Result.getOrThrow(large)
  expect(plan.dataFiles?.["users"]?.rows).toBe(100_001)
  expect(dataPaths?.["users"]).toEndWith("data/users.csv")
  expect(folder.externalData["users"]?.chosen).toBe(true)
  expect(planOf("users.csv", "id\n1\n").dataFiles).toBeUndefined()
  // Пять мегабайт за раз: запись на границе кусков чтения не рвётся.
  const wide = `id,note\n${Array.from({ length: 9_000 }, (_, index) => `${index},"${"я\n".repeat(200)}"`).join("\n")}\n`
  expect(planOf("users.csv", wide, "external: true").dataFiles?.["users"]?.rows).toBe(9_000)
})

test("a wrong row is named by its line and column", () => {
  const typed = "external: true, columns: {id: integer}"
  expect(refusalOf("users.csv", 'id,n\n1,"a\nb"\nx,c\n', typed)).toContain("data/users.csv:4, column id")
  expect(refusalOf("users.csv", 'id,n\n1,a"b\n', typed)).toContain("data/users.csv:2: a quote inside a value")
  expect(refusalOf("users.csv", "id,n\n1\n", typed)).toContain("1 values for 2 columns")
  expect(refusalOf("users.csv", 'id,n\n1,"a\n', typed)).toContain("a quoted value is not closed")
  expect(refusalOf("users.csv", new Uint8Array([105, 100, 10, 255]), typed)).toContain("not utf-8")
  expect(refusalOf("users.csv", `id\n${"x".repeat(70_000)}\n`, "external: true")).toContain("65536")
  expect(refusalOf("users.csv", "id\n", "external: true")).toContain("no rows")
  expect(refusalOf("users.csv", "id,password\n1,x\n", "external: true")).toContain("looks like a secret")
  expect(refusalOf("users.jsonl", '{"id":1}\n{"id":2\n', "external: true")).toContain("data/users.jsonl:2: is not JSON")
  expect(refusalOf("users.jsonl", '{"id":1}\n{"n":2}\n', "external: true")).toContain("optional: true")
  expect(refusalOf("users.csv.gz", "not gzip", "external: true")).toContain("is not gzip")
})

test("settings of a table inside the plan are refused", () => {
  expect(refusalOf("users.csv", "id\n1\n", "external: true, encoding: utf-16")).toContain("must be UTF-8")
  expect(refusalOf("users.csv", "id\n1\n", "external: true, rows: {to: 1}")).toContain("`rows`")
  expect(refusalOf("users.json", '[{"id":1}]', "external: true")).toContain(".jsonl")
  expect(refusalOf("users.csv.gz", gzipSync("id\n1\n"), "external: false")).toContain("external: false")
})

test("columns are known before the run", () => {
  expect(refusalOf("users.csv", "id\n1\n2\n", "external: true", "order: random, weight: w")).toContain("no column `w`")
  expect(refusalOf("users.csv", "name\n1\n", "external: true")).toContain("has no column `id`")
})

test("--data gives another file, and it is another scenario", () => {
  const other = join(root, "prod.csv.gz")
  writeFileSync(other, gzipSync("id\n1\n2\n"))
  const own = Result.getOrThrow(compiled("users.csv", "id\n1\n"))
  const given = Result.getOrThrow(compiled("users.csv", "id\n1\n", "", "order: once", { users: other }))
  expect(given.plan.dataFiles?.["users"]?.rows).toBe(2)
  expect(given.dataPaths).toEqual({ users: other })
  expect(given.folder.digest).not.toBe(own.folder.digest)
  writeFileSync(other, gzipSync("name\n1\n"))
  expect(refusalOf("users.csv", "id\n1\n", "", "order: once", { users: other })).toContain("has no column `id`")
})

test("the machine has the memory for the tables, and the whole of them in every part", () => {
  const plan = planOf("users.csv", "id\n1\n", "external: true")
  // Файл не больше 2 ГиБ, поэтому большой объём — из нескольких.
  const large = (gib: number, rows = 1) => {
    const file = { ...plan.dataFiles!["users"]!, compression: "gzip" as const, bytes: 1000, rows }
    const sizes = Array.from({ length: Math.ceil(gib / 2) }, (_, index) => Math.min(2, gib - index * 2))
    const dataFiles = Object.fromEntries(
      sizes.map((size, index) => [`t${index}`, { ...file, unpackedBytes: Math.floor(size * 2 ** 30) }]),
    )
    return { ...plan, dataFiles } as LoadPlan
  }
  const admitted = (gib: number, rows?: number) => admitPlan(large(gib, rows))
  const engine = (gib: number, rows?: number) => Result.getOrThrow(admitted(gib, rows)).engine
  expect([1, 2, 4].map((gib) => engineCpus(engine(gib)))).toEqual([1, 2, 4])
  // Номера строк — ещё 8 байтов на каждую: 1 ГиБ коротких строк не держит машина в 2 ГиБ.
  expect(engineCpus(engine(1, 50_000_000))).toBe(1)
  expect(engineCpus(engine(1.2, 50_000_000))).toBe(2)
  const over = admitted(6.5)
  expect(Result.isFailure(over) ? over.failure.code : "admitted").toBe("data_over_limit")
  // Своя машина может быть больше облачной: о ней судит движок.
  expect(Result.getOrUndefined(Result.flip(checkedPlan(large(6.5))))).toBeUndefined()
  const profile = { name: "p", rps: 1, durationSeconds: 60 } as Parameters<typeof profileCredits>[0]
  const one = { load: engine(4), drainS: 0, machines: 1 }
  expect(profileCredits(profile, 1, 0, 0, [0.5, 0.5], one)).toBe(8)
})
