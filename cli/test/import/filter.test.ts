import { describe, expect, test } from "bun:test"
import { filterRequests, pathMask } from "../../import/filter.js"
import { literal } from "../../import/model.js"
import { request } from "./helpers.js"

const recorded = (host: string, path: string, mimeType: string) =>
  request({ server: `https://${host}`, path: literal(path), recorded: { status: 200, mimeType, headers: [] } })
const recording = { hosts: [], include: [], exclude: [], withStatic: false, recording: true }

const entries = [
  ...Array.from({ length: 100 }, (_, index) => recorded("www.shop.co.uk", `/p/${index}`, "text/html; charset=utf-8")),
  ...Array.from({ length: 9 }, (_, index) => recorded("api.shop.co.uk", `/v1/${index}`, "application/json")),
  recorded("api.shop.co.uk", "/api/report.png", "application/json"),
  ...Array.from({ length: 60 }, (_, index) => recorded("www.shop.co.uk", `/i/${index}`, "image/webp")),
  ...Array.from({ length: 30 }, (_, index) => recorded("stats.vendor.co.uk", `/hit/${index}`, "application/json")),
]

describe("отбор записи", () => {
  test("свой домен целиком, картинки и чужая аналитика ушли", () => {
    const { keep, rows } = filterRequests(entries, recording)
    const kept = entries.filter(keep)
    expect(kept).toHaveLength(110)
    expect(kept.some(({ path }) => JSON.stringify(path).includes("report.png"))).toBe(true)
    expect(rows).toEqual([
      { host: "www.shop.co.uk", requests: 160, decision: "kept" },
      { host: "stats.vendor.co.uk", requests: 30, decision: "third_party" },
      { host: "api.shop.co.uk", requests: 10, decision: "kept" },
    ])
  })
  test("порядок записей решения не меняет", () => {
    expect(filterRequests(entries.toReversed(), recording).rows).toEqual(filterRequests(entries, recording).rows)
  })
  test("--host заменяет выбор, маски — по пути", () => {
    const only = filterRequests(entries, { ...recording, hosts: ["stats.vendor.co.uk"], exclude: ["/hit/1*"] })
    expect(entries.filter(only.keep)).toHaveLength(19)
    expect(() => filterRequests(entries, { ...recording, hosts: ["none.example"] })).toThrow(
      "No request goes to none.example",
    )
  })
  test("больше восьми хостов — список по убыванию", () => {
    const many = Array.from({ length: 9 }, (_, index) => recorded(`h${index}.shop.com`, "/", "text/html"))
    expect(() => filterRequests(many, recording)).toThrow("h0.shop.com 1, h1.shop.com 1")
  })
  test("маска", () => {
    expect(pathMask("/a/*").test("/a/b")).toBe(true)
    expect(pathMask("/a/*").test("/a/b/c")).toBe(false)
    expect(pathMask("/a/**").test("/a/b/c")).toBe(true)
    expect(pathMask("/a.b").test("/a-b")).toBe(false)
  })
})
