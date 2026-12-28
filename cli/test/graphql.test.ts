// Шаг GraphQL: тело, имя операции, `requires` и отказы `check` с местом.
import { createHash } from "node:crypto"
import { expect, test } from "bun:test"
import { requirementsOf } from "../../shared/requirements.js"
import { planOf, refusalOf } from "./protocols.test.js"

const target = "{$sourceDescriptions.target.url}"
const README = `---
capacitylab: "load-folder/1"
application: "client.example.com"
arazzo: "scenario.arazzo.yaml"
openapi: {kind: "none"}
secrets: []
data: {cart: "data/cart.graphql"}
---
t
`
const step = (graphql: object, more: object = {}) => ({
  stepId: "cart",
  operationPath: `${target}#/paths/~1graphql/post`,
  successCriteria: [{ condition: "$statusCode == 200" }],
  "x-capacitylab-load": { graphql },
  ...more,
})
const files = (text: string) => ({ "README.md": README, "data/cart.graphql": text })
const CART = `query Cart($id: ID!, $first: Int = 3) {
  cart(id: $id) { ...Items }
}
mutation Add($id: ID!) { add(id: $id) { id } }
fragment Items on Cart { items(first: $first) { sku } }
`

test("тело GraphQL из файла и из текста", () => {
  const plan = planOf([step({ document: "cart", operation: "Cart", variables: { id: "a" } })], files(CART))
  const [operation] = plan.operations
  expect(operation).toMatchObject({
    name: "query Cart",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: { kind: "json", value: { query: CART, operationName: "Cart", variables: { id: "a" } } },
    graphql: { errors: "any_error" },
  })
  expect([...requirementsOf(plan).keys()].toSorted()).toEqual(["rpc.graphql-errors", "rpc.graphql-request"])
  const twice = planOf([
    step({ document: "query Me { me }" }),
    { ...step({ document: "query Me { me }" }), stepId: "again" },
  ])
  expect(twice.operations.map(({ name }) => name)).toEqual(["query Me", "query Me (again)"])
  const own = planOf([step({ document: "{ me { id } }", errors: "no_data" }, { description: "who" })])
  expect(own.operations[0]).toMatchObject({
    name: "who",
    body: { value: { query: "{ me { id } }" } },
    graphql: { errors: "no_data" },
  })
})

test("отказы check называют место", () => {
  const file = (graphql: object, text = CART) => refusalOf([step({ document: "cart", ...graphql })], files(text))
  const typo = file({}, "query Cart {\n  cart(id: 1 { id }\n}")
  expect(typo).toContain('"pointer":"/LOAD/data/cart.graphql"')
  expect(typo).toContain("2:14: Syntax Error")
  expect(file({})).toContain("several operations: name one in `operation`: Cart, Add")
  expect(file({ operation: "Card" })).toContain('No operation \\"Card\\"')
  expect(file({ operation: "Cart" })).toContain("needs the variable $id")
  expect(file({ operation: "Cart", variables: { id: "a", ip: 1 } })).toContain("/graphql/variables/ip")
  expect(file({}, "{ a(x: $b) ...No }")).toContain("1:8: Variable $b is not declared")
  expect(file({}, "{ a ...No }")).toContain('1:5: No fragment \\"No\\"')
  expect(file({}, "subscription S { a }")).toContain("put it in graphql.subscriptions of a GET step")
  expect(refusalOf([step({ document: "basket" })])).toContain('No data entry \\"basket\\"')
  expect(refusalOf([step({ document: "{ a }", mode: 1 })])).toContain("/graphql")
  const body = { contentType: "application/json", payload: {} }
  expect(refusalOf([step({ document: "{ a }" }, { requestBody: body })])).toContain("/steps/0/requestBody")
  const missing = { id: "$steps.nope.outputs.id" }
  expect(file({ operation: "Cart", variables: missing })).toContain("/graphql/variables/id")
})

