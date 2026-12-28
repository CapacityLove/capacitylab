// Шаги не по HTTP (cli/arazzo/wire-step.ts): цели `endpoints`, шаг `socket` и селектор `between`.
import { expect, test } from "bun:test"
import { Result } from "effect"
import { wireCloudRefusal } from "../../shared/program/wire.js"
import { expandTransactions } from "../arazzo/transaction.js"
import { wireFolder, wirePlan, wireRefusal, wireStepOf } from "./wire-fixture.js"

const endpoints = `billing: {url: "tcp://billing.example.com:7443"}`
const socket = (body: string, extra = "") =>
  `- stepId: charge\n  x-capacitylab-load:\n    socket: {target: billing, ${body}}\n${extra}`
const ask = `framing: {until: "\\r\\n"}, messages: [{send: "PING\\r\\n", expect: {contains: OK}, timeout: 2s}]`

test("шаг socket доходит до плана: цель, операция, постоянная часть, значения и requires", () => {
  const plan = wirePlan({
    endpoints: `billing: {url: "tls://billing.example.com:7443", connectTimeout: 3s, pool: {idleTimeout: 30s}}`,
    steps: socket(
      `connection: main, framing: {length: 2, endian: little}, messages: [{send: {hex: "0a 01 ff"}, expect: {any: true}}, {hold: 50ms}], failWhen: {code: {between: ["ERR ", " "]}, in: ["100"]}`,
      `  outputs:\n    ref: {context: $response.body, type: between, selector: {left: "REF=", right: ";"}}\n    all: $response.messages`,
    ),
  })
  expect(plan.targets).toEqual({ billing: "tls://billing.example.com:7443" })
  expect(plan.endpoints).toEqual({
    billing: {
      protocol: "socket",
      connectMs: 3000,
      pool: { size: plan.workflows[0]!.maxInFlight, idleMs: 30_000, waitMs: 5000 },
    },
  })
  expect(plan.operations[0]).toMatchObject({ protocol: "socket", method: "SOCKET", path: "billing" })
  expect(plan.operations[0]!.body).toEqual({
    kind: "json",
    value: [{ send: { hex: "0a 01 ff" }, expect: { any: true }, timeoutMs: 10_000 }, { holdMs: 50 }],
  })
  const step = wireStepOf(plan, "charge")
  expect(step.wire).toEqual({
    kind: "socket",
    connection: "main",
    framing: { kind: "length", bytes: 2, little: true },
    failWhen: { left: "ERR ", right: " ", codes: ["100"] },
  })
  expect(step.http).toBeUndefined()
  expect(plan.requires).toEqual(["extract.boundary", "other-protocol.tcp"])
  expect(wireCloudRefusal(plan)).toContain("Endpoints billing speak a protocol other than HTTP")
})

test("значения сообщений считаются на каждой итерации", () => {
  const plan = wirePlan({
    endpoints,
    inputs: "user: {kind: iteration}",
    steps: socket(`framing: {close: true}, messages: [{send: "AUTH {$inputs.user}\\n"}]`),
  })
  expect(wireStepOf(plan, "charge").replacements).toEqual([{ target: "/0/send", value: "AUTH {$inputs.user}\n" }])
})

test("адрес цели заменяет --target имя=…", () => {
  const parts = { endpoints, steps: socket(ask) }
  expect(wirePlan(parts, { targets: { billing: "tcp://127.0.0.1:9" } }).targets).toEqual({
    billing: "tcp://127.0.0.1:9",
  })
  expect(() => wirePlan(parts, { targets: { billing: "https://a.example.com" } })).toThrow()
  expect(() => wirePlan(parts, { target: "https://a.example.com" })).toThrow()
})

test("настройки HTTP документа на шаг протокола не ложатся", () => {
  const plan = wirePlan({
    endpoints,
    steps: socket(ask),
    document: `timeouts: {firstByte: 2s}\ndefaults: {headers: {x-a: b}}`,
  })
  const step = wireStepOf(plan, "charge")
  expect([step.http, step.parameters, plan.requires]).toEqual([undefined, [], ["other-protocol.tcp"]])
})

