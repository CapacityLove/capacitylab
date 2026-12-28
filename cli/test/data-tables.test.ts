// Таблицы LOAD/data с полями: разделитель, кодировка, типы, вложенный JSON, просмотр — и прежние таблицы без изменений.
import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { previewLines, tablePreviews } from "../data-preview.js"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"

const root = mkdtempSync(join(tmpdir(), "capacitylab-tables-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function read(
  file: string,
  content: string | Uint8Array,
  entry: string,
  value = "$inputs.r#/id",
  input = "order: sequential",
) {
  const dir = mkdtempSync(join(root, "load-"))
  mkdirSync(join(dir, "data"))
  writeFileSync(join(dir, "data", file), content)
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi: {kind: "none"}\nsecrets: []\ndata: {t: ${entry}}\n---\nx\n`,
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
  model: {kind: open, nominalRate: 2}
  mix: {buy: 1}
  objective: {kind: none}
  units: {buy: {one: order, many: orders}}
  inputs: {buy: {r: {kind: row, data: t, ${input}}}}
  correlation: {loadRunIdHeader: x-capacitylab-load-run-id, profile: capacitylab_target_telemetry, traceContext: w3c}
`,
  )
  return readLoadFolder(dir)
}
const folder = (...args: Parameters<typeof read>) =>
  Result.getOrThrowWith(read(...args), (refusal) => new Error(formatLoadFolderRefusal(refusal)))
const refusal = (...args: Parameters<typeof read>) => {
  const result = read(...args)
  return Result.isFailure(result) ? formatLoadFolderRefusal(result.failure) : "accepted"
}
const planOf = (parsed: ReturnType<typeof folder>) =>
  Result.getOrThrow(compileExecutionSpec(parsed, { target: "https://shop.example.com", rps: 1, durationSeconds: 10 }))
    .plan

/** Cyrillic of windows-1251: А–я are 0xC0–0xFF. */
const cp1251 = (text: string) =>
  Uint8Array.from([...text], (character) => {
    const code = character.codePointAt(0)!
    return code >= 0x410 && code <= 0x44f ? code - 0x350 : code
  })
const utf16 = (text: string) => new Uint8Array([0xff, 0xfe, ...Buffer.from(text, "utf16le")])
const COLUMNS = "columns: {id: string, price: number, active: boolean, tags: json}"
const rows = Array.from({ length: 100 }, (_, i) => ({
  id: String(i).padStart(5, "0"),
  city: i % 2 === 0 ? "Казань" : "Омск",
  price: i + 0.5,
  active: i % 3 === 0,
  tags: ["a", i],
}))

test("один набор в windows-1251, utf-16 и JSONL даёт одинаковые data", () => {
  const csv = `id;city;price;active;tags\n${rows.map((row) => `${row.id};${row.city};${row.price};${row.active};"${JSON.stringify(row.tags).replaceAll('"', '""')}"`).join("\r\n")}\n`
  const plans = [
    planOf(folder("o.csv", cp1251(csv), `{path: data/o.csv, delimiter: ";", encoding: windows-1251, ${COLUMNS}}`)),
    planOf(folder("o.csv", utf16(csv), `{path: data/o.csv, delimiter: ";", encoding: utf-16, ${COLUMNS}}`)),
    planOf(folder("o.jsonl", rows.map((row) => JSON.stringify(row)).join("\n"), "data/o.jsonl")),
  ]
  for (const plan of plans) {
    expect(plan.data).toEqual({ t: rows })
    expect(plan.requires).toEqual(["data.json-rows"])
  }
})

test("ошибка называет строку файла и столбец", () => {
  const entry = "{path: data/o.csv, columns: {price: number}}"
  expect(refusal("o.csv", 'id,note,price\n1,"a\nb\nc",2\n2,x,"10,5"\n', entry)).toContain(
    'data/o.csv:5, column price: "10,5" is not a number',
  )
  expect(refusal("o.csv", "id,price\n1,\n", entry)).toContain("data/o.csv:2, column price: is empty")
  expect(refusal("o.csv", "id,price\n1,9007199254740993\n", "{path: data/o.csv, columns: {price: integer}}")).toContain(
    "keep the column a string",
  )
  expect(refusal("o.json", '[\n  {"id": "1"},\n  {"id": "2", "note": "x"}\n]', "{path: data/o.json}")).toContain(
    "data/o.json:2, column note: is missing here",
  )
  expect(refusal("o.csv", cp1251("id\nОмск\n"), "{path: data/o.csv, skipBlank: true}")).toContain("is not utf-8 text")
  // Прежний разбор тоже называет строку файла.
  expect(refusal("o.csv", 'id,note\n1,"a\nb"\n2\n', "data/o.csv")).toContain("row 2 (line 4 of the file)")
})

test("пустые ячейки, лишние строки, без заголовка, выбор строк", () => {
  const table = folder(
    "o.csv",
    "1|'a|b'|\n\n2|c|7\n3|d|8\n",
    `{path: data/o.csv, delimiter: "|", quote: "'", header: false, columnNames: [id, note, n], skipBlank: true, rows: {to: 2}, columns: {n: {type: integer, nullable: true}}}`,
  )
  expect(table.parsedData["t"]).toEqual([
    { id: "1", note: "a|b", n: null },
    { id: "2", note: "c", n: 7 },
  ])
  expect(refusal("o.csv", "1\n", "{path: data/o.csv, header: false}")).toContain("needs `columnNames`")
  expect(refusal("o.json", "[]", '{path: data/o.json, delimiter: ";"}')).toContain("is for CSV only")
})

test("вложенное значение читается указателем, прежняя таблица не требует ничего", () => {
  const carts =
    '{"address":{"city":"Omsk"},"items":[1,{"sku":"a"}]}\n{"address":{"city":"Perm"},"items":[],"note":"x"}\n'
  const entry = "{path: data/c.jsonl, columns: {note: {optional: true}}}"
  expect(planOf(folder("c.jsonl", carts, entry, "$inputs.r#/address/city")).requires).toEqual(["data.json-rows"])
  expect(refusal("c.jsonl", carts, entry, "$inputs.r#/items")).toBe("accepted")
  expect(refusal("c.jsonl", carts, entry, "$inputs.r#/address/zip")).toContain("has a value at `zip`")
  expect(refusal("c.jsonl", '{"id":{"password":"x"}}\n', "data/c.jsonl")).toContain("looks like a secret")
  expect(planOf(folder("o.csv", "id\n00017\n", "data/o.csv"))).not.toHaveProperty("requires")
})

test("check --data: типы, разные значения, маска почты", () => {
  const parsed = folder(
    "o.csv",
    "id,email,price\n00017,a@shop.com,7\n00018,b@shop.com,7.5\n",
    "{path: data/o.csv, columns: {price: number}}",
    "$inputs.r#/id",
    "order: once",
  )
  const lines = (show: boolean) => previewLines(tablePreviews(parsed, [planOf(parsed)], show))
  expect(lines(false)).toEqual([
    "t  2 rows, 3 columns",
    "  buy.r (order: once): 2 rows, the plan needs 10. The run ends after about 2s",
    '  id     string  2 distinct  "00017", "00018"',
    "  email  string  2 distinct  *** (looks personal; --show-values prints it)",
    "  price  number  2 distinct  7, 7.5",
  ])
  expect(lines(true)[3]).toContain('"a@shop.com"')
})
