import { describe, expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Result } from "effect"
import { readLoadFolder } from "../../folder.js"
import { importResult } from "../../import/limits.js"
import { parseReplacement, replacementLines } from "../../import/parametrize.js"
import { fieldsOf, get } from "../../import/limits.js"
import { importText, stepsOf } from "./helpers.js"

const COMMANDS = `curl 'https://shop.example.com/products/42?id=42&other=142'
curl https://shop.example.com/orders --json '{"id":42,"text":"42","long":"n42","email":"alice@example.com"}'
curl https://shop.example.com/v42/list -H 'Idempotency-Key: 5f0c9a52-6f0e-4a53-8f58-0e0c5b0f7a11'`
const replace = ["42=products.id", "alice@example.com=products.email"].map(parseReplacement)
const refusal = (run: () => unknown) => {
  const result = importResult(run)
  return Result.isFailure(result) ? result.failure : undefined
}

describe("--replace", () => {
  test("целые значения заменены, подстроки перечислены, тип листа сохранён", () => {
    const { document, checked, dir, report } = importText("curl", { "a.sh": COMMANDS }, { replace })
    expect(checked.problem).toBeUndefined()
    const [product, order, list] = stepsOf(document)
    expect((product!["parameters"] as unknown[]).map((item) => fieldsOf(item)["value"])).toEqual([
      "$inputs.products#/id",
      "$inputs.products#/id",
      "142",
      "*/*",
    ])
    expect(get(order, "requestBody", "payload")).toEqual({
      id: "$inputs.products#/id",
      text: "{$inputs.products#/id}",
      long: "n42",
      email: "$inputs.products#/email",
    })
    expect(String(list!["operationPath"])).toContain("~1v42~1list")
    expect(JSON.parse(readFileSync(join(dir, "data/products.json"), "utf8"))).toEqual([
      { id: 42, email: "alice@example.com" },
    ])
    expect(report.literals.filter(({ kind }) => kind === "constant").map(({ place }) => place)).toEqual([
      "query other",
      "json /long",
      "path segment 1",
    ])
    // Ключ идемпотентности обязан отличаться в каждой итерации.
    expect(get(document, "x-capacitylab-load", "inputs", "curl", "uuid")).toEqual({ kind: "uuid" })
  })
  test("ещё девять строк — check принимает", () => {
    const { dir } = importText("curl", { "a.sh": COMMANDS }, { replace })
    const rows = Array.from({ length: 10 }, (_, index) => ({ id: 42 + index, email: `u${index}@example.com` }))
    writeFileSync(join(dir, "data/products.json"), JSON.stringify(rows))
    expect(Result.isSuccess(readLoadFolder(dir))).toBe(true)
  })
  test("отказы не цитируют значение", () => {
    const missing = refusal(() =>
      importText("curl", { "a.sh": COMMANDS }, { replace: [parseReplacement("7777=a.b", 0)] }),
    )
    expect([missing!.code, missing!.message.includes("7777")]).toEqual(["replace_not_found", false])
    expect(refusal(() => parseReplacement("x=users.password", 0))!.code).toBe("secret_column")
    expect(refusal(() => parseReplacement("x", 0))!.code).toBe("replace_syntax")
    expect(replacementLines("# пары\na=t.c\r\n\nb=t.d\n")).toEqual(["a=t.c", "b=t.d"])
  })
})
