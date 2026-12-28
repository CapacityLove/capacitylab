import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { journalHtml } from "../debug-html"
import { compareResponses, ignoreRules, readResponses, responsesOf, saveRefusal, saveResponses } from "../snapshot"

const line = (record: object) => JSON.stringify(record)
const journalOf = (...texts: readonly string[]) =>
  [
    line({ type: "journal", run_id: "r", started_at: "now" }),
    line({ type: "iteration_start", iter: 1, workflow: "buy" }),
    ...texts.map((text) =>
      line({
        type: "request",
        iter: 1,
        step: "cart",
        method: "GET",
        url: "https://a.test/?q=<b>",
        status: 200,
        timing: { total: 1 },
        outcome: "ok",
        received: { headers: [["x", "<i>"]], body: { bytes: text.length, text } },
      }),
    ),
  ].join("\n")
const rules = (pointers: readonly string[] = [], texts: readonly string[] = []) =>
  Result.getOrThrow(ignoreRules(pointers, texts))
const differ = (before: string, now: string, ignore = rules()) =>
  compareResponses(responsesOf(journalOf(before)), responsesOf(journalOf(now)), ignore)

describe("--html", () => {
  test("markup of the target stays text", () => {
    const page = journalHtml(journalOf(`<script>alert(1)</script>"><script>alert(2)</script>`))
    expect(page).not.toContain("<script")
    expect(page).not.toMatch(/(?:src|href)="https?:/u)
    expect(page).toContain("iframe sandbox title")
    expect(page).not.toContain("<b>&#62;")
    expect(page).toContain("script-src 'none'")
  })
})

describe("--compare", () => {
  const before = JSON.stringify({ items: [{ price: 10, updatedAt: "a" }], id: 1 })
  test("an ignored date gives no difference, a price gives one with its pointer", () => {
    const later = JSON.stringify({ id: 1, items: [{ updatedAt: "b", price: 10 }] })
    expect(differ(before, later, rules(["/items/*/updatedAt"]))).toEqual([])
    expect(differ(before, later)).toEqual(['buy.cart /items/0/updatedAt: "a" → "b"'])
    expect(differ(before, before.replace("10", "12"))).toEqual(["buy.cart /items/0/price: 10 → 12"])
  })
  test("lists keep their order, text goes by lines", () => {
    expect(differ("[1,2]", "[2,1]")).toHaveLength(2)
    expect(differ("a\nid 7", "a\nid 8")).toEqual(['buy.cart line 2: "id 7" → "id 8"'])
    expect(differ("a\nid 7", "a\nid 8", rules([], ["id \\d"]))).toEqual([])
    expect(Result.isFailure(ignoreRules(["items"], []))).toBe(true)
    expect(Result.isFailure(ignoreRules([], ["("]))).toBe(true)
  })
  test("the folder is private, is not written over and reads back", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "save-")), "before")
    const responses = responsesOf(journalOf(before, "plain", "[redacted:12]"))
    expect(responses[2]!.text).toBe("[redacted]")
    expect(saveRefusal(dir)).toBeUndefined()
    saveResponses(dir, responses)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(saveRefusal(dir)).toContain("not empty")
    expect(compareResponses(Result.getOrThrow(readResponses(dir)), responses, rules())).toEqual([])
    expect(compareResponses(responses, responses.slice(0, 2), rules())).toEqual(["buy.cart (3): no response now"])
    rmSync(dir, { recursive: true })
  })
})
