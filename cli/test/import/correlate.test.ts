// Корреляция (6.14): запись магазина, где каждое значение сеанса пришло из ответа.
import { describe, expect, test } from "bun:test"
import { capabilityTable } from "../../import/capabilities.js"
import { correlate, parseRules } from "../../import/correlate.js"
import { NO_FORMAT_OPTIONS } from "../../import/format.js"
import { formats } from "../../import/formats.js"
import { get } from "../../import/limits.js"
import { runImport, type ImportOptions, type Imported } from "../../import/pipeline.js"
import { parse } from "yaml"
import { literal } from "../../import/model.js"
import { Reporter } from "../../import/report.js"
import { plan, request, requestStepsOf, sourceFile } from "./helpers.js"

type Exchange = Readonly<{
  method?: string
  url: string
  headers?: Readonly<Record<string, string>>
  form?: Readonly<Record<string, string>>
  json?: unknown
  status?: number
  answer?: unknown
  type?: string
  answerHeaders?: Readonly<Record<string, string>>
  noBody?: true
}>
const SHOP = "https://shop.example.com"
const pairsOf = (record: Readonly<Record<string, string>>) =>
  Object.entries(record).map(([name, value]) => ({ name, value }))
const har = (exchanges: readonly Exchange[]) =>
  JSON.stringify({
    log: {
      version: "1.2",
      creator: { name: "WebInspector", version: "537.36" },
      entries: exchanges.map((one, index) => ({
        startedDateTime: new Date(Date.UTC(2026, 0, 1) + index * 100).toISOString(),
        time: 20,
        request: {
          method: one.method ?? (one.form === undefined && one.json === undefined ? "GET" : "POST"),
          url: `${SHOP}${one.url}`,
          headers: pairsOf(one.headers ?? {}),
          queryString: [],
          cookies: [],
          ...(one.form === undefined
            ? {}
            : {
                postData: {
                  mimeType: "application/x-www-form-urlencoded",
                  text: new URLSearchParams(one.form).toString(),
                },
              }),
          ...(one.json === undefined
            ? {}
            : { postData: { mimeType: "application/json", text: JSON.stringify(one.json) } }),
        },
        response: {
          status: one.status ?? 200,
          headers: pairsOf(one.answerHeaders ?? {}),
          content: {
            mimeType: one.type ?? (typeof one.answer === "string" ? "text/html" : "application/json"),
            ...(one.noBody
              ? {}
              : { text: typeof one.answer === "string" ? one.answer : JSON.stringify(one.answer ?? {}) }),
          },
        },
      })),
    },
  })
const importHar = (exchanges: readonly Exchange[], correlation: ImportOptions["correlation"] = {}): Imported =>
  runImport([{ file: sourceFile("shop.har", har(exchanges)), format: "har", neighbours: { read: () => undefined } }], {
    formats,
    table: capabilityTable,
    format: NO_FORMAT_OPTIONS,
    filter: { hosts: [], include: [], exclude: [], withStatic: false },
    keepUserAgent: false,
    replacements: [],
    correlation,
  })
const second = (exchanges: readonly Exchange[]): ImportOptions["correlation"] => ({
  pair: { file: sourceFile("second.har", har(exchanges)), format: "har", neighbours: { read: () => undefined } },
})
const documentOf = ({ files }: Imported) => parse(String(files["scenario.arazzo.yaml"])) as unknown
const parameter = (step: unknown, name: string) =>
  (get(step, "parameters") as { name: string; value: unknown }[]).find((item) => item.name === name)?.value

/** Одна сессия: `n` меняет все её значения. */
const session = (n: string) => {
  const csrf = `csrf-${n}`
  const token = `t0ken${n}Zx81Qm55Lp07Rw`
  const state = `st4te/${n}+x`
  const order = `0b6f7c1e-3d55-4c0a-9f3e-aaaaaaaaa${n}`
  const other = `1b6f7c1e-3d55-4c0a-9f3e-bbbbbbbbb${n}`
  const view = `/wEPDwUKLTk2Nz${n}==`
  const secrets = [csrf, token, state, order, other, view]
  const exchanges: readonly Exchange[] = [
    {
      url: "/login",
      answer: `<html><!-- <input name="csrf" value="old-value"> --><form><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="__VIEWSTATE" value="${view}"></form></html>`,
    },
    {
      url: "/login",
      form: { csrf, __VIEWSTATE: view, user: "anna-petrova-2026", page: "2" },
      status: 302,
      answerHeaders: { Location: `/oauth/callback?state=${encodeURIComponent(state)}&page=2` },
    },
    { url: `/oauth/callback?state=${encodeURIComponent(state)}`, answer: { token, user: "anna-petrova-2026", id: 42 } },
    {
      url: "/api/orders?page=2&since=2026-01-01",
      headers: { authorization: `Bearer ${token}` },
      answer: {
        orders: [
          { id: order, total: 42 },
          { id: other, total: 1 },
        ],
        ok: true,
      },
    },
    { url: `/api/orders/${order}`, headers: { authorization: `Bearer ${token}` }, answer: { id: order } },
    {
      url: "/api/pay",
      headers: { authorization: `Bearer ${token}` },
      json: { order, count: 42, confirm: true, user: "anna-petrova-2026" },
      answer: { ok: true },
    },
  ]
  return { exchanges, secrets }
}

