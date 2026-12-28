import { expect, test } from "bun:test"
import { jsonPointer, jsonPointerValue, pointerKey, pointerToken, selectJson } from "../contracts/index.js"

const document = { "a/b": { "m~n": [10, { id: "x" }] }, list: ["zero"], empty: "", nothing: null }
const select = (selector: string) => selectJson({ context: "$response.body", selector, type: "jsonpointer" }, document)

test("a JSON Pointer reads own keys and whole array indexes, with ~0 and ~1 unescaped", () => {
  for (const read of [(pointer: string) => jsonPointerValue(document, pointer), select]) {
    expect(read("")).toBe(document)
    expect(read("/a~1b/m~0n/1/id")).toBe("x")
    expect(read("/a~1b/m~0n/0")).toBe(10)
    expect(read("/empty")).toBe("")
    expect(read("/nothing")).toBeNull()
    // Names nothing: a missing key, an index past the end, a leading zero, `length`, an inherited key.
    for (const pointer of ["/missing", "/list/1", "/list/00", "/list/-", "/list/length", "/toString", "/empty/0"])
      expect(read(pointer)).toBeUndefined()
  }
})

test("a selector that is no JSON Pointer is a selection failure, not a lookup", () => {
  expect(() => select("list/0")).toThrow()
  expect(() => select("/a~2b")).toThrow()
})

test("a key and its reference token round-trip", () => {
  for (const key of ["plain", "a/b", "m~n", "~1", "~01", "/~/"]) expect(pointerKey(pointerToken(key))).toBe(key)
  expect(jsonPointer(["paths", "/tickets/{id}", 0])).toBe("/paths/~1tickets~1{id}/0")
})