const refused: readonly (readonly [string, string, string, string?])[] = [
  ["нет границы сообщений", socket(`messages: [{send: a}]`), "socket needs framing: how does a message end?"],
  [
    "метка длиннее 16 байт",
    socket(`framing: {until: "12345678901234567"}, messages: [{send: a}]`),
    "until is a literal mark of 1 to 16 bytes",
  ],
  [
    "$statusCode",
    socket(ask, `  successCriteria: [{condition: "$statusCode == 200"}]`),
    "step charge: $statusCode exists only for HTTP",
  ],
  [
    "заголовок ответа",
    socket(ask, `  outputs: {a: $response.header.x}`),
    "step charge: $response.header exists only for HTTP",
  ],
  [
    "обе метки пустые",
    socket(ask, `  outputs: {a: {context: $response.body, type: between, selector: {left: "", right: ""}}}`),
    "at least one of left and right",
  ],
  ["нет такой цели", `- {stepId: a, x-capacitylab-load: {socket: {target: other, ${ask}}}}`, "No endpoint other"],
  ["не hex", socket(`framing: {close: true}, messages: [{send: {hex: "0g"}}]`), "hex is pairs of 0-9 and a-f"],
  [
    "пустое сообщение",
    socket(`framing: {close: true}, messages: [{}]`),
    "write at least one of send, expect, hold, close",
  ],
  [
    "полузакрытие TLS",
    socket(`framing: {close: true}, messages: [{send: a, close: write}]`),
    "needs plain tcp://",
    `billing: {url: "tls://b.example.com:1"}`,
  ],
  ["путь в адресе", socket(ask), "without a path or a query", `billing: {url: "tcp://b.example.com:1/x"}`],
  ["нет порта", socket(ask), "tcp:// or tls://host:port", `billing: {url: "tcp://b.example.com"}`],
  ["логин в адресе", socket(ask), "cannot embed credentials", `billing: {url: "tcp://u:p@b.example.com:1"}`],
  [
    "настройка HTTP на шаге",
    `- {stepId: a, x-capacitylab-load: {redirects: {max: 2}, socket: {target: billing, ${ask}}}}`,
    "setting of HTTP requests",
  ],
  [
    "operationPath рядом",
    `- {stepId: a, operationPath: x, x-capacitylab-load: {socket: {target: billing, ${ask}}}}`,
    "sends no HTTP request",
  ],
]
for (const [name, steps, message, own] of refused)
  test(`отказ: ${name}`, () => {
    expect(wireRefusal({ endpoints: own ?? endpoints, steps })).toContain(message)
  })
test("ошибка указывает место в написанном шаге", () => {
  expect(
    wireRefusal({ endpoints, steps: socket(`framing: {close: true}, messages: [{send: a, timeout: 2x}]`) }),
  ).toContain("/wire.arazzo.yaml/workflows/0/steps/0/x-capacitylab-load/socket/messages/0")
})

const cache = `cache: {url: "redis://cache.example.com", username: app, password: {secret: CACHE_PASSWORD}, database: 2, resp: 3, pool: {size: 20}}`
const commands = (body: string, extra = "") =>
  `- stepId: add\n  x-capacitylab-load:\n    redis: {target: cache, commands: ${body}${extra}}\n`