describe("import --correlate", () => {
  test("every value of a session becomes an output of its step, and no value is in the report", () => {
    const { exchanges, secrets } = session("111")
    const imported = importHar(exchanges)
    const found = imported.report.correlations
    expect(
      found.map(({ from, to, confidence }) => [from.selector, to.map(({ place }) => place).join(), confidence]),
    ).toEqual([
      ["//input[@name='csrf']/@value", "form csrf", "sure"],
      ["//input[@name='__VIEWSTATE']/@value", "form __VIEWSTATE", "sure"],
      ["Location ?state", "query state", "sure"],
      ["/token", "header authorization,header authorization,header authorization", "sure"],
      ["$.orders[*].id, a random one", "path segment 3,json /order", "sure"],
    ])
    expect(imported.report.secrets).toEqual([])
    const [, login, callback, , order, pay] = requestStepsOf(documentOf(imported))
    expect(get(login, "requestBody", "payload", 0, "value")).toMatch(/^\$steps\.\w+\.outputs\.csrf$/u)
    expect(get(login, "outputs")).toEqual({
      state: { context: "$response.header.Location", transform: [{ url: { param: "state" } }] },
    })
    expect(parameter(callback, "state")).toMatch(/^\$steps\.post_login\.outputs\.state$/u)
    expect(parameter(order, "authorization")).toMatch(/^Bearer \{\$steps\.\w+\.outputs\.token\}$/u)
    expect(get(pay, "requestBody", "payload", "order")).toBe("{$steps.get_api_orders.outputs.id}")
    expect(get(pay, "requestBody", "payload", "user")).toBe("anna-petrova-2026")
    const everything = JSON.stringify([imported.report, imported.files])
    for (const value of secrets) expect(everything).not.toContain(value)
  })

  test("small numbers, words, dates and reflected input are not links", () => {
    const { report } = importHar([
      { url: "/a?q=winter-jackets-sale", answer: { q: "winter-jackets-sale", page: 2, n: 1, m: 42, ok: true } },
      { url: "/b?page=2&n=1&m=42&ok=true&q=winter-jackets-sale", answer: { day: "2026-01-01", n: 1234 } },
      { url: "/c?day=2026-01-01&n=1234", answer: {} },
    ])
    expect(report.correlations).toEqual([])
  })

  test("a short value and one from two places are questions: the step keeps its value", () => {
    const cart = "crt_9f8e7d6c5b4a3f2e"
    const imported = importHar([
      { url: "/api/cart", answer: { id: cart, self: { id: cart }, shelf: "A7-331" } },
      { url: `/api/check?cart=${cart}&shelf=A7-331`, answer: {} },
    ])
    expect(imported.report.correlations.map(({ confidence, from }) => [confidence, from.selector])).toEqual([
      ["ask", "/id"],
      ["ask", "/shelf"],
    ])
    expect(imported.report.items.filter(({ code }) => code === "correlation_unsure").map(({ ask }) => ask)).toEqual([
      true,
      true,
    ])
    expect(parameter(requestStepsOf(documentOf(imported))[1], "shelf")).toBe("A7-331")
    expect(JSON.stringify([imported.report.items, imported.report.correlations])).not.toContain("A7-331")
  })

  test("a rule wins over a guess; --no-correlate leaves the values as they are", () => {
    const exchanges: readonly Exchange[] = [
      { url: "/api/cart", answer: { shelf: "A7-331", items: [{ id: "x" }] } },
      { url: "/api/shelves/A7-331/items", answer: {} },
    ]
    const rules = parseRules(
      "- {name: shelf, from: {step: get_api_cart, pointer: /shelf}, to: {path: '/api/shelves/{id}/items'}}",
      "rules.yaml",
    )
    const imported = importHar(exchanges, { rules })
    expect(imported.report.correlations).toMatchObject([{ name: "shelf", confidence: "sure" }])
    expect(JSON.stringify(documentOf(imported))).toContain("$steps.get_api_cart.outputs.shelf")
    expect(importHar(exchanges, { off: true }).report.correlations).toEqual([])
    const page = '<form><input type="hidden" name="csrf" value="Zk39"></form>'
    const css = parseRules(
      `- {name: csrf, from: {css: 'input[type="hidden"][name="csrf"]'}, to: {field: csrf}}`,
      "rules.yaml",
    )
    const form = importHar(
      [
        { url: "/login", answer: page },
        { url: "/enter", form: { csrf: "Zk39" }, answer: {} },
      ],
      {
        rules: css,
      },
    )
    expect(form.report.correlations).toMatchObject([{ name: "csrf", confidence: "sure" }])
    const unused = importHar(exchanges, { rules: parseRules("- {name: a, from: {header: x-a}, to: {query: a}}", "r") })
    expect(unused.report.items.map(({ code }) => code)).toContain("correlation_rule_unused")
    for (const wrong of [
      "{}",
      "- {name: a, from: {}, to: {query: a}}",
      "- {name: a, from: {css: 'a > b'}, to: {query: a}}",
    ])
      expect(() => parseRules(wrong, "r")).toThrow()
  })

  test("--pair: equal in both is a constant, different and from an answer is a link, the rest is a question", () => {
    const run = (shelf: string, trace: string): readonly Exchange[] => [
      { url: "/api/cart", answer: { shelf, warehouse: "wh-eu-central-0001" } },
      { url: `/api/check?shelf=${shelf}&warehouse=wh-eu-central-0001&trace=${trace}`, answer: {} },
    ]
    const { report } = importHar(run("A7-331", "1767225600123"), second(run("B2-114", "1767229999999")))
    expect(report.correlations.map(({ from, confidence }) => [from.selector, confidence])).toEqual([["/shelf", "sure"]])
    expect(report.items.filter(({ code }) => code === "value_differs")).toMatchObject([
      { element: "query trace", ask: true, action: expect.stringContaining("unix_ms") },
    ])
  })

  test("what stands in the way is said: no body, an answer over 4096 bytes", () => {
    const long = `v${"Ab3".repeat(1500)}`
    const { report } = importHar([
      { url: "/start", answer: `<input name="__VIEWSTATE" value="${long}">` },
      { url: "/session", noBody: true },
      { url: "/post", form: { __VIEWSTATE: long, key: "Zq81Lm55Tp07Rw93Xy20" }, answer: {} },
    ])
    expect(report.correlations).toMatchObject([{ needs: "data.output-size" }])
    expect(report.items.map(({ code }) => code)).toEqual(
      expect.arrayContaining(["correlation_too_long", "response_body_missing"]),
    )
    expect(report.unsourced).toEqual([{ place: "form key", steps: 1 }])
  })

  test("a script variable, an encoded value and a cookie echoed in a header", () => {
    const { report, files } = importHar([
      {
        url: "/app",
        answer: `<script>window.cfg = {"apiKey":"k3y-90817263544536271"}; let x = 1</script>`,
        answerHeaders: { "Set-Cookie": "XSRF-TOKEN=ab%2Bcd%3D; Path=/" },
      },
      {
        url: "/api/me",
        headers: { "x-key": "k3y-90817263544536271", "x-xsrf-token": "ab+cd=" },
        answer: {},
      },
    ])
    expect(report.correlations.map(({ from }) => from.selector)).toEqual(["script apiKey", "cookie XSRF-TOKEN"])
    expect(String(files["scenario.arazzo.yaml"])).toContain("url_decode")
  })

  test("5000 requests with 15 MB of answers take under 10 seconds", () => {
    const token = "Zq81Lm55Tp07Rw93Xy20"
    const recording = plan(
      Array.from({ length: 5000 }, (_, index) =>
        request({
          path: literal(`/api/items/${index}`),
          query: [{ name: "ref", value: literal(`r${index}-${index * 7919}abcdef`) }],
          headers: index === 0 ? [] : [{ name: "authorization", value: literal(`Bearer ${token}`) }],
          recorded: {
            status: 200,
            mimeType: "application/json",
            headers: [],
            body: JSON.stringify({
              ...(index === 0 ? { token } : {}),
              list: Array.from({ length: 100 }, (__, at) => ({ id: `${index}-${at}-abcdef`, name: `item ${at}` })),
            }),
          },
        }),
      ),
    )
    const started = performance.now()
    const { links } = correlate(recording, { rules: [], stepOf: () => undefined, fixed: new Set() }, new Reporter())
    expect(links.map(({ confidence, to }) => [confidence, to.length])).toEqual([["sure", 4999]])
    expect(performance.now() - started).toBeLessThan(10_000)
  }, 60_000)
})
