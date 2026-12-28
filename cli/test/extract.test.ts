// `extract`: откуда берётся ответ, какой выход получается из флагов и что печатается.
import { expect, test } from "bun:test"
import { Result } from "effect"
import { extractedLines, journalAnswer, outputOf, sourceOf } from "../extract.js"

const none = {
  context: undefined,
  type: undefined,
  selector: undefined,
  group: undefined,
  flags: undefined,
  take: undefined,
  namespaces: undefined,
  parse: undefined,
  match: undefined,
  transform: undefined,
}
const failure = <A>(result: Result.Result<A, string>) => (Result.isFailure(result) ? result.failure : "")

test("the source is a file, stdin or one request of a journal", () => {
  expect(sourceOf("pay.jsonl:7")).toEqual({ path: "pay.jsonl", seq: 7 })
  for (const path of ["-", "page.html", "C:\\page.html", "pay.jsonl", "page.html:7"])
    expect(sourceOf(path)).toEqual({ path, seq: undefined })
})

test("an answer of a journal: masked, cut or not kept", () => {
  const request = (seq: number, received?: object) =>
    JSON.stringify({ type: "request", seq, url: "http://localhost/a", status: 200, received })
  const journal = [
    JSON.stringify({ type: "journal", seq: 0 }),
    request(1, { headers: [["a", "b"]], body: { bytes: 2, text: "ok" } }),
    request(2, { headers: [], body: { bytes: 200_000, text: "x".repeat(65_536), truncated: true } }),
    request(3, { headers: [], body: { bytes: 9, omitted: "mode" } }),
    request(4),
  ].join("\n")
  const first = Result.getOrThrow(journalAnswer(journal, 1))
  expect(first).toMatchObject({ body: "ok", url: "http://localhost/a", status: 200, headers: [["a", "b"]] })
  expect(first.notes).toHaveLength(1)
  expect(Result.getOrThrow(journalAnswer(journal, 2)).notes[1]).toContain("first 64 KiB of 200000 bytes")
  expect(failure(journalAnswer(journal, 3))).toContain("--debug full")
  expect(failure(journalAnswer(journal, 4))).toContain("got no answer")
  expect(failure(journalAnswer(journal, 9))).toContain("no request with seq 9")
})

test("flags make the output a step would have", () => {
  const regex = { ...none, type: "regex", selector: "(a)", group: "1", match: "2", transform: "trim, lower" }
  expect(Result.getOrThrow(outputOf(regex))).toEqual({
    context: "$response.body",
    type: "regex",
    selector: "(a)",
    group: 1,
    match: 2,
    transform: ["trim", "lower"],
  })
  const json = outputOf({
    ...none,
    type: "jsonpath",
    selector: "$.a",
    match: '{"sample":3}',
    transform: '[{"join":","}]',
  })
  expect(Result.getOrThrow(json)).toMatchObject({ match: { sample: 3 }, transform: [{ join: "," }] })
  expect(Result.getOrThrow(outputOf({ ...none, context: "$statusCode" }))).toEqual({
    context: "$statusCode",
    type: "value",
  })
  expect(failure(outputOf({ ...none, type: "regex" }))).toContain("needs --selector")
  expect(failure(outputOf({ ...none, selector: "a" }))).toContain("needs --type")
  expect(Result.isFailure(outputOf({ ...none, type: "jsonpath", selector: "$.a", match: "middle" }))).toBe(true)
})

test("control characters of the target stay visible", () => {
  const matches = [{ at: 3, type: "string", value: "\u001b[2J\u009b\u202e" }]
  const lines = extractedLines({ found: true, count: 2, picked: 0, type: "string", value: "\u001b[2J", matches }, true)
  expect(lines).toEqual([
    "matches: 2, taken: 0 (from 0)",
    "type: string",
    'value: "\\u001b[2J"',
    '  0 at byte 3: string "\\u001b[2J\\u009b\\u202e"',
    "  … the first 1 of 2",
  ])
  expect(extractedLines({ found: false, reason: "not_found" }, false)).toEqual(["not found"])
})