test("шаг redis: вход секретом, порт по умолчанию, команды значениями, подпись без них", () => {
  const plan = wirePlan({
    endpoints: cache,
    secrets: ["CACHE_PASSWORD"],
    inputs: "user: {kind: iteration}",
    steps: commands(`[[HINCRBY, "cart:{$inputs.user}", items, 1], [expire, "cart:{$inputs.user}", 60]]`),
  })
  expect(plan.targets).toEqual({ cache: "tcp://cache.example.com:6379" })
  const { password, ...endpoint } = plan.endpoints!["cache"]!
  expect(endpoint).toEqual({
    protocol: "redis",
    connectMs: 5000,
    readMs: 3000,
    version: 3,
    username: "app",
    database: "2",
    pool: { size: 20, idleMs: 60_000, waitMs: 5000 },
  })
  expect(password).toEqual({ secret: expect.any(String) })
  expect(plan.operations[0]).toMatchObject({ method: "PIPELINE", path: "HINCRBY EXPIRE", protocol: "redis" })
  expect(wireStepOf(plan, "add").wire).toEqual({ kind: "redis" })
  expect(wireStepOf(plan, "add").replacements.map(({ target }) => target)).toEqual(["/0/1", "/1/1"])
  expect(plan.requires).toEqual(["database.redis"])
})
for (const [name, body, message] of [
  ["опасная команда", "[[FLUSHALL]]", "allow it by name in endpoints.<target>.allowDangerous"],
  ["команда — значение", `[["$inputs.cmd"]]`, "The command itself is a literal word"],
  ["команда держит соединение", "[[BLPOP, q, 0]]", "BLPOP holds its connection"],
  ["XREAD с ожиданием", `[[XREAD, BLOCK, 100, STREAMS, s, "$"]]`, "XREAD holds its connection"],
  ["объект аргументом", "[[SET, k, {a: 1}]]", "A command argument is a string, a number or true/false"],
  ["нет команд", "[]", "/redis/commands"],
] as const)
  test(`отказ redis: ${name}`, () => {
    expect(
      wireRefusal({
        endpoints: `cache: {url: "redis://127.0.0.1"}`,
        inputs: "cmd: {kind: iteration}",
        steps: commands(body),
      }),
    ).toContain(message)
  })
test("redis: опасное разрешено по имени, пароль буквами отвергнут", () => {
  const steps = commands("[[FLUSHALL]]")
  expect(wireRefusal({ endpoints: `cache: {url: "redis://127.0.0.1", allowDangerous: [FLUSHALL]}`, steps })).toBe(
    "accepted",
  )
  expect(wireRefusal({ endpoints: `cache: {url: "redis://127.0.0.1", password: hunter2}`, steps })).toContain(
    "/endpoints/cache/password",
  )
})

const probe = `probe: {url: "udp://metrics.example.com:8125"}`
const datagram = (body: string) => `- {stepId: beat, x-capacitylab-load: {udp: {target: probe, ${body}}}}`
test("шаг udp: датаграмма и ожидаемый ответ — значения, остальное — постоянная часть", () => {
  const plan = wirePlan({
    endpoints: probe,
    steps: datagram(
      `send: {hex: "0001 0100"}, expect: {contains: OK}, match: {offset: 0, length: 2}, timeout: 500ms, retries: 2`,
    ),
  })
  expect([plan.targets, plan.endpoints]).toEqual([
    { probe: "udp://metrics.example.com:8125" },
    { probe: { protocol: "udp" } },
  ])
  expect(wireStepOf(plan, "beat").wire).toEqual({
    kind: "udp",
    maxBytes: 1200,
    match: { offset: 0, length: 2 },
    timeoutMs: 500,
    retries: 2,
  })
  expect(plan.operations[0]!.body).toEqual({
    kind: "json",
    value: { send: { hex: "0001 0100" }, expect: { contains: "OK" } },
  })
  expect(plan.requires).toEqual(["other-protocol.udp"])
})
for (const [name, body, message] of [
  ["1201 байт", `send: "${"x".repeat(1201)}"`, "raise maxBytes"],
  ["повторы без ответа", `send: a, retries: 1`, "retries belongs to expect"],
  ["номер вне датаграммы", `send: abc, expect: {any: true}, match: {offset: 2, length: 2}`, "match lies outside"],
  ["имя соединения", `send: abc, connection: c`, "has no named connection"],
] as const)
  test(`отказ udp: ${name}`, () => {
    expect(wireRefusal({ endpoints: probe, steps: datagram(body) })).toContain(message)
  })
