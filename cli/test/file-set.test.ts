// Набор файлов по маске: таблица, digest и место столбца `content`.
import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"

const root = mkdtempSync(join(tmpdir(), "capacitylab-file-set-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const FILE = '{target: "/0/file", value: "$inputs.photo#/content"}'
function folder(
  files: readonly string[],
  more: Readonly<{ mask?: string; replacements?: string; parameters?: string }> = {},
) {
  const dir = mkdtempSync(join(root, "load-"))
  mkdirSync(join(dir, "data/photos"), { recursive: true })
  for (const name of files) writeFileSync(join(dir, "data/photos", name), `bytes of ${name}`)
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi: {kind: "none"}\nsecrets: []\ndata: {photos: {files: "${more.mask ?? "data/photos/*.jpg"}"}}\n---\nx\n`,
  )
  writeFileSync(
    join(dir, "shop.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: shop, version: "1"}
sourceDescriptions: [{name: shop, url: ./a.yaml, type: openapi}]
workflows:
  - workflowId: buy
    summary: buy
    inputs: {type: object, properties: {photo: {}}}
    steps:
      - stepId: send
        operationPath: "{$sourceDescriptions.shop.url}#/paths/~1photos/post"
        successCriteria: [{condition: "$statusCode == 200"}]
        parameters: [${more.parameters ?? ""}]
        requestBody:
          contentType: multipart/form-data
          payload: [{name: photo, file: photos-1}, {name: title, value: x}]
          replacements: [${more.replacements ?? FILE}]
x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model: {kind: open, nominalRate: 2}
  mix: {buy: 1}
  objective: {kind: none}
  units: {buy: {one: order, many: orders}}
  inputs: {buy: {photo: {kind: row, data: photos, order: once}}}
  correlation: {loadRunIdHeader: x-capacitylab-load-run-id, profile: capacitylab_target_telemetry, traceContext: w3c}
`,
  )
  return dir
}
const read = (dir: string) => {
  const result = readLoadFolder(dir)
  return Result.isFailure(result) ? formatLoadFolderRefusal(result.failure) : result.success
}
const good = (dir: string) => {
  const result = read(dir)
  if (typeof result === "string") throw new Error(result)
  return result
}

const hundred = Array.from({ length: 100 }, (_, index) => `p${String(index).padStart(3, "0")}.jpg`)

test("сто файлов — таблица и файлы плана", () => {
  const spec = compileExecutionSpec(good(folder(hundred.toReversed())), { target: "https://shop.example.com" })
  if (Result.isFailure(spec)) throw new Error(spec.failure)
  const { data, files } = spec.success.plan
  expect(data?.["photos"]).toHaveLength(100)
  expect(data?.["photos"]?.[7]).toEqual({ name: "p007.jpg", size: 17, type: "image/jpeg", content: "photos-8" })
  expect(Buffer.from(files!["photos-8"]!.content, "base64").toString()).toBe("bytes of p007.jpg")
})

test("digest: порядок записи не важен, имя файла важно", () => {
  const dir = folder(["b.jpg", "a.jpg"])
  const { digest } = good(dir)
  expect(good(folder(["a.jpg", "b.jpg"])).digest).toBe(digest)
  renameSync(join(dir, "data/photos/b.jpg"), join(dir, "data/photos/c.jpg"))
  expect(good(dir).digest).not.toBe(digest)
})

test("отказы", () => {
  expect(read(folder(["a.jpg"], { mask: "data/photos/*.png" }))).toContain("No file matches data/photos/*.png")
  expect(read(folder(["a.jpg"], { mask: "data/../*.png" }))).toContain("LOAD/README.md")
  expect(read(folder(["a.jpg", "b.png"]))).toContain("b.png")
  expect(read(folder(["a.jpg"], { replacements: '{target: "/1/value", value: "$inputs.photo#/content"}' }))).toContain(
    "is a whole file",
  )
  expect(read(folder(["a.jpg"], { parameters: '{name: X-A, in: header, value: "$inputs.photo#/content"}' }))).toContain(
    "is a whole file",
  )
  good(folder(["a.jpg"], { parameters: '{name: X-A, in: header, value: "$inputs.photo#/name"}' }))
})