test("хеш вместо текста и запрос в адресе", () => {
  const document = "query Me($id: ID) { me(id: $id) }"
  const persistedQuery = { version: 1, sha256Hash: createHash("sha256").update(document).digest("hex") }
  const get = { operationPath: `${target}#/paths/~1graphql/get` }
  const automatic = planOf([step({ document, persisted: "automatic", method: "GET", variables: { id: "a" } }, get)])
  expect(automatic.operations[0]).toMatchObject({
    method: "GET",
    headers: { "Apollo-Require-Preflight": "true" },
    body: { value: { query: document, extensions: { persistedQuery } } },
    graphql: { errors: "any_error", persisted: "automatic" },
  })
  expect([...requirementsOf(automatic).keys()]).toEqual(expect.arrayContaining(["rpc.graphql-apq", "rpc.graphql-get"]))
  const only = planOf([step({ document, persisted: "only" })])
  expect(only.operations[0]!.body!.value).toEqual({ operationName: "Me", extensions: { persistedQuery } })
  expect(only.operations[0]!.graphql).toEqual({ errors: "any_error" })
  expect([...requirementsOf(only).keys()]).not.toContain("rpc.graphql-apq")
  expect(refusalOf([step({ document: "mutation A { a }", method: "GET" }, get)])).toContain("mutation is never sent")
  expect(refusalOf([step({ document, method: "GET" })])).toContain("graphql.method is GET, but the step calls POST")
  expect(refusalOf([step({ document }, get)])).toContain("add `method: GET`")
  const long = `query Long { ${"a ".repeat(4000)}}`
  expect(refusalOf([step({ document: long, method: "GET" }, get)])).toContain("persisted: only")
  expect(planOf([step({ document: long, method: "GET", persisted: "only" }, get)]).operations).toHaveLength(1)
})

const watch = (graphql: object, load: object = {}, more: object = {}) => ({
  stepId: "watch",
  operationPath: `${target}#/paths/~1graphql/get`,
  "x-capacitylab-load": { graphql, ...load },
  ...more,
})
const ORDER = "subscription OrderChanged($id: ID!) { orderChanged(id: $id) { status } }"

test("подписки раскладываются в сообщения сокета", () => {
  const plan = planOf([
    watch({
      connectionParams: { token: "t" },
      subscriptions: [
        {
          document: ORDER,
          variables: { id: "7" },
          events: 3,
          checks: [{ pointer: "/data/orderChanged/status", in: ["PAID"] }],
          capture: { status: "/data/orderChanged/status" },
        },
        { document: "subscription { tick }", timeout: "5s" },
      ],
    }),
  ])
  const [operation] = plan.operations
  expect(operation?.name).toBe("subscription OrderChanged, subscription {tick}")
  const start = (id: string, query: string, more = {}) => ({ type: "subscribe", id, payload: { query, ...more } })
  expect(operation?.body?.value).toEqual([
    { type: "connection_init", payload: { token: "t" } },
    start("1", ORDER, { variables: { id: "7" }, operationName: "OrderChanged" }),
    start("2", "subscription { tick }"),
    null,
    { type: "complete", id: "1" },
    { type: "complete", id: "2" },
  ])
  const event = (id: string) => [
    { pointer: "/type", equals: "next" },
    { pointer: "/id", equals: id },
  ]
  const stops = (id: string) => [{ pointer: "/type", equals: "complete" }, event(id)[1]]
  expect(plan.workflows[0]?.program.steps[0]?.websocket).toMatchObject({
    subprotocol: "graphql-transport-ws",
    strictSubprotocol: true,
    error: [
      { pointer: "/type", equals: "error" },
      { pointer: "/payload/errors", length: { min: 1 } },
    ],
    capture: [{ when: event("1"), set: { status: "/payload/data/orderChanged/status" } }],
    messages: [
      { reply: { pointer: "/type", equals: "connection_ack" }, name: "ack", timeoutMs: 10_000 },
      {},
      {},
      {
        collect: [
          {
            match: event("1"),
            count: 3,
            timeoutMs: 30_000,
            first: "order_changed_first",
            next: "order_changed_next",
            checks: [{ pointer: "/payload/data/orderChanged/status", in: ["PAID"] }],
            stops: stops("1"),
          },
          { match: event("2"), count: 1, timeoutMs: 5_000, first: "s2_first", next: "s2_next", stops: stops("2") },
        ],
      },
      {},
      {},
    ],
  })
  expect([...requirementsOf(plan).keys()]).toContain("websocket.graphql-subscriptions")
})

