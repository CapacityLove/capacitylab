// Протоколы LOAD/ этапа 4: форма плана, `requires` и отказы `check` с местом.
import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Result } from "effect"
import { engineLoadOf } from "../../shared/engine-load.js"
import { requirementsOf } from "../../shared/requirements.js"
import { readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"

const root = mkdtempSync(join(tmpdir(), "capacitylab-protocols-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const target = "{$sourceDescriptions.target.url}"
const README = `---
capacitylab: "load-folder/1"
application: "client.example.com"
arazzo: "scenario.arazzo.yaml"
openapi: {kind: "none"}
secrets: []
---
t
`
const socket = (session: object, extra: object = {}) => ({
  stepId: "chat",
  operationPath: `${target}#/paths/~1ws/get`,
  successCriteria: [{ condition: "$statusCode == 101" }],
  "x-capacitylab-websocket": { messages: [{ send: "hi" }], ...session },
  ...extra,
})

/** Папка LOAD/ с одним сценарием из этих шагов; `files` — ещё файлы папки. */
export function load(
  steps: readonly object[],
  files: Readonly<Record<string, string>> = {},
  workload: object = {},
  workflow: object = {},
) {
  const dir = mkdtempSync(join(root, "load-"))
  const arazzo = {
    arazzo: "1.1.0",
    info: { title: "t", version: "1" },
    sourceDescriptions: [{ name: "target", url: "https://client.example.com", type: "openapi" }],
    workflows: [{ workflowId: "w", summary: "w", steps, ...workflow }],
    "x-capacitylab-load": {
      schema: "capacitylab.workload-arazzo/1",
      model: { kind: "open", nominalRate: 1 },
      mix: { w: 1 },
      objective: { kind: "none" },
      units: { w: { one: "pass", many: "passes" } },
      correlation: {
        profile: "capacitylab_target_telemetry",
        traceContext: "w3c",
        loadRunIdHeader: "x-capacitylab-load-run-id",
      },
      ...workload,
    },
  }
  const all = { "scenario.arazzo.yaml": JSON.stringify(arazzo), "README.md": README, ...files }
  for (const [name, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  return Result.flatMap(readLoadFolder(dir), (folder) =>
    compileExecutionSpec(folder, { target: "https://client.example.com", smoke: true }),
  )
}
export const planOf = (...args: Parameters<typeof load>) => {
  const result = load(...args)
  if (Result.isFailure(result)) throw new Error(JSON.stringify(result.failure))
  return result.success.plan
}
export const refusalOf = (...args: Parameters<typeof load>) => {
  const result = load(...args)
  return Result.isFailure(result) ? JSON.stringify(result.failure) : "принято"
}

test("sendQueue: байты в плане и requires; без поля план прежний; границы", () => {
  const plan = planOf([socket({ sendQueue: "1MiB" })])
  expect(plan.workflows[0]!.program.steps[0]!.websocket!.sendQueueBytes).toBe(1_048_576)
  expect([...requirementsOf(plan).keys()]).toEqual(["websocket.send-backpressure"])
  expect(requirementsOf(planOf([socket({})])).size).toBe(0)
  for (const bad of ["63KiB", "17MiB", "fast"])
    expect(refusalOf([socket({ sendQueue: bad })])).toContain("sendQueue is 64KiB…16MiB")
})

const CART = {
  "README.md": README.replace("secrets: []", 'secrets: []\ndata: {shop: "data/proto/shop/v1/cart.proto"}'),
  "data/proto/shop/v1/cart.proto":
    'syntax = "proto3"; package shop.v1; import "shop/v1/money.proto"; message Item { string sku = 1; int32 quantity = 2; } message Add { repeated Item items = 1; map<string, int32> marks = 2; Money total = 3; int64 big = 4; } message Reply { string cart_id = 1; map<string, Money> prices = 2; }',
  "data/proto/shop/v1/money.proto":
    'syntax = "proto3"; package shop.v1; import "google/protobuf/timestamp.proto"; message Money { int64 units = 1; google.protobuf.Timestamp at = 2; } message Unused { int32 a = 1; }',
}
const cart = (send: object, more: object = {}) =>
  socket({
    codec: { protobuf: { schema: "shop", send: "shop.v1.Add", receive: "shop.v1.Reply" } },
    messages: [{ send, ...more }],
  })

test("схема protobuf: 64 шага — одно описание в плане, только достижимое", () => {
  const send = {
    items: [{ sku: "a", quantity: 1 }],
    marks: { a: 1 },
    total: { units: "7", at: "2026-01-02T03:04:05Z" },
  }
  const reply = { reply: { pointer: "/prices/eur/units", equals: "7" } }
  const plan = planOf(
    Array.from({ length: 64 }, (_, index) => ({ ...cart(send, reply), stepId: `s${index}` })),
    CART,
  )
  expect(Object.keys(plan.protobuf!["shop"]!.messages).toSorted()).toEqual([
    "shop.v1.Add",
    "shop.v1.Add.MarksEntry",
    "shop.v1.Item",
    "shop.v1.Money",
    "shop.v1.Reply",
    "shop.v1.Reply.PricesEntry",
  ])
  expect(plan.workflows[0]!.program.steps[63]!.websocket!.codec).toEqual({
    protobuf: { schema: "shop", send: "shop.v1.Add", receive: "shop.v1.Reply" },
  })
  expect([...requirementsOf(plan).keys()].toSorted()).toEqual(["rpc.proto-schemas", "websocket.protobuf"])
})

test("схема protobuf: значение не по полю называет путь", () => {
  const cases: ReadonlyArray<readonly [send: object, at: string, why: string]> = [
    [
      { items: [{}, { quantity: 3_000_000_000 }] },
      "send/items/1/quantity",
      "quantity takes int32, 3000000000 is out of range",
    ],
    [{ marks: { a: "x" } }, "send/marks/a", "marks is int32"],
    [{ marks: [1] }, "send/marks", "marks is a map"],
    [{ total: { at: "yesterday" } }, "send/total/at", "at is google.protobuf.Timestamp"],
    [{ big: 2 ** 60 }, "send/big", "write it as a string"],
  ]
  for (const [send, at, why] of cases) {
    const refusal = refusalOf([cart(send)], CART)
    expect(refusal).toContain(at)
    expect(refusal).toContain(why)
  }
  const match = { reply: { pointer: "/prices/eur/cents", equals: 1 } }
  expect(refusalOf([cart({}, match)], CART)).toContain("shop.v1.Money has no field cents")
})

const twirp = (payload: unknown, protobuf: object | undefined, more: object = {}) => ({
  stepId: "add",
  operationPath: `${target}#/paths/~1twirp~1shop.v1.Cart~1Add/post`,
  requestBody: { contentType: "application/protobuf", payload },
  successCriteria: [{ condition: "$statusCode == 200" }],
  ...(protobuf === undefined ? {} : { "x-capacitylab-load": { protobuf } }),
  ...more,
})
const ADD = { schema: "shop", request: "shop.v1.Add", response: "shop.v1.Reply" }

test("protobuf по HTTP: тело JSON и ссылка на схему в плане", () => {
  const outputs = { outputs: { cart: "$response.body#/cart_id", eur: "$response.body#/prices/eur/units" } }
  const plan = planOf([twirp({ items: [{ sku: "a", quantity: 1 }] }, ADD, outputs)], CART)
  expect(plan.workflows[0]!.program.steps[0]!.protobuf).toEqual(ADD)
  expect(plan.operations[0]!.body).toEqual({ kind: "json", value: { items: [{ sku: "a", quantity: 1 }] } })
  expect(Object.keys(plan.protobuf!["shop"]!.messages)).toContain("shop.v1.Reply.PricesEntry")
  expect([...requirementsOf(plan).keys()].toSorted()).toEqual(["rpc.proto-schemas", "rpc.protobuf-http"])
})

test("protobuf по HTTP: отказы check с местом", () => {
  const cases: ReadonlyArray<readonly [step: object, why: string]> = [
    [twirp({}, undefined), "needs x-capacitylab-load.protobuf"],
    [twirp({ items: [{ quantity: 3e9 }] }, ADD), "requestBody/payload/items/0/quantity"],
    [twirp({}, { ...ADD, request: "shop.v1.Nobody" }), "shop.v1.Nobody is not a message"],
    [twirp({}, { ...ADD, schema: "nobody" }), "add nobody:"],
    [twirp({}, ADD, { outputs: { a: "$response.body#/cents" } }), "shop.v1.Reply has no field cents"],
    [twirp("raw", ADD), "request needs a requestBody"],
    [twirp({}, { schema: "shop" }), "name request, response or both"],
  ]
  for (const [step, why] of cases) expect(refusalOf([step], CART)).toContain(why)
})

const RPC = {
  ...CART,
  "data/proto/shop/v1/cart.proto":
    CART["data/proto/shop/v1/cart.proto"] +
    " service Cart { rpc AddItem(Add) returns (Reply); rpc Watch(Add) returns (stream Reply); rpc Load(stream Add) returns (Reply); rpc Talk(stream Add) returns (stream Reply); }",
}
const rpc = (grpc: object, more: object = {}, method = "AddItem") => ({
  stepId: "add",
  operationPath: `${target}#/paths/~1shop.v1.Cart~1${method}/post`,
  requestBody: { contentType: "application/grpc", payload: { items: [{ sku: "a", quantity: 1 }] } },
  successCriteria: [],
  "x-capacitylab-load": { grpc: { schema: "shop", ...grpc } },
  ...more,
})

test("gRPC: метод и сообщения — из описания сервиса, статус HTTP не пишут", () => {
  const refusals = [{ id: "sold_out", codes: ["FAILED_PRECONDITION" as const] }]
  const more = {
    successCriteria: [{ condition: "$response.trailer.x-shard != null" }],
    outputs: { cart: "$response.body#/cart_id", why: "$response.grpc.details#/0/reason" },
  }
  const plan = planOf([rpc({ deadline: "2s", ok: ["OK", "ALREADY_EXISTS"], refusals }, more)], RPC)
  expect(plan.workflows[0]!.program.steps[0]!.grpc).toEqual({
    schema: "shop",
    kind: "unary",
    request: "shop.v1.Add",
    response: "shop.v1.Reply",
    deadlineMs: 2000,
    ok: ["OK", "ALREADY_EXISTS"],
    refusals,
  })
  expect(plan.operations[0]!.expectedStatuses).toEqual([200])
  expect([...requirementsOf(plan).keys()].toSorted()).toEqual([
    "check.grpc",
    "rpc.grpc-deadline",
    "rpc.grpc-metadata",
    "rpc.grpc-status",
    "rpc.grpc-unary",
    "rpc.proto-schemas",
  ])
})

test("gRPC: отказы check с местом", () => {
  const cases: ReadonlyArray<readonly [step: object, why: string]> = [
    [rpc({}, {}, "AddItm"), "shop.v1.Cart has no method AddItm; it has AddItem"],
    [rpc({ hold: "1s" }), "hold belongs to a streaming method"],
    [
      rpc({}, { operationPath: `${target}#/paths/~1shop.v1.Basket~1Add/post` }),
      "is not a service of the schema (shop.v1.Cart)",
    ],
    [rpc({}, { operationPath: `${target}#/paths/~1cart/post` }), "/package.Service/Method"],
    [rpc({}, { successCriteria: [{ condition: "$statusCode == 200" }] }), "name the expected codes in `grpc.ok`"],
    [rpc({ schema: "nobody" }), "add nobody:"],
    [rpc({ deadline: "11m" }), "deadline is 1ms"],
    [rpc({ refusals: [{ id: "a", codes: ["OK"] }] }), "OK is both in ok and in refusals"],
    [rpc({ maxReceive: "65MiB" }), "a message limit is 1KiB"],
    [
      rpc({}, { parameters: [{ name: "grpc-timeout", in: "header", value: "1S" }] }),
      "The call writes `grpc-timeout` itself",
    ],
    [rpc({}, { parameters: [{ name: "x-a-bin", in: "header", value: "??" }] }), "write base64"],
    [rpc({}, { "x-capacitylab-load": {} }), "needs x-capacitylab-load.grpc"],
    [
      rpc({}, { requestBody: { contentType: "application/grpc", payload: { items: [{ quantity: 3e9 }] } } }),
      "payload/items/0/quantity",
    ],
    [rpc({}, { outputs: { a: "$response.body#/cents" } }), "shop.v1.Reply has no field cents"],
  ]
  for (const [step, why] of cases) expect(refusalOf([step], RPC)).toContain(why)
})

const talk = (grpc: object, more: object = {}, method = "Talk") => {
  const { requestBody: _, ...step } = rpc(grpc, more, method)
  return step
}
const add = (sku: string) => ({ items: [{ sku, quantity: 1 }] })

test("gRPC: потоки в плане — серверный с одним сообщением, двусторонний со списком", () => {
  const watch = rpc(
    {
      deadline: "60s",
      hold: "30s",
      expect: [{ pointer: "/cart_id", equals: "a" }],
      capture: [{ set: { cart: "/cart_id" } }],
      messageTime: { from: "start" },
    },
    { outputs: { cart: "$session.cart" } },
    "Watch",
  )
  const plan = planOf([watch], RPC)
  expect(plan.workflows[0]!.program.steps[0]!.grpc).toEqual({
    schema: "shop",
    kind: "server",
    request: "shop.v1.Add",
    response: "shop.v1.Reply",
    deadlineMs: 60_000,
    holdMs: 30_000,
    expect: [{ pointer: "/cart_id", equals: "a" }],
    capture: [{ set: { cart: "/cart_id" } }],
    messageTime: "start",
  })
  expect([...requirementsOf(plan).keys()]).toContain("rpc.grpc-server-stream")
  const reply = { pointer: "/cart_id", equals: "a" }
  const messages = [
    { send: add("a"), reply, name: "join", timeout: "5s" },
    { hold: "10s" },
    { expect: reply },
    { halfClose: true },
  ]
  const both = planOf([talk({ messages, answer: [{ when: reply, send: add("b") }], sendQueue: "64KiB" })], RPC)
  expect(both.operations[0]!.body).toEqual({ kind: "json", value: [add("a"), null, null, null] })
  expect(both.workflows[0]!.program.steps[0]!.grpc).toMatchObject({
    kind: "bidi",
    deadlineMs: 35_000,
    messages: [
      { reply, name: "join", timeoutMs: 5000 },
      { holdMs: 10_000 },
      { expect: reply, timeoutMs: 10_000 },
      { halfClose: true },
    ],
    answers: [{ when: reply, value: add("b") }],
    sendQueueBytes: 65_536,
  })
  expect([...requirementsOf(both).keys()]).toEqual(
    expect.arrayContaining(["metrics.grpc", "rpc.grpc-client-bidi-stream"]),
  )
  const repeated = [{ repeat: { count: 10_000, messages: [{ send: add("$repeat.index") }] } }, { hold: "1s-2s" }]
  const long = planOf([talk({ messages: repeated })], RPC)
  expect(long.workflows[0]!.program.steps[0]!.grpc!.messages).toEqual([
    { repeatStart: { count: 10_000 } },
    { value: add("$repeat.index"), timeoutMs: 10_000 },
    { repeatEnd: true },
    { holdMs: 1000, holdMaxMs: 2000 },
  ])
  expect([...requirementsOf(long).keys()]).toContain("websocket.script-control")
})

test("gRPC: отказы потоков с номером элемента", () => {
  const send = { send: add("a") }
  const cases: ReadonlyArray<readonly [step: object, at: string, why: string]> = [
    [talk({ messages: [send, { halfClose: true }, send] }), "messages/2", "nothing is sent after halfClose"],
    [talk({ messages: [{ halfClose: true }, { halfClose: true }] }), "messages/1", "after halfClose"],
    [talk({ messages: [send, { cancel: true }, { hold: "1s" }] }), "messages/2", "after cancel"],
    [talk({ messages: [send, send] }, {}, "Watch"), "messages/1", "takes one message"],
    [talk({ messages: [send] }, {}, "AddItem"), "messages", "this one is unary"],
    [talk({ messages: [{ send: { nope: 1 } }] }), "messages/0/send", "nope"],
    [talk({ messages: [{ ...send, reply: { contains: "a" } }] }), "messages/0/reply", "by pointer"],
    [talk({ messages: [{ hold: "20s" }], deadline: "10s" }), "deadline", "raise deadline"],
    [talk({ messages: [send], until: { pointer: "/a", equals: 1 } }, {}, "Load"), "until", "answers with one"],
    [rpc({}, { outputs: { a: "$response.body#/cart_id" } }, "Watch"), "outputs/a", "grpc.capture"],
    [rpc({}, { outputs: { a: "$session.b" } }, "Watch"), "outputs/a", "not declared in grpc.capture"],
  ]
  for (const [step, at, why] of cases) {
    const refusal = refusalOf([step], RPC)
    expect(refusal).toContain(at)
    expect(refusal).toContain(why)
  }
})

test("gRPC: метаданные, пределы и сжатие", () => {
  const parameters = [
    { name: "x-key-bin", in: "header", value: { hex: "000102" } },
    { name: "x-many", in: "header", value: ["a", "b"] },
  ]
  const grpc = { authority: "cart.internal", maxReceive: "8MiB", maxSend: "1KiB", compression: "gzip" }
  const plan = planOf([rpc(grpc, { parameters })], RPC)
  expect(plan.workflows[0]!.program.steps[0]!.grpc).toMatchObject({
    authority: "cart.internal",
    maxReceiveBytes: 8 * 1024 ** 2,
    maxSendBytes: 1024,
    compression: "gzip",
  })
  expect(plan.operations[0]!.headers).toMatchObject({ "x-key-bin": "AAEC" })
  expect(plan.workflows[0]!.program.steps[0]!.parameters[0]!.value).toEqual(["a", "b"])
  expect([...requirementsOf(plan).keys()]).toContain("rpc.grpc-limits")
})

const onSession = (stepId: string, session: object, websocket?: object, extra: object = {}) => {
  const { "x-capacitylab-websocket": _, ...step } = socket({})
  return {
    ...step,
    stepId,
    "x-capacitylab-load": { session },
    ...(websocket === undefined ? {} : { "x-capacitylab-websocket": websocket }),
    ...extra,
  }
}
const ORDER = {
  stepId: "order",
  operationPath: `${target}#/paths/~1orders/post`,
  successCriteria: [{ condition: "$statusCode == 200" }],
  outputs: { id: "$response.body#/id" },
}
const CONFIRMED = { messages: [{ expect: { pointer: "/id", equals: "$steps.order.outputs.id" }, timeout: "10s" }] }
const OPEN = onSession("feed", { open: "feed", lookback: { messages: 100, age: "30s" } }, {})
const USE = onSession("confirmed", { use: "feed" }, CONFIRMED)
const CLOSE = onSession("bye", { close: "feed" })

test("сессия между шагами: план и requires", () => {
  const plan = planOf([OPEN, ORDER, USE, CLOSE])
  const steps = plan.workflows[0]!.program.steps
  expect(steps.map((step) => step.session)).toEqual([
    { name: "feed", op: "open", lookback: { messages: 100, ageMs: 30_000 } },
    undefined,
    { name: "feed", op: "use" },
    { name: "feed", op: "close" },
  ])
  expect(steps.map((step) => step.websocket?.messages?.length)).toEqual([undefined, undefined, 1, undefined])
  expect([...requirementsOf(plan).keys()].toSorted()).toEqual(["websocket.background-session", "websocket.lookback"])
})

test("сессия между шагами: что check не пускает", () => {
  const two = onSession("again", { open: "feed" }, {})
  for (const [steps, message] of [
    [[ORDER, USE], "No step opens the session feed"],
    [[USE, OPEN, ORDER], "No step before this one opens the session feed"],
    [[OPEN, { ...ORDER, dependsOn: [] }, { ...USE, dependsOn: ["order"] }], "name it in dependsOn"],
    [[OPEN, two], "already open"],
    [[OPEN, { ...two, dependsOn: [] }], "already open"],
    [[OPEN, onSession("x", { use: "feed" }, { ...CONFIRMED, heartbeat: { every: "1s", send: 1 } })], "belongs to the"],
    [[OPEN, onSession("x", { use: "feed" }, {})], "needs messages"],
    [[OPEN, onSession("x", { close: "feed" }, CONFIRMED)], "has no messages"],
    [[onSession("x", { open: "feed" })], "needs x-capacitylab-websocket"],
    [[onSession("x", { open: "Feed" }, {})], "session"],
    [[onSession("x", { open: "feed", lookback: { messages: 1001, age: "1s" } }, {})], "1000"],
    [[onSession("x", { open: "feed", lookback: { messages: 1, age: "11m" } }, {})], "10m"],
    [[socket({ messages: [] })], "needs messages"],
    [Array.from({ length: 9 }, (_, n) => onSession(`s${n}`, { open: `s${n}` }, {})), "At most 8 named sessions"],
  ] as const)
    expect(refusalOf(steps)).toContain(message)
  planOf([OPEN, CLOSE, two])
  planOf([OPEN, { ...ORDER, dependsOn: ["feed"] }, { ...USE, dependsOn: ["order"] }])
})

const streamed = (stepId: string, session: object, stream?: object, status = 200) => ({
  stepId,
  operationPath: `${target}#/paths/~1events/get`,
  successCriteria: [{ condition: `$statusCode == ${status}` }],
  "x-capacitylab-load": { session },
  ...(stream === undefined ? {} : { "x-capacitylab-stream": stream }),
})
test("поток между шагами: план, requires и отказы check", () => {
  const capture = [{ set: { seen: "/id" } }]
  const open = streamed("feed", { open: "feed" }, { capture, reconnect: { maxAttempts: 3, on: ["broken", "eof"] } })
  const commands = [{ expect: { pointer: "/id", equals: "$steps.order.outputs.id" }, timeout: "10s" }]
  const use = { ...streamed("got", { use: "feed" }, { commands }), outputs: { seen: "$session.seen" } }
  const close = streamed("bye", { close: "feed" })
  const plan = planOf([open, ORDER, use, close])
  expect([...requirementsOf(plan).keys()]).toEqual(["streaming.background-stream"])
  expect(plan.workflows[0]!.program.steps[2]).toMatchObject({
    stream: "sse",
    session: { name: "feed", op: "use" },
    streamConfig: { commands: [{ expect: commands[0]!.expect, timeoutMs: 10_000 }] },
  })
  const structured = { onSuccess: [{ name: "stop", type: "end" }] }
  planOf([open, ORDER, use, { ...close, ...structured }])
  for (const [steps, message] of [
    [[streamed("a", { open: "feed" }, { commands })], "commands belong to the steps that use the session"],
    [[streamed("a", { open: "feed" }, { hold: "5s" })], "hold needs a stream of one step"],
    [[open, streamed("a", { use: "feed" }, {})], "needs commands"],
    [[open, streamed("a", { use: "feed" }, { commands, reconnect: { maxAttempts: 1 } })], "reconnect belongs to the"],
    [[open, USE], "was opened as a stream"],
    [[open, streamed("a", { close: "feed" }, undefined, 101)], "$statusCode == 200"],
    [[open, onSession("two", { open: "feed" }, {})], "both as a WebSocket and as a stream"],
  ] as const)
    expect(refusalOf(steps)).toContain(message)
})

test("сессия между шагами держится от open до close, вместе с HTTP между ними", () => {
  const wait = onSession("wait", { use: "feed" }, { messages: [{ hold: "30s" }] })
  const slow = { ...ORDER, timeout: 30_000 }
  const perSecond = 5000 / 60
  const rate = { startRateMilli: perSecond * 1000, rateMilli: perSecond * 1000 }
  const sessions = (steps: readonly object[]) => {
    const plan = planOf(steps)
    const workflows = plan.workflows.map((workflow) => ({
      ...workflow,
      arrivals: { kind: "open" as const },
      phases: [{ id: "p", startsAfterSeconds: 0, durationSeconds: 60, ...rate }],
    }))
    return engineLoadOf({ ...plan, workflows }).load.sessions
  }
  const minute = onSession("wait", { use: "feed" }, { messages: [{ hold: "60s" }] })
  expect(sessions([OPEN, minute, CLOSE])).toBe(5000)
  const alone = sessions([OPEN, wait])
  expect(sessions([OPEN, slow, wait])).toBeGreaterThan(alone * 1.8)
  expect(sessions([OPEN, wait, CLOSE, slow])).toBeLessThan(alone * 1.8)
  expect(sessions([OPEN, onSession("o2", { open: "two" }, {}), wait])).toBeGreaterThanOrEqual(alone * 2)
})

const messagesOf = (session: object, files?: Readonly<Record<string, string>>) =>
  planOf([socket(session)], files).workflows[0]!.program.steps[0]!.websocket

test("условия сообщений: каждый вид доходит до плана, глубина и число ограничены", () => {
  const match = {
    any: [
      { pointer: "/price", gt: 100, lte: 200 },
      { pointer: "/items", length: { min: 1 } },
      { not: { matches: "seq=[0-9]{6}" } },
      { jsonpath: "$.items[?@.sku == 'A-1']" },
      { bytes: { prefix: "0a1b", minLength: 64 } },
    ],
  }
  const plan = planOf([socket({ messages: [{ expect: match }] })])
  expect(plan.workflows[0]!.program.steps[0]!.websocket!.messages![0]).toMatchObject({ expect: match })
  expect([...requirementsOf(plan).keys()].toSorted()).toEqual(["websocket.binary", "websocket.rich-conditions"])
  const nested = (depth: number): object => (depth === 0 ? { contains: "x" } : { not: nested(depth - 1) })
  expect(refusalOf([socket({ messages: [{ expect: nested(4) }] })])).toBe("принято")
  const refusals: ReadonlyArray<readonly [object, string]> = [
    [nested(5), "at most 4 deep"],
    [{ matches: "(?=x)" }, "not RE2"],
    [{ jsonpath: "items[" }, "JSONPath"],
    [{ pointer: "/a", near: 1 }, "near"],
    [Array.from({ length: 33 }, () => ({ contains: "x" })), "expect"],
  ]
  for (const [bad, why] of refusals) expect(refusalOf([socket({ messages: [{ expect: bad }] })])).toContain(why)
})

test("в отправляемом значении условий нет: requires их не называет", () => {
  const plan = planOf([socket({ messages: [{ send: { not: "x", any: [1] } }] })])
  expect(requirementsOf(plan).size).toBe(0)
})

test("sendBytes и мягкое ожидание", () => {
  const session = {
    messages: [
      { sendBytes: { hex: "0a1b" } },
      { expect: { contains: "x" }, severity: "warn", name: "has_x", timeout: "1s" },
    ],
  }
  expect(messagesOf(session)!.messages).toEqual([
    { sendBytes: { base64: "Chs=" }, timeoutMs: 10_000 },
    { expect: { contains: "x" }, severity: "warn", name: "has_x", timeoutMs: 1000 },
  ])
  const refusals: ReadonlyArray<readonly [object, string]> = [
    [{ sendBytes: { file: "none" } }, "No binary file"],
    [{ sendBytes: { hex: "0" } }, "hex"],
    [{ expect: { contains: "x" }, severity: "warn" }, "counts by name"],
  ]
  for (const [bad, why] of refusals) expect(refusalOf([socket({ messages: [bad] })])).toContain(why)
})

test("ping, код закрытия и выходы сокета", () => {
  const session = {
    ping: { every: "10s", timeout: "3s", onTimeout: "close" },
    close: { code: 3001, reason: "done", timeout: "2s", expect: [1000, 4000] },
    capture: [{ when: { contains: "x" }, on: "first", set: { order: "/id" } }],
  }
  const plan = planOf([socket(session, { outputs: { order: "$session.order", node: "$response.header.x-node" } })])
  expect(plan.workflows[0]!.program.steps[0]!.websocket).toMatchObject({
    ping: { everyMs: 10_000, timeoutMs: 3000, close: true },
    close: { code: 3001, reason: "done", timeoutMs: 2000, expect: [1000, 4000] },
  })
  expect([...requirementsOf(plan).keys()].toSorted()).toEqual([
    "websocket.capture-outputs",
    "websocket.close-code",
    "websocket.ping-rtt",
  ])
  const refusals: ReadonlyArray<readonly [object, object, string]> = [
    [{ close: { code: 1005 } }, {}, "1000 or 3000 to 4999"],
    [{ close: { reason: "x".repeat(124) } }, {}, "at most 123 bytes"],
    [{ ping: { every: "1s", timeout: "17s" } }, {}, "At most 16 pings"],
    [{}, { outputs: { x: "$response.body#/x" } }, "no body"],
    [{}, { outputs: { x: "$session.x" } }, "not declared"],
  ]
  for (const [own, extra, why] of refusals) expect(refusalOf([socket(own, extra)])).toContain(why)
  expect(refusalOf([socket({ close: { reason: "я".repeat(41) + "я".repeat(20) } })])).toBe("принято")
})

test("repeat: метки в плоском списке, тело по номерам, время — по самому долгому", () => {
  const chat = { send: { n: "$repeat.index" }, reply: { pointer: "/n", equals: "$repeat.index" }, timeout: "1s" }
  const session = {
    messages: [
      { send: "join" },
      { repeat: { count: 200, every: "2s-5s", messages: [chat] } },
      { send: "leave" },
      { hold: "5s-20s" },
    ],
  }
  const plan = planOf([socket(session)])
  const step = plan.workflows[0]!.program.steps[0]!
  expect(step.websocket!.messages).toEqual([
    { timeoutMs: 10_000 },
    { repeatStart: { count: 200, everyMs: [2000, 5000] } },
    { value: chat.send, reply: chat.reply, timeoutMs: 1000 },
    { repeatEnd: true },
    { timeoutMs: 10_000 },
    { holdMs: 5000, holdMaxMs: 20_000 },
  ])
  expect(plan.operations[0]!.body).toMatchObject({ value: ["join", null, null, null, "leave", null] })
  expect([...requirementsOf(plan).keys()]).toEqual(["websocket.script-control"])
  const again = (repeat: object) => refusalOf([socket({ messages: [{ repeat: { messages: [chat], ...repeat } }] })])
  expect(again({ for: "61m", every: "1s" })).toContain("60m")
  expect(again({ until: { contains: "x" } })).toContain("Add max")
  expect(again({ count: 1, for: "1s" })).toContain("ends one way")
  expect(again({ count: 7200, every: "1s" })).toContain("60 minutes")
  expect(again({ count: 100, every: "1s" })).toBe("принято")
})

test("compression и reconnect: значения по умолчанию, границы, отказы", () => {
  const plan = planOf([
    socket({
      compression: "deflate",
      reconnect: { jitter: 0, on: ["broken", 1012] },
      onConnected: [{ send: { type: "auth" }, reply: { contains: "ready" }, timeout: "1s" }],
      messages: [{ hold: "1s" }],
    }),
  ])
  const step = plan.workflows[0]!.program.steps[0]!
  expect(step.websocket).toEqual({
    compression: "deflate",
    reconnect: { maxAttempts: 10, delayMs: 1000, backoff: 2, maxDelayMs: 30_000, jitter: 0, on: ["broken", 1012] },
    onConnected: [{ value: { type: "auth" }, reply: { contains: "ready" }, timeoutMs: 1000 }],
    messages: [{ holdMs: 1000 }],
  })
  expect([...requirementsOf(plan).keys()].toSorted()).toEqual(["websocket.compression", "websocket.reconnect"])
  const refusals: ReadonlyArray<readonly [object, string]> = [
    [{ compressMin: 10 }, "belongs to compression"],
    [{ compression: "deflate", compressMin: 70_000 }, "0 to 65536"],
    [{ reconnect: { maxAttempts: 21 } }, "1 to 20"],
    [{ reconnect: { jitter: 2 } }, "0 to 1"],
    [{ reconnect: { on: [99] } }, "1000 to 4999"],
    [{ onConnected: [{ hold: "1s" }] }, "onConnected"],
    [{ onConnected: [{ send: "Bearer {$inputs.x}" }] }, "whole string"],
  ]
  for (const [own, why] of refusals) expect(refusalOf([socket(own)])).toContain(why)
  const named = { ...socket({ reconnect: {} }), "x-capacitylab-load": { session: { open: "feed" } } }
  expect(refusalOf([named])).toContain("does not reconnect")
})

const io = (socketio: object, more: object = {}) => ({
  stepId: "chat",
  operationPath: "{$sourceDescriptions.target.url}#/paths/~1socket.io~1/get",
  "x-capacitylab-load": { socketio },
  ...more,
})
/** Событие с подтверждением. */
const JOIN = { emit: ["join", { room: 7 }], ack: { args: { pointer: "/0/ok", equals: true }, timeout: "5s" } }

test("socketio: события, подтверждения и вход", () => {
  const plan = planOf([
    io({
      transport: "polling",
      namespace: "/chat",
      auth: { token: "t" },
      messages: [
        { ...JOIN, name: "join" },
        {
          expect: {
            event: "message",
            args: [
              {
                any: [
                  { pointer: "/0/text", contains: "a" },
                  { pointer: "/1", present: true },
                ],
              },
            ],
          },
        },
        { repeat: { count: 2, messages: [{ emit: ["typing"] }] } },
      ],
      answer: [{ when: { event: "ask" }, emit: ["reply", "$message/1"], ack: {} }],
      capture: [{ event: "message", set: { last: "/0/id" } }],
      tally: { typing: { event: "typing" } },
    }),
  ])
  const socket = plan.workflows[0]?.program.steps[0]?.websocket
  expect(socket).toEqual({
    socketio: { transport: "polling", namespace: "/chat", auth: true },
    capture: [{ when: [{ pointer: "/0", equals: "message" }], set: { last: "/1/id" } }],
    tally: { typing: [{ pointer: "/0", equals: "typing" }] },
    answers: [
      {
        when: [{ pointer: "/0", equals: "ask" }],
        value: ["reply", "$message/1"],
        ack: true,
        reply: { match: { pointer: "/0", equals: null }, timeoutMs: 10_000 },
      },
    ],
    messages: [
      { ack: true, reply: [{ pointer: "/1/ok", equals: true }], name: "join", timeoutMs: 5000 },
      {
        expect: [
          { pointer: "/0", equals: "message" },
          {
            any: [
              { pointer: "/1/text", contains: "a" },
              { pointer: "/2", present: true },
            ],
          },
        ],
        timeoutMs: 10_000,
      },
      { repeatStart: { count: 2 } },
      { value: ["typing"], timeoutMs: 10_000 },
      { repeatEnd: true },
    ],
  })
  expect(plan.operations[0]?.body).toMatchObject({
    value: [["join", { room: 7 }], null, null, null, null, { token: "t" }],
  })
  expect(JSON.stringify(plan.operations[0])).toContain("EIO=4&transport=websocket")
  expect([...requirementsOf(plan).keys()]).toContain("streaming.socketio-ack")
})

test("socketio: отказы называют место", () => {
  const refused = (socketio: object, more: object = {}) => refusalOf([io(socketio, more)])
  expect(refused({ messages: [{ emit: ["a"], name: "a" }] })).toContain("/socketio/messages/0/name")
  expect(refused({ messages: [{ ...JOIN, ack: { args: { contains: "a" } } }] })).toContain(
    "/socketio/messages/0/ack/args",
  )
  expect(refused({ messages: [{ emit: ["a", "$steps.nope.outputs.id"] }] })).toContain("/socketio/messages/0/emit/1")
  expect(refused({ messages: [JOIN], auth: { token: "$steps.nope.outputs.id" } })).toContain("/socketio/auth/token")
  expect(refused({ messages: [{ emit: ["a", ...Array.from({ length: 17 }, () => 1)] }] })).toContain("at most 16")
  expect(refused({ namespace: "chat", messages: [JOIN] })).toContain("/socketio/namespace")
  expect(refused({ messages: [{ ...JOIN, ack: { timeout: "soon" } }] })).toContain("/socketio/messages/0")
  expect(refused({ messages: [JOIN] }, { "x-capacitylab-websocket": { answer: [] } })).toContain("writes answer itself")
  expect(
    refusalOf([
      {
        ...io({}),
        "x-capacitylab-load": {},
        "x-capacitylab-websocket": { messages: [{ send: "a", ack: true }] },
        successCriteria: [{ condition: "$statusCode == 101" }],
      },
    ]),
  ).toContain("write the step as x-capacitylab-load.socketio")
})

test("секрет только в теле команды потока доходит до плана", () => {
  const plan = planOf(
    [
      {
        stepId: "feed",
        operationPath: `${target}#/paths/~1events/get`,
        successCriteria: [{ condition: "$statusCode == 200" }],
        "x-capacitylab-stream": {
          format: "sse",
          commands: [
            {
              send: { path: "/cmd", body: { token: "$inputs.token" } },
              reply: { pointer: "/ok", equals: true },
              timeout: "400ms",
            },
          ],
        },
      },
    ],
    {
      "README.md": README.replace("secrets: []", 'secrets: ["TOKEN"]'),
    },
    { inputs: { w: { token: { kind: "secret", name: "TOKEN" } } }, secrets: ["TOKEN"] },
    { inputs: { type: "object", properties: { token: { type: "string" } } } },
  )
  expect(Object.keys(plan.workflows[0]!.program.inputs)).toEqual(["token"])
})

test("rpc.grpc-health: пробы идут в план с именем цели, служба вне папки и чужой источник — отказ", () => {
  const step = {
    stepId: "check",
    operationPath: `${target}#/paths/~1grpc.health.v1.Health~1Check/post`,
    requestBody: { contentType: "application/grpc", payload: { service: "shop.v1.Cart" } },
    "x-capacitylab-load": { grpc: { schema: "grpc.health.v1" } },
  }
  const ready = (source: string, timeout?: string) => [
    { grpc: { source, service: "shop.v1.Cart" }, ...(timeout === undefined ? {} : { timeout }) },
  ]
  const plan = planOf([step], {}, { ready: ready("target") })
  expect(plan.ready).toEqual([
    { kind: "grpc", deploymentId: Object.keys(plan.targets)[0]!, service: "shop.v1.Cart", timeoutMs: 30_000 },
  ])
  expect([...requirementsOf(plan).keys()]).toContain("rpc.grpc-health")
  expect(refusalOf([step], {}, { ready: ready("cart") })).toContain("no HTTP source of this name")
  expect(refusalOf([step], {}, { ready: ready("target", "3m") })).toContain("1s…2m")
  const many = Array.from({ length: 3 }, () => ready("target", "50s")[0])
  expect(refusalOf([step], {}, { ready: many })).toContain("at most 120s together")
})

test("gRPC без схемы: codec вместо schema", () => {
  const call = (codec: object, payload: unknown, grpc: object = {}) => ({
    stepId: "raw",
    operationPath: `${target}#/paths/~1shop.v1.Cart~1Add/post`,
    requestBody: { payload },
    "x-capacitylab-load": { grpc: { codec, ...grpc } },
  })
  const json = { contentType: "application/grpc+json", body: "json" }
  const plan = planOf([call(json, { sku: "a" }, { deadline: "2s" })])
  expect(plan.operations[0]).toMatchObject({
    headers: { "content-type": "application/grpc+json" },
    body: { kind: "json", value: { sku: "a" } },
  })
  expect(plan.workflows[0]!.program.steps[0]!.grpc).toEqual({ codec: "json", kind: "unary", deadlineMs: 2000 })
  expect([...requirementsOf(plan).keys()]).toContain("rpc.grpc-raw-codec")
  const bytes = { contentType: "application/grpc+flatbuffers", body: "bytes" }
  expect(planOf([call(bytes, { base64: "AAE=" })]).operations[0]!.body).toEqual({
    kind: "binary",
    value: { base64: "AAE=" },
  })
  expect(refusalOf([call(json, {}, { schema: "shop" })])).toContain("keep one")
  expect(refusalOf([call({ ...json, contentType: "application/json" }, {})])).toContain("starts with application/grpc")
  expect(refusalOf([call(bytes, "text")])).toContain("base64")
  expect(refusalOf([call(json, {}, { hold: "1s" })])).toContain("a call with codec is unary")
})
