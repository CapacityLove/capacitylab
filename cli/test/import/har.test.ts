import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fieldsOf, get, importResult, listOf } from "../../import/limits.js"
import { codes, importText, snapshot, type SourceOptions, requestStepsOf, stepsOf } from "./helpers.js"

const DIR = join(import.meta.dir, "samples/har")
const sample = (name: string) => readFileSync(join(DIR, `${name}.har`), "utf8")
const har = (text: string, options: SourceOptions = {}) => importText("har", { "buy.har": text }, options)
const REST = [
  "get_catalog",
  "get_api_products",
  "cart",
  "get_api_products_id",
  "post_api_login",
  "get_orders",
  "get_api_orders",
  "post_api_orders",
  "post_cart",
  "get_old",
  "get_api_none",
]
const pausesOf = (steps: readonly unknown[]) =>
  steps.flatMap((step) => {
    const pause = fieldsOf(get(step, "x-capacitylab-client", "pause"))
    return Object.entries(pause).map(([place, text]) => `${String(fieldsOf(step)["stepId"])} ${place} ${String(text)}`)
  })
const entry = (at: string, time: number | null, method: string, url: string, request = {}, response = {}) => ({
  startedDateTime: at,
  time,
  request: { method, url, headers: [], ...request },
  response: { status: 200, headers: [], content: { mimeType: "application/json" }, ...response },
})
const recording = (...entries: unknown[]) => JSON.stringify({ log: { entries } })

describe("HAR", () => {
  for (const [name, socket] of [
    ["chrome", true],
    ["firefox", false],
    ["safari", false],
    ["charles", false],
    ["fiddler", false],
    ["proxyman", false],
    ["mitmproxy", false],
  ] as const)
    test(`наречие ${name}`, () => {
      const { document, checked, report, dir, items } = har(sample(name))
      expect(checked.problem).toBeUndefined()
      expect(requestStepsOf(document).map(({ stepId }) => stepId)).toEqual([
        ...REST,
        ...(socket ? ["ws_live"] : []),
        "post_avatar",
      ])
      expect(report.secrets.map((secret) => secret.name)).toEqual(["SHOP_PASSWORD"])
      expect(
        report.correlations.map(({ from, to, confidence }) => [from, to.map(({ place }) => place), confidence]),
      ).toEqual([[{ step: "post_api_login", selector: "/token" }, Array(3).fill("header authorization"), "sure"]])
      expect(codes(items)).toContain("changed/recorded_error")
      expect(codes(items)).toContain("changed/pause_shortened")
      expect(codes(items).includes("lost/websocket_frames_missing")).toBe(socket)
      expect(pausesOf(requestStepsOf(document))).toEqual([
        // Firefox пишет `time: null`: запрос перед паузой без длительности.
        name === "firefox" ? "post_api_login before 1640ms-2460ms" : "post_api_login before 1600ms-2400ms",
        // Страница записи — группа, и пауза перед ней стоит после прошлого шага.
        ["chrome", "firefox", "safari"].includes(name) ? "post_api_login after 24s-30s" : "get_orders before 24s-30s",
        "post_api_orders before 1632ms-2448ms",
      ])
      for (const text of Object.values(snapshot(dir)))
        for (const secret of ["Tea-Pot-4411", "eyJhbGci", "9f2c1ab07de84c5512"]) expect(text).not.toContain(secret)
    })

  test("порядок записей в файле не важен", () => {
    const parsed = JSON.parse(sample("chrome"))
    parsed.log.entries.reverse()
    const straight = har(sample("chrome"))
    const mixed = har(JSON.stringify(parsed))
    expect(mixed.document).toEqual(straight.document)
  })

  test("форма из params, --pauses, --split-page, --collapse-repeats", () => {
    const form = entry("2025-01-01T00:00:00", null, "POST", "https://a.example.com/q", {
      postData: { mimeType: "application/x-www-form-urlencoded", text: "", params: [{ name: "q", value: "a b" }] },
    })
    const { document } = har(recording(form))
    expect(get(requestStepsOf(document)[0], "requestBody")).toEqual({
      contentType: "application/x-www-form-urlencoded",
      payload: [{ name: "q", value: "a b" }],
    })
    const poll = [0, 2, 4].map((second) =>
      entry(`2025-01-01T00:00:0${second}Z`, 100, "GET", "https://a.example.com/orders/42"),
    )
    expect(requestStepsOf(har(recording(...poll)).document)).toHaveLength(3)
    const collapsed = har(recording(...poll), { collapseRepeats: true })
    expect(requestStepsOf(collapsed.document)).toHaveLength(1)
    expect(pausesOf(requestStepsOf(har(recording(...poll), { pauses: "none" }).document))).toEqual([])
    const fixed = har(recording(...poll), { pauses: { minMs: 1000, maxMs: 2000 } })
    expect(pausesOf(requestStepsOf(fixed.document))).toEqual([
      "get_orders_id_2 before 1s-2s",
      "get_orders_id_3 before 1s-2s",
    ])
    const split = har(sample("firefox"), { splitPage: true })
    expect(listOf(get(split.document, "workflows")).map((flow) => fieldsOf(flow)["summary"])).toEqual([
      "Каталог",
      "Мои заказы",
    ])
  })

  test("--parallel и --collapse-redirects", () => {
    const at = (ms: number) => new Date(Date.UTC(2025, 0, 1) + ms).toISOString()
    const site = "https://a.example.com"
    const moved = (location: string) => ({ status: 302, headers: [{ name: "Location", value: location }] })
    const text = recording(
      entry(at(0), 100, "POST", `${site}/login`, {}, moved("/home?tab=1")),
      entry(at(110), 100, "GET", `${site}/home?tab=1`, {}, moved("https://a.example.com/catalog")),
      entry(at(220), 100, "GET", `${site}/catalog`),
      entry(at(5000), 300, "GET", `${site}/a`),
      entry(at(5010), 300, "GET", `${site}/b`),
    )
    const written = har(text, { parallel: true, collapseRedirects: true })
    expect(written.checked.problem).toBeUndefined()
    const [login, together] = stepsOf(written.document)
    expect(login).toMatchObject({
      stepId: "post_login",
      successCriteria: [{ condition: "$statusCode == 200" }],
      "x-capacitylab-load": { redirects: { max: 5 } },
    })
    expect(get(together, "x-capacitylab-load", "steps")).toMatchObject([
      { stepId: "get_a" },
      { stepId: "get_b", dependsOn: [] },
    ])
    expect(requestStepsOf(written.document)).toHaveLength(3)
    expect(codes(written.items)).not.toContain("changed/parallel_serialized")
    expect(requestStepsOf(har(text).document)).toHaveLength(5)
  })

  test("вход вырезан из записи", () => {
    const { items } = har(
      recording(entry("2025-01-01T00:00:00Z", 1, "GET", "https://a.example.com/me", {}, { status: 401 })),
    )
    expect(codes(items)).toContain("changed/credentials_stripped")
  })

  test("не HAR — отказ", () => {
    const result = importResult(() => har('{"log":{}}'))
    expect(result._tag).toBe("Failure")
  })
})