test("подписка между шагами: use ждёт её событий по тому же id", () => {
  const plan = planOf([
    watch(
      { protocol: "graphql-ws", errors: "ignore", subscriptions: [{ document: ORDER, variables: { id: "7" } }] },
      { session: { open: "live" } },
    ),
    {
      ...watch(
        { subscriptions: [{ document: ORDER, variables: { id: "7" }, events: 2 }] },
        { session: { use: "live" } },
      ),
      stepId: "changed",
    },
    {
      stepId: "bye",
      operationPath: `${target}#/paths/~1graphql/get`,
      successCriteria: [{ condition: "$statusCode == 101" }],
      "x-capacitylab-load": { session: { close: "live" } },
    },
  ])
  const [open, use] = plan.workflows[0]?.program.steps ?? []
  expect(open?.websocket?.messages).toHaveLength(2)
  expect(open?.websocket?.error).toEqual([
    { pointer: "/type", equals: "error" },
    { pointer: "/type", equals: "connection_error" },
  ])
  expect(use?.websocket).toEqual({
    messages: [
      {
        collect: [
          {
            match: [
              { pointer: "/type", equals: "data" },
              { pointer: "/id", equals: "1" },
            ],
            count: 2,
            timeoutMs: 30_000,
            next: "order_changed_next",
            stops: [
              { pointer: "/type", equals: "complete" },
              { pointer: "/id", equals: "1" },
            ],
          },
        ],
      },
    ],
  })
})

const between = (first: object, second: object, load: object = {}) => [
  watch({ subscriptions: [first] }, { session: { open: "live" } }),
  { ...watch({ subscriptions: [second] }, { session: { use: "live" } }), stepId: "changed", ...load },
  {
    stepId: "bye",
    operationPath: `${target}#/paths/~1graphql/get`,
    successCriteria: [{ condition: "$statusCode == 101" }],
    "x-capacitylab-load": { session: { close: "live" } },
  },
]
const order = (id: string, more: object = {}) => ({ document: ORDER, variables: { id }, ...more })

test("то же имя с другими переменными или текстом — отказ, а не чужие события", () => {
  const variables = refusalOf(between(order("1"), order("2")))
  expect(variables).toContain("/steps/1/x-capacitylab-load/graphql/subscriptions/0/variables")
  expect(variables).toContain("give the operation another name")
  const text = refusalOf(between(order("1"), order("1", { document: ORDER.replace("status", "total") })))
  expect(text).toContain("/subscriptions/0/document")
})

test("новая подписка в use сначала отпускает свой номер: повтор шага не рвёт сессию", () => {
  const plan = planOf(
    between(
      order("1"),
      { document: "subscription { tick }", events: 1 },
      { onFailure: [{ name: "again", type: "retry", retryLimit: 2, retryAfter: 0 }] },
    ),
  )
  const second = plan.operations.find(({ name }) => name === "subscription {tick}")
  expect(second?.body?.value).toEqual([
    { type: "complete", id: "2" },
    { type: "subscribe", id: "2", payload: { query: "subscription { tick }" } },
    null,
  ])
})

test("проверки без ожидания событий — отказ", () => {
  const checks = [{ pointer: "/data/orderChanged/status", in: ["PAID"] }]
  const refused = refusalOf(between(order("1", { checks }), order("1")))
  expect(refused).toContain("/steps/0/x-capacitylab-load/graphql/subscriptions/0/checks")
  expect(refused).toContain("would never run")
  expect(refusalOf([watch({ subscriptions: [order("1", { events: 0, checks })] })])).toContain("would never run")
  expect(planOf(between(order("1"), order("1", { checks }))).operations.length).toBeGreaterThan(1)
})

test("имена операций и отказы подписок", () => {
  const two = refusalOf([
    step({ document: "query GetCart { cart }" }),
    { ...step({ document: "query GetCart { cart { id } }" }), stepId: "again" },
  ])
  expect(two).toContain("/steps/1/x-capacitylab-load/graphql/document")
  expect(two).toContain("/steps/0/x-capacitylab-load/graphql/document")
  const long = `query ${"Long".repeat(30)} { a }`
  expect(planOf([step({ document: long })]).operations[0]?.name).toMatch(/^query (?:Long){16}L-[0-9a-f]{8}$/u)
  const subscribe = (one: object, more: object = {}) => refusalOf([watch({ subscriptions: [one] }, {}, more)])
  expect(subscribe({ document: "query A { a }" })).toContain("A query is a request, not a subscription")
  expect(subscribe({ document: ORDER })).toContain("/graphql/subscriptions/0/variables")
  expect(subscribe({ document: ORDER, variables: { id: "$steps.nope.outputs.id" } })).toContain(
    "/graphql/subscriptions/0/variables/id",
  )
  expect(subscribe({ document: "subscription { a }" }, { "x-capacitylab-websocket": { messages: [] } })).toContain(
    "writes messages itself",
  )
  expect(
    refusalOf([watch({ subscriptions: [{ document: "subscription { a }" }, { document: "subscription { a }" }] })]),
  ).toContain("subscribed twice")
})