test("udp без ответа: времени нет, и предел задержки на такой шаг отвергнут", () => {
  const stop = `stop: {when: [{p95: 100ms, operations: [beat]}]}`
  expect(wireRefusal({ endpoints: probe, steps: datagram("send: abc"), document: stop })).toContain(
    "beat ends when it is sent and nobody confirms it",
  )
  expect(wireRefusal({ endpoints: probe, steps: datagram("send: abc, expect: {any: true}"), document: stop })).toBe(
    "accepted",
  )
})

const broker = `broker: {url: "mqtts://broker.example.com", username: dev, password: {secret: MQTT_PASSWORD}}`
const mqtt = (...blocks: string[]) =>
  blocks
    .map((block, index) => `- stepId: m${index}\n  x-capacitylab-load:\n    mqtt: {target: broker, ${block}}`)
    .join("\n")

test("шаг mqtt: действие — постоянная часть, тема и тело — значения; версию выбирает connect", () => {
  const plan = wirePlan({
    endpoints: broker,
    secrets: ["MQTT_PASSWORD"],
    inputs: "id: {kind: iteration}",
    steps: mqtt(
      `connect: {version: "5", clientId: "dev-{$inputs.id}", keepAlive: 30s, will: {topic: "gone/{$inputs.id}", payload: {a: 1}, qos: 1}}`,
      `subscribe: [{filter: "$share/g/cmd/{$inputs.id}/#", qos: 1}], tally: {seen: {pointer: /mode, equals: eco}}`,
      `publish: {topic: "tele/{$inputs.id}", payload: {t: 21.5}, qos: 1}`,
      `expect: {topic: "cmd/+/set", timeout: 5s, mode: later, name: set}`,
      `await: set`,
    ),
  })
  expect(plan.targets).toEqual({ broker: "tls://broker.example.com:8883" })
  expect(plan.endpoints).toEqual({
    broker: { protocol: "mqtt", connectMs: 10_000, username: "dev", password: { secret: "CAPACITYLAB_SECRET_0" } },
  })
  expect(wireStepOf(plan, "m0").wire).toEqual({
    kind: "mqtt",
    action: "connect",
    connection: "mqtt",
    version: 5,
    readMs: 10_000,
    keepAliveMs: 30_000,
    willQos: 1,
  })
  expect(wireStepOf(plan, "m1").replacements).toEqual([{ target: "/filters/0", value: "$share/g/cmd/{$inputs.id}/#" }])
  expect(plan.operations.map(({ method }) => method)).toEqual(["CONNECT", "SUBSCRIBE", "PUBLISH", "EXPECT", "AWAIT"])
  expect(plan.requires).toEqual([
    "check.mqtt",
    "messaging.mqtt-connect",
    "messaging.mqtt-publish",
    "messaging.mqtt-subscribe",
    "messaging.mqtt-v5",
    "messaging.mqtt-will",
  ])
})

const refusedMqtt: readonly (readonly [string, string, string])[] = [
  ["два действия", mqtt(`publish: {topic: a, payload: x}, await: b`), "does exactly one thing"],
  ["тема с +", mqtt(`publish: {topic: "a/+", payload: x}`), "+ and # belong to filters"],
  ["# не в конце", mqtt(`subscribe: [{filter: "a/#/b"}]`), "only as the last level"],
  ["$share без группы", mqtt(`subscribe: [{filter: "$share/a"}]`), "$share/<group>/<filter>"],
  [
    "свойство MQTT 5 на 3.1.1",
    mqtt(`publish: {topic: a, payload: x, contentType: b}`),
    `write version: "5" in connect`,
  ],
  ["пароль буквами", mqtt(`connect: {username: a, password: b}`), "does not belong in LOAD/"],
]
for (const [name, steps, message] of refusedMqtt)
  test(`отказ mqtt: ${name}`, () => {
    expect(wireRefusal({ endpoints: broker, secrets: ["MQTT_PASSWORD"], steps })).toContain(message)
  })

