// `correlate` (6.14): связи готовой папки по двум журналам; значения в журнале уже замаскированы.
import { expect, test } from "bun:test"
import { parse } from "yaml"
import { answersOf, relink, unreadSecrets, withLinks } from "../../import/relink.js"

const DOCUMENT = `workflows:
  - workflowId: buy
    steps:
      - {stepId: page, operationPath: "x"}
      - stepId: login # вход
        operationPath: "x"
        requestBody:
          contentType: application/x-www-form-urlencoded
          payload: [{name: csrf, value: $inputs.csrf}, {name: password, value: $inputs.password}]
      - stepId: callback
        operationPath: "x"
        parameters: [{name: state, in: query, value: $inputs.state}]
        x-capacitylab-load: {disabled: the secret STATE stands in the query string}
      - stepId: orders
        operationPath: "x"
        parameters:
          - {name: Authorization, in: header, value: "Bearer {$inputs.token}"}
          - {name: page, in: query, value: "2"}
          - {name: shop, in: query, value: shop-eu-central-0001}
          - {name: shelf, in: query, value: A7-331}
x-capacitylab-load:
  inputs:
    buy:
      csrf: {kind: secret, name: CSRF}
      password: {kind: secret, name: PASSWORD}
      state: {kind: secret, name: STATE}
      token: {kind: secret, name: TOKEN}
`
const journal = (n: string) =>
  [
    { type: "journal", schema: "capacitylab.debug-journal/1" },
    { type: "iteration_start", iter: 1, workflow: "buy", role: "load" },
    ...[
      ["page", "text/html", `<input name="csrf" value="0f1e2d3c4b5a6978${n}">`, []],
      ["login", "", undefined, [["Location", `/callback?state=s7a7e-5a6978${n}&page=${n}`]]],
      [
        "callback",
        "application/json",
        `{"access_token":"[redacted:40]","shop":"shop-eu-central-0001","shelf":"B${n}-114"}`,
        [],
      ],
    ].map(([step, type, text, headers]) => ({
      type: "request",
      iter: 1,
      step,
      received: {
        headers: [["Content-Type", type], ...(headers as string[][])],
        body: { bytes: 1, ...(text === undefined ? {} : { text }) },
      },
    })),
    { type: "end", records: 5, dropped: 0 },
  ]
    .map((line) => JSON.stringify(line))
    .join("\n")

test("what the answers renew becomes a link; a constant, a short value and a password do not", () => {
  const document: unknown = parse(DOCUMENT)
  const links = relink(document, [answersOf(journal("11")), answersOf(journal("22"))])
  expect(links.map(({ from, to, confidence }) => [`${from.step} ${from.selector}`, to[0]!.place, confidence])).toEqual([
    ["page //input[@name='csrf']/@value", "form csrf", "sure"],
    ["login Location ?state", "query state", "sure"],
    ["callback /access_token", "header Authorization", "sure"],
    ["login Location ?page", "query page", "ask"],
    ["callback /shelf", "query shelf", "ask"],
  ])
  const text = withLinks(DOCUMENT, links)
  expect(text).toContain("# вход")
  const [page, login, callback, orders] = parse(text).workflows[0].steps
  expect(page.outputs.csrf.selector).toBe("//input[@name='csrf']/@value")
  expect(login.requestBody.payload).toEqual([
    { name: "csrf", value: "$steps.page.outputs.csrf" },
    { name: "password", value: "$inputs.password" },
  ])
  // Секрета в адресе не осталось: причина выключения ушла.
  expect(callback).toEqual({
    stepId: "callback",
    operationPath: "x",
    parameters: [{ name: "state", in: "query", value: "$steps.login.outputs.state" }],
    outputs: { access_token: "$response.body#/access_token" },
  })
  expect(orders.parameters.map(({ value }: { value: string }) => value)).toEqual([
    "Bearer {$steps.callback.outputs.access_token}",
    "2",
    "shop-eu-central-0001",
    "A7-331",
  ])
  expect(unreadSecrets(parse(text))).toEqual(["CSRF", "STATE", "TOKEN"])
  expect(
    relink(parse(text), [answersOf(journal("11")), answersOf(journal("22"))]).map(({ confidence }) => confidence),
  ).toEqual(["ask", "ask"])
})

test("the same field name alone is a question when the folder sends another text", () => {
  const document: unknown = parse(DOCUMENT.replace("A7-331", "shelf-eu-central-0001"))
  const answers = (n: string) => answersOf(journal(n).replace(`B${n}-114`, `shelf-7c1e-0a${n}-114d`))
  const links = relink(document, [answers("11"), answers("22")])
  expect(links.find(({ from }) => from.selector === "/shelf")?.confidence).toBe("ask")
})