const db = `db: {connection: {secret: DATABASE_URL}, statementTimeout: 2s, pool: {size: 40, init: "set search_path to app"}}`
const sql = (body: string) => `- stepId: q\n  x-capacitylab-load:\n    sql: {target: db, ${body}}`
const sqlPlan = (steps: string, more: Partial<Parameters<typeof wirePlan>[0]> = {}) =>
  wirePlan({ endpoints: db, secrets: ["DATABASE_URL"], steps, ...more })

test("шаг sql: адрес остаётся в секрете, параметры — значениями с типами", () => {
  const plan = sqlPlan(
    sql(
      `query: "insert into o(u, t, n) values ($1, $2, $3) returning id", params: [{int8: $inputs.user}, {numeric: "10.50"}, null], expect: {rows: 1}`,
    ),
    { inputs: "user: {kind: iteration}" },
  )
  expect(plan.targets).toEqual({ db: "tls://in-secret.invalid:5432" })
  expect(plan.endpoints!["db"]).toEqual({
    protocol: "sql",
    connectMs: 10_000,
    readMs: 2000,
    connection: { secret: "CAPACITYLAB_SECRET_0" },
    pool: { size: 40, idleMs: 60_000, waitMs: 5000, warm: true, checkMs: 30_000, init: ["set search_path to app"] },
  })
  const step = wireStepOf(plan, "q")
  expect(step.wire).toEqual({
    kind: "sql",
    action: "query",
    text: "insert into o(u, t, n) values ($1, $2, $3) returning id",
    types: ["int8", "numeric", ""],
  })
  expect(plan.operations[0]).toMatchObject({ method: "INSERT", path: "db" })
  expect(step.replacements).toEqual([{ target: "/params/0", value: "$inputs.user" }])
  expect(plan.requires).toEqual([
    "check.sql",
    "database.sql-hooks",
    "database.sql-params",
    "database.sql-pool",
    "database.sql-query",
    "database.sql-timeouts",
  ])
})

test("transaction: begin и commit вокруг шагов на одном соединении, повтор — только после своих причин", () => {
  const plan = sqlPlan(`- stepId: pay
  x-capacitylab-load:
    transaction: {target: db, isolation: repeatable read, retry: {on: [serialization, deadlock], attempts: 3}}
    steps:
      - stepId: take
        x-capacitylab-load: {sql: {target: db, query: "update a set v = v - 1 where id = 1"}}`)
  const connection = "tx_pay"
  expect(wireStepOf(plan, "pay_begin").wire).toEqual({
    kind: "sql",
    connection,
    action: "begin",
    text: "begin isolation level repeatable read",
  })
  expect(wireStepOf(plan, "take").wire).toMatchObject({ connection, action: "query" })
  expect(wireStepOf(plan, "pay_commit").wire).toEqual({ kind: "sql", connection, action: "commit" })
  expect(JSON.stringify(plan.workflows)).toContain(
    `"blockRetry":{"times":3,"delayMs":0,"on":["serialization_failure","deadlock"]}`,
  )
  expect(plan.requires).toContain("database.sql-transactions")
})

test("pool.mode: user — соединение пользователя; без блока `user` пользователей нет", () => {
  const own = `db: {connection: {secret: DATABASE_URL}, pool: {size: 5, mode: user, check: 0}}`
  const parts = { endpoints: own, secrets: ["DATABASE_URL"], steps: sql(`query: "select 1"`) }
  const people = { workflow: "{user: {keep: []}}", model: "{kind: closed, users: 5, maxRate: 10}" }
  const [endpoint] = Object.values(wirePlan({ ...parts, ...people }, { rps: undefined }).endpoints ?? {})
  expect(endpoint?.["pool"]).toMatchObject({ size: 5, byUser: true, checkMs: 0 })
  expect(wireRefusal(parts)).toContain("add the `user` block to the workflow")
  expect(
    wireRefusal({ endpoints: broker, secrets: ["MQTT_PASSWORD"], steps: mqtt(`connect: {keep: user}`) }),
  ).toContain("add the `user` block to the workflow")
})

test("буквальный clientId — предупреждение: устройства выбивают друг друга", () => {
  const notes = (clientId: string) => {
    const read = wireFolder({
      endpoints: broker,
      secrets: ["MQTT_PASSWORD"],
      inputs: "id: {kind: iteration}",
      steps: mqtt(`connect: {${clientId}}`),
    })
    return Result.getOrThrow(read).notes.filter((note) => note.includes("clientId"))
  }
  expect(notes("clientId: meter")).toEqual([expect.stringMatching(/^warning: .*m0.*"meter".*disconnects/u)])
  for (const unique of [`clientId: "meter-{$inputs.id}"`, "clientId: $inputs.id", "keepAlive: 30s"])
    expect(notes(unique)).toEqual([])
})

test("HTTP-шаг внутри транзакции — предупреждение", () => {
  const step = (stepId: string, transaction: object) => ({
    stepId,
    "x-capacitylab-load": {
      ...transaction,
      steps: [{ stepId: "pay", operationId: "pay" }],
    },
  })
  const notes = (transaction: object) =>
    expandTransactions({ workflows: [{ steps: [step("a", transaction), step("b", {})] }] }).notes
  expect(notes({ transaction: { target: "db" } })).toEqual([
    expect.stringContaining("warning: the transaction waits for the HTTP step pay"),
  ])
  expect(notes({})).toEqual([])
})

const refusedSql: readonly (readonly [string, string, string, string?])[] = [
  ["значение в тексте", sql(`query: "select {$inputs.a}"`), "write $1 there and the value in params"],
  ["число параметров", sql(`query: "select $2::int", params: [1]`), "parameters up to $2, and params has 1 values"],
  ["нет файла", sql(`query: {file: queries/a.sql}`), "Missing file: LOAD/queries/a.sql"],
  ["нет размера пула", sql(`query: "select 1"`), "size", `db: {connection: {secret: DATABASE_URL}, pool: {}}`],
  [
    "sslmode=require",
    sql(`query: "select 1"`),
    "does not check who answers",
    `db: {url: "postgres://h/app?sslmode=require", username: a, password: {secret: DATABASE_URL}, pool: {size: 1}}`,
  ],
  [
    "вложенная транзакция",
    `- stepId: a
  x-capacitylab-load:
    transaction: {target: db}
    steps:
      - stepId: b
        x-capacitylab-load:
          transaction: {target: db}
          steps: [{stepId: c, x-capacitylab-load: {sql: {target: db, query: "select 1"}}}]`,
    "does not go inside another one",
  ],
]
for (const [name, steps, message, endpoints = db] of refusedSql)
  test(`отказ sql: ${name}`, () => {
    expect(wireRefusal({ endpoints, secrets: ["DATABASE_URL"], steps })).toContain(message)
  })

const bus = `bus: {brokers: ["tls://b1.example.com:9094", "tls://b2.example.com:9094"], sasl: {mechanism: scram-sha-512, username: app, password: {secret: KAFKA_PASSWORD}}}`
const kafkaStep = (body: string, extra = "") =>
  `- stepId: put\n  x-capacitylab-load:\n    kafka: {target: bus, ${body}}\n${extra}`

test("шаг kafka: адреса кластера списком, запись — значения, тема — подпись операции", () => {
  const plan = wirePlan({
    endpoints: bus,
    secrets: ["KAFKA_PASSWORD"],
    inputs: "order: {kind: iteration}",
    steps: kafkaStep(
      `produce: {topic: orders, key: $inputs.order, value: {id: $inputs.order}, headers: [[source, load], [source, two]]}`,
    ),
  })
  expect(plan.targets).toEqual({ bus: "tls://b1.example.com:9094" })
  expect(plan.endpoints).toEqual({
    bus: {
      protocol: "kafka",
      brokers: ["tls://b1.example.com:9094", "tls://b2.example.com:9094"],
      connectMs: 10_000,
      acks: "all",
      lingerMs: 5,
      batchBytes: 16_384,
      mechanism: "scram-sha-512",
      username: "app",
      password: { secret: "CAPACITYLAB_SECRET_0" },
    },
  })
  expect(plan.operations[0]).toMatchObject({ protocol: "kafka", method: "PRODUCE", path: "orders" })
  expect(wireStepOf(plan, "put").wire).toEqual({ kind: "kafka", action: "produce", topic: "orders", readMs: 30_000 })
  expect(wireStepOf(plan, "put").replacements).toEqual([
    { target: "/key", value: "$inputs.order" },
    { target: "/value/id", value: "$inputs.order" },
  ])
  expect(plan.requires).toEqual(["messaging.kafka-produce"])
  expect(wireCloudRefusal(plan)).toContain("only on your own machine")
})

test("шаг kafka: ожидание записи — ключ, заголовок и поле; без них отказ", () => {
  const plan = wirePlan({
    endpoints: bus,
    secrets: ["KAFKA_PASSWORD"],
    inputs: "order: {kind: iteration}",
    steps: kafkaStep(
      `expect: {topic: done, key: $inputs.order, header: {source: load}, when: {pointer: /status, equals: paid}, timeout: 30s}`,
    ),
  })
  expect(plan.operations[0]).toMatchObject({
    method: "EXPECT",
    path: "done",
    body: { value: { header: { source: "load" }, when: { pointer: "/status", equals: "paid" } } },
  })
  expect(wireStepOf(plan, "put").wire).toEqual({ kind: "kafka", action: "expect", topic: "done", readMs: 30_000 })
  expect(plan.requires).toEqual(["check.kafka", "messaging.kafka-consume"])
  const refused = (body: string) => wireRefusal({ endpoints: bus, secrets: ["KAFKA_PASSWORD"], steps: kafkaStep(body) })
  expect(refused("expect: {topic: done}")).toContain("Say which record")
  expect(refused("expect: {topic: done, when: {session: a, equals: 1}}")).toContain("has no session")
  expect(refused("expect: {topic: done, header: {}}")).toContain("Say which record")
  expect(refused("expect: {topic: done, key: a}, produce: {topic: orders, value: x}")).toContain("exactly one thing")
  expect(refused("expect: {topic: done, key: a}, timeout: 5s")).toContain("expect.timeout")
})

test("шаг kafka: отказы называют место", () => {
  const steps = kafkaStep("produce: {topic: orders, value: x}")
  const refused = (endpoints: string, body = steps) =>
    wireRefusal({ endpoints, secrets: endpoints.includes("secret") ? ["P"] : [], steps: body })
  expect(refused(`bus: {brokers: ["tcp://a:1"], compression: gzip}`)).toContain("Compression is not supported")
  expect(refused(`bus: {brokers: []}`)).toContain("lists every address")
  expect(refused(`bus: {brokers: ["tcp://a:1", "tls://b:1"]}`)).toContain("all with tls://")
  expect(refused(`bus: {url: "tcp://a:1", brokers: ["tcp://a:1"]}`)).toContain("already in")
  expect(
    refused(`bus: {brokers: ["tcp://a:1"], sasl: {mechanism: plain, username: u, password: {secret: P}}}`),
  ).toContain("sends the password as it is")
  expect(refused(`bus: {url: "tcp://a:1"}`)).toContain("endpoint of another protocol")
  expect(refused(`bus: {brokers: ["tcp://a:1"]}`, kafkaStep("connection: x, produce: {topic: a, value: x}"))).toContain(
    "no named connection",
  )
  expect(refused(`bus: {brokers: ["tcp://a:1"]}`, kafkaStep("produce: {topic: $inputs.t, value: x}"))).toContain(
    "literal name",
  )
  expect(() =>
    wirePlan({ endpoints: `bus: {brokers: ["tcp://a:1"]}`, steps }, { targets: { bus: "tcp://b:1" } }),
  ).toThrow("has a list of addresses")
})
