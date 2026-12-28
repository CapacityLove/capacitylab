// Случаи корпуса движка (generator/engine/testdata/golden/workflows.json): папка LOAD/, одна итерация
// и ответы цели по порядку запросов. Ожидаемое (запросы, исходы шагов и итерации) не пишется руками:
// его выдаёт движок (`bun run engine-corpus`, второй шаг — go test -update), человек проверяет его в
// диффе PR. Случаи без случайных входов (uuid, random, date, pick, row random).

export type CorpusResponse = Readonly<{
  status: number
  headers?: Readonly<Record<string, string>>
  body?: string
  /** Код ошибки ответа без статуса: 1050 — таймаут, 1000 — обрыв соединения. */
  error_code?: number
  durationMs?: number
}>

export type CorpusCase = Readonly<{
  name: string
  /** Что проверяет случай, одной фразой. */
  about: string
  /** Тело `workflows:` документа Arazzo. */
  workflows: string
  /** Строки `x-capacitylab-load` после обязательных ключей. */
  load?: string
  /** Workflow смеси (по умолчанию первый в `workflows`). */
  mix?: readonly string[]
  data?: Readonly<Record<string, string>>
  secrets?: Readonly<Record<string, string>>
  /** Какой workflow идёт одну итерацию: из смеси или роль `setup`/`teardown`. */
  run: string
  /** exec.scenario.iterationInTest: номер итерации workflow во всём прогоне (вход `iteration`). */
  iteration?: number
  /** exec.scenario.iterationInInstance: номер на этом генераторе (строки `row sequential`); по умолчанию = iteration. */
  iterationInInstance?: number
  setupOutputs?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  responses: readonly CorpusResponse[]
}>

const target = "{$sourceDescriptions.target.url}"
const op = (path: string, method: string) => `${target}#/paths/${path.replaceAll("/", "~1")}/${method}`
const json = (value: unknown) => JSON.stringify(value)
const ok = (body: unknown, headers: Record<string, string> = {}): CorpusResponse => ({
  status: 200,
  headers: { "Content-Type": "application/json", ...headers },
  body: json(body),
})

export const corpusCases: readonly CorpusCase[] = [
  {
    name: "chain-token-and-row",
    about:
      "Секрет в теле входа, строка данных по порядку, токен из ответа в заголовке, id из ответа в пути с кодированием, литерал в запросе.",
    workflows: `
  - workflowId: order
    summary: "Log in and open an order"
    inputs: {type: object, properties: {user: {type: object}, password: {type: string}}}
    steps:
      - stepId: login
        operationPath: "${op("/api/login", "post")}"
        requestBody:
          contentType: "application/json"
          payload: {email: "$inputs.user#/email", password: "$inputs.password", remember: true}
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs: {token: "$response.body#/token", order: "$response.body#/orders/1"}
      - stepId: open
        operationPath: "${op("/api/orders/{id}", "get")}"
        parameters:
          - {name: id, in: path, value: "$steps.login.outputs.order#/id"}
          - {name: view, in: query, value: "full name"}
          - {name: Authorization, in: header, value: "Bearer {$steps.login.outputs.token}"}
        successCriteria: [{condition: "$statusCode == 200"}]`,
    load: `  secrets: [SHOP_PASSWORD]
  inputs:
    order:
      user: {kind: row, data: users, order: sequential}
      password: {kind: secret, name: SHOP_PASSWORD}`,
    data: { "users.csv": "email\na@example.com\nb@example.com\n" },
    secrets: { SHOP_PASSWORD: "pa55-word" },
    run: "order",
    iteration: 1,
    responses: [ok({ token: "t-123", orders: [{ id: 7 }, { id: "A 9ü" }] }), ok({ id: "A 9ü" })],
  },
  {
    name: "path-value-with-slash-fails",
    about: "Значение пути со слешем из ответа отклоняется до запроса: шаг провален без запроса.",
    workflows: `
  - workflowId: open
    summary: "List and open"
    steps:
      - stepId: list
        operationPath: "${op("/api/orders", "get")}"
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs: {id: "$response.body#/0/id"}
      - stepId: order
        operationPath: "${op("/api/orders/{id}", "get")}"
        parameters: [{name: id, in: path, value: "$steps.list.outputs.id"}]
        successCriteria: [{condition: "$statusCode == 200"}]`,
    run: "open",
    responses: [ok([{ id: "A/9" }])],
  },
  {
    name: "failed-status-skips-rest",
    about: "Неожиданный статус проваливает шаг (класс — сам статус 503), остальные шаги не идут.",
    workflows: `
  - workflowId: cart
    summary: "Open the cart and pay"
    steps:
      - stepId: cart
        operationPath: "${op("/api/cart", "get")}"
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: pay
        operationPath: "${op("/api/pay", "post")}"
        successCriteria: [{condition: "$statusCode == 201"}]`,
    run: "cart",
    responses: [{ status: 503, body: "busy" }],
  },
  {
    name: "status-alternatives-and-criteria",
    about:
      "Статус из двух, критерии по телу и заголовку: строки без учёта регистра, числовые строки как числа, != null.",
    workflows: `
  - workflowId: search
    summary: "Search"
    steps:
      - stepId: search
        operationPath: "${op("/api/search", "get")}"
        successCriteria:
          - condition: "$statusCode == 200 || $statusCode == 206"
          - condition: "$response.body#/state == 'OK'"
          - condition: "$response.body#/count >= 2"
          - condition: "$response.body#/next != null"
          - condition: "$response.body#/error == null"
          - condition: "$response.header.X-Cache == 'miss'"`,
    run: "search",
    responses: [
      {
        status: 206,
        headers: { "Content-Type": "application/json", "x-cache": "MISS" },
        body: json({ state: "ok", count: "3", next: 0 }),
      },
    ],
  },
  {
    name: "criterion-number-fails",
    about: "Сравнение > с нечисловой строкой не выполняется: шаг провален с классом check.",
    workflows: `
  - workflowId: stock
    summary: "Stock"
    steps:
      - stepId: stock
        operationPath: "${op("/api/stock", "get")}"
        successCriteria:
          - condition: "$statusCode == 200"
          - condition: "$response.body#/left > 0"`,
    run: "stock",
    responses: [ok({ left: "many" })],
  },
  {
    name: "null-is-absent",
    about: "Значение null считается отсутствием: критерий != null на null проваливает шаг.",
    workflows: `
  - workflowId: feed
    summary: "Feed"
    steps:
      - stepId: feed
        operationPath: "${op("/api/feed", "get")}"
        successCriteria:
          - condition: "$statusCode == 200"
          - condition: "$response.body#/items == null"
          - condition: "$response.body#/cursor != null"`,
    run: "feed",
    responses: [ok({ cursor: null })],
  },
  {
    name: "missing-output-fails",
    about: "Выход по несуществующему указателю проваливает шаг, хотя статус ожидаемый.",
    workflows: `
  - workflowId: list
    summary: "List and open"
    steps:
      - stepId: list
        operationPath: "${op("/api/items", "get")}"
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs: {first: "$response.body#/items/0/id"}
      - stepId: item
        operationPath: "${op("/api/items/{id}", "get")}"
        parameters: [{name: id, in: path, value: "$steps.list.outputs.first"}]
        successCriteria: [{condition: "$statusCode == 200"}]`,
    run: "list",
    responses: [ok({ items: [] })],
  },
  {
    name: "non-json-body-output",
    about: "Выход из тела, которое не JSON, проваливает шаг.",
    workflows: `
  - workflowId: list
    summary: "List"
    steps:
      - stepId: list
        operationPath: "${op("/api/items", "get")}"
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs: {all: "$response.body"}`,
    run: "list",
    responses: [{ status: 200, headers: { "Content-Type": "text/html" }, body: "<html>oops</html>" }],
  },
  {
    name: "business-refusal",
    about: "Объявленный отказ (409 с совпавшим телом) — не ошибка: исход refused, дальше не идёт.",
    workflows: `
  - workflowId: buy
    summary: "Reserve and pay"
    steps:
      - stepId: reserve
        operationPath: "${op("/api/reserve", "post")}"
        requestBody: {contentType: "application/json", payload: {sku: "A1"}}
        successCriteria: [{condition: "$statusCode == 201"}]
      - stepId: pay
        operationPath: "${op("/api/pay", "post")}"
        successCriteria: [{condition: "$statusCode == 201"}]`,
    load: `  businessRefusals:
    buy:
      reserve:
        - {id: sold_out, statuses: [409], match: {kind: json_pointer_equals, pointer: "/code", expected: "sold_out"}}`,
    run: "buy",
    responses: [{ status: 409, headers: { "Content-Type": "application/json" }, body: json({ code: "sold_out" }) }],
  },
  {
    name: "refusal-status-without-match",
    about: "Статус отказа, но тело не совпало: это проваленная проверка (класс 409), не отказ.",
    workflows: `
  - workflowId: buy
    summary: "Reserve"
    steps:
      - stepId: reserve
        operationPath: "${op("/api/reserve", "post")}"
        requestBody: {contentType: "application/json", payload: {sku: "A1"}}
        successCriteria: [{condition: "$statusCode == 201"}]`,
    load: `  businessRefusals:
    buy:
      reserve:
        - {id: sold_out, statuses: [409], match: {kind: json_pointer_equals, pointer: "/code", expected: "sold_out"}}`,
    run: "buy",
    responses: [{ status: 409, headers: { "Content-Type": "application/json" }, body: json({ code: "conflict" }) }],
  },
  {
    name: "response-checks",
    about: "Проверки ответа: body_bytes_equals не держится (байты UTF-8, не символы) — шаг провален с классом check.",
    workflows: `
  - workflowId: page
    summary: "Page"
    steps:
      - stepId: page
        operationPath: "${op("/", "get")}"
        successCriteria: [{condition: "$statusCode == 200"}]`,
    load: `  checks:
    page:
      page:
        - {kind: text_contains, expected: "Welcome"}
        - {kind: body_bytes_equals, expected: 3}`,
    run: "page",
    responses: [{ status: 200, headers: { "Content-Type": "text/html" }, body: "<h1>Welcome, Ünal</h1>" }],
  },
  {
    name: "response-checks-hold",
    about: "Проверки ответа держатся (text_contains и body_bytes_equals в байтах UTF-8): итерация завершена.",
    workflows: `
  - workflowId: page
    summary: "Page"
    steps:
      - stepId: page
        operationPath: "${op("/", "get")}"
        successCriteria: [{condition: "$statusCode == 200"}]`,
    load: `  checks:
    page:
      page:
        - {kind: text_contains, expected: "Welcome"}
        - {kind: body_bytes_equals, expected: 23}`,
    run: "page",
    responses: [{ status: 200, headers: { "Content-Type": "text/html" }, body: "<h1>Welcome, Ünal</h1>" }],
  },
  {
    name: "no-response",
    about: "Ответ без статуса с error_code 1000 (обрыв соединения) — класс no_response.",
    workflows: `
  - workflowId: slow
    summary: "Slow"
    steps:
      - stepId: slow
        operationPath: "${op("/api/slow", "get")}"
        successCriteria: [{condition: "$statusCode == 200"}]`,
    run: "slow",
    responses: [{ status: 0, error_code: 1000 }],
  },
  {
    name: "row-sequential-wraps",
    about:
      "row sequential берёт строку по номеру итерации на генераторе по кругу, вход iteration — номер во всём прогоне.",
    workflows: `
  - workflowId: visit
    summary: "Visit"
    inputs: {type: object, properties: {user: {type: object}, n: {type: integer}}}
    steps:
      - stepId: visit
        operationPath: "${op("/api/visit", "get")}"
        parameters:
          - {name: user, in: query, value: "$inputs.user#/email"}
          - {name: n, in: query, value: "$inputs.n"}
        successCriteria: [{condition: "$statusCode == 200"}]`,
    load: `  inputs:
    visit:
      user: {kind: row, data: users, order: sequential}
      n: {kind: iteration}`,
    data: { "users.csv": "email\na@example.com\nb@example.com\nc@example.com\n" },
    run: "visit",
    iteration: 10,
    iterationInInstance: 4,
    responses: [{ status: 200 }],
  },
  {
    name: "own-user-agent",
    about: "Свой User-Agent шага (имя в другом регистре) рядом с User-Agent, который харнесс ставит по умолчанию.",
    workflows: `
  - workflowId: ua
    summary: "UA"
    steps:
      - stepId: ua
        operationPath: "${op("/api/ua", "get")}"
        parameters: [{name: user-agent, in: header, value: "corpus-agent/1"}]
        successCriteria: [{condition: "$statusCode == 200"}]`,
    run: "ua",
    responses: [{ status: 200 }],
  },
  {
    name: "setup-fails",
    about: "Setup с неожиданным статусом: исход failed на шаге, выходов нет.",
    workflows: `
  - workflowId: browse
    summary: "Open a product"
    steps:
      - stepId: view
        operationPath: "${op("/products", "get")}"
        successCriteria: [{condition: "$statusCode == 200"}]
  - workflowId: seed
    summary: "Create test products"
    steps:
      - stepId: create
        operationPath: "${op("/test/products", "post")}"
        successCriteria: [{condition: "$statusCode == 201"}]
        outputs: {ids: "$response.body#/ids"}`,
    load: `  setup: seed`,
    run: "setup",
    responses: [{ status: 500 }],
  },
  {
    name: "teardown",
    about: "Teardown читает выход setup и идёт один раз.",
    workflows: `
  - workflowId: browse
    summary: "Open a product"
    steps:
      - stepId: view
        operationPath: "${op("/products", "get")}"
        successCriteria: [{condition: "$statusCode == 200"}]
  - workflowId: seed
    summary: "Create test products"
    steps:
      - stepId: create
        operationPath: "${op("/test/products", "post")}"
        successCriteria: [{condition: "$statusCode == 201"}]
        outputs: {ids: "$response.body#/ids"}
  - workflowId: cleanup
    summary: "Delete test products"
    inputs: {type: object, properties: {ids: {type: array}}}
    steps:
      - stepId: remove
        operationPath: "${op("/test/cleanup", "delete")}"
        parameters: [{name: first, in: query, value: "$inputs.ids#/0"}]
        successCriteria: [{condition: "$statusCode == 204"}]`,
    load: `  setup: seed
  teardown: cleanup
  inputs:
    cleanup:
      ids: {kind: setup, from: "$steps.create.outputs.ids"}`,
    run: "teardown",
    setupOutputs: { create: { ids: ["p1", "p2"] } },
    responses: [{ status: 204 }],
  },
  {
    name: "structured-refusal",
    about:
      "Объявленный отказ в структурном workflow завершает итерацию с исходом refused: onFailure (retry) не запускается, запрос один.",
    workflows: `
  - workflowId: buy
    summary: "Reserve with retries"
    steps:
      - stepId: reserve
        operationPath: "${op("/api/reserve", "post")}"
        requestBody: {contentType: "application/json", payload: {sku: "A1"}}
        successCriteria: [{condition: "$statusCode == 201"}]
        onFailure: [{name: again, type: retry, retryAfter: 0, retryLimit: 2}]`,
    load: `  businessRefusals:
    buy:
      reserve:
        - {id: sold_out, statuses: [409]}`,
    run: "buy",
    responses: [{ status: 409 }],
  },
  {
    name: "structured-refusal-in-call",
    about:
      "Отказ в вызванном workflow завершает итерацию: ни onFailure шага-вызова, ни failureActions вызывающего не запускаются, запрос один.",
    workflows: `
  - workflowId: buy
    summary: "Buy through a call"
    failureActions: [{name: whole, type: retry, retryAfter: 0, retryLimit: 2}]
    steps:
      - stepId: hold
        workflowId: hold
        onFailure: [{name: again, type: retry, retryAfter: 0, retryLimit: 2}]
      - stepId: pay
        operationPath: "${op("/api/pay", "post")}"
        successCriteria: [{condition: "$statusCode == 200"}]
  - workflowId: hold
    summary: "Reserve"
    steps:
      - stepId: reserve
        operationPath: "${op("/api/reserve", "post")}"
        successCriteria: [{condition: "$statusCode == 201"}]`,
    load: `  businessRefusals:
    hold:
      reserve:
        - {id: sold_out, statuses: [409]}`,
    mix: ["buy"],
    run: "buy",
    responses: [{ status: 409 }],
  },
  {
    name: "csrf-form-login-cookies",
    about:
      "Токен из HTML по XPath, форма urlencoded с секретом, ответ 302 и cookie из Set-Cookie на следующих запросах.",
    workflows: `
  - workflowId: account
    summary: "Log in through the form"
    inputs: {type: object, properties: {password: {type: string}}}
    steps:
      - stepId: loginPage
        operationPath: "${op("/accounts/login/", "get")}"
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs:
          csrf: {context: "$response.body", selector: "//input[@name='csrfmiddlewaretoken']/@value", type: xpath}
      - stepId: login
        operationPath: "${op("/accounts/login/", "post")}"
        parameters:
          - {name: Referer, in: header, value: "https://shop.example.com/accounts/login/"}
        requestBody:
          contentType: "application/x-www-form-urlencoded"
          payload:
            - {name: csrfmiddlewaretoken, value: "$steps.loginPage.outputs.csrf"}
            - {name: username, value: "load test+1@example.com"}
            - {name: password, value: "$inputs.password"}
        successCriteria: [{condition: "$statusCode == 302"}]
      - stepId: me
        operationPath: "${op("/account/", "get")}"
        successCriteria: [{condition: "$statusCode == 200"}]`,
    load: `  secrets: [SHOP_PASSWORD]
  inputs:
    account:
      password: {kind: secret, name: SHOP_PASSWORD}`,
    secrets: { SHOP_PASSWORD: "s3cret & more" },
    run: "account",
    responses: [
      {
        status: 200,
        headers: { "Content-Type": "text/html", "Set-Cookie": "csrftoken=c1; Path=/" },
        body: `<html><!-- <input name="csrfmiddlewaretoken" value="comment"> --><form><input type="hidden" name="csrfmiddlewaretoken" value="tok&amp;en-1"></form></html>`,
      },
      { status: 302, headers: { Location: "/account/", "Set-Cookie": "sessionid=s9; Path=/; HttpOnly" } },
      { status: 200, headers: { "Content-Type": "text/html" }, body: "<p>hi</p>" },
    ],
  },
  {
    name: "request-and-response-expressions",
    about: "Выходы из того, что шаг отправил ($request.*, $url, $method), и из ответа ($statusCode, заголовок).",
    workflows: `
  - workflowId: create
    summary: "Create and follow"
    steps:
      - stepId: create
        operationPath: "${op("/api/things", "post")}"
        parameters:
          - {name: q, in: query, value: "a b&c"}
          - {name: X-Tenant, in: header, value: "acme"}
        requestBody: {contentType: "application/json", payload: {name: "lamp", tags: ["x"]}}
        successCriteria: [{condition: "$statusCode == 201"}]
        outputs:
          sentQuery: "$request.query.q"
          sentTenant: "$request.header.x-tenant"
          sentName: "$request.body#/name"
          url: "$url"
          method: "$method"
          status: "$statusCode"
          location: "$response.header.location"
      - stepId: follow
        operationPath: "${op("/api/things/{name}", "put")}"
        parameters:
          - {name: name, in: path, value: "$steps.create.outputs.sentName"}
          - {name: X-From, in: header, value: "{$steps.create.outputs.method} {$steps.create.outputs.status} {$steps.create.outputs.location}"}
        requestBody:
          contentType: "application/json"
          payload: {query: "$steps.create.outputs.sentQuery", tenant: "$steps.create.outputs.sentTenant", url: "$steps.create.outputs.url"}
        successCriteria: [{condition: "$statusCode == 200"}]`,
    run: "create",
    responses: [{ status: 201, headers: { Location: "/api/things/lamp" } }, { status: 200 }],
  },
  {
    name: "timeout-and-no-response",
    about: "Ответ без статуса с error_code 1050 — класс timeout.",
    workflows: `
  - workflowId: slow
    summary: "Slow"
    steps:
      - stepId: slow
        operationPath: "${op("/api/slow", "get")}"
        successCriteria: [{condition: "$statusCode == 200"}]`,
    run: "slow",
    responses: [{ status: 0, error_code: 1050 }],
  },
  {
    name: "json-replacements-and-literals",
    about: "Подстановки в тело по указателю и в строке, числа и булевы остаются собой, querystring целиком.",
    workflows: `
  - workflowId: quote
    summary: "Quote"
    inputs: {type: object, properties: {n: {type: integer}, ref: {type: string}}}
    steps:
      - stepId: quote
        operationPath: "${op("/api/quote", "post")}"
        parameters:
          - {name: q, in: querystring, value: "a=1&b=two&b=3"}
        requestBody:
          contentType: "application/json; charset=utf-8"
          payload: {items: [{id: 0, qty: 1}], note: "n-{$inputs.n}", ref: "placeholder", gift: false}
          replacements:
            - {target: "/items/0/id", value: "$inputs.n"}
            - {target: "/ref", value: "$inputs.ref"}
        successCriteria: [{condition: "$statusCode == 200"}]`,
    load: `  inputs:
    quote:
      n: {kind: iteration}
      ref: {kind: template, parts: ["order-", "$inputs.n", "-x"]}`,
    run: "quote",
    iteration: 7,
    responses: [{ status: 200 }],
  },
  {
    name: "querystring-encoded",
    about:
      "in: querystring — литерал и значение из ответа: пробел, не-ASCII, |[] и одинокий % уходят в %XX (RFC 3986), &=+ и готовые %XX как есть.",
    workflows: `
  - workflowId: search
    summary: "Search"
    steps:
      - stepId: first
        operationPath: "${op("/api/search", "get")}"
        parameters:
          - {name: q, in: querystring, value: "q=two words&tag=a|b&name=ü€&pct=100%&ok=%41+b&c=[1]&s=/x?y:@!'*"}
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs:
          name: $request.query.name
          tag: $request.query.tag
          next: $response.body#/next
      - stepId: more
        operationPath: "${op("/api/more", "get")}"
        parameters:
          - {name: q, in: querystring, value: "$steps.first.outputs.next"}
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs:
          sentQ: $request.query.q
          url: $url`,
    run: "search",
    responses: [ok({ next: 'page=2&q=a b"c<d>{e}^' }), { status: 200 }],
  },
  {
    name: "querystring-encoder-edges",
    about:
      "Края кодирования: %2f остаётся, одинокий % и %4 в конце — %25, эмодзи и \\t — %XX; одинокий суррогат из ответа — U+FFFD (%EF%BF%BD) и в querystring, и в in: query.",
    workflows: `
  - workflowId: edges
    summary: "Edges"
    steps:
      - stepId: first
        operationPath: "${op("/api/edge", "get")}"
        parameters:
          - {name: q, in: querystring, value: "a=%2f&c=%&d=😀&b=%4"}
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs:
          next: $response.body#/next
          word: $response.body#/word
      - stepId: second
        operationPath: "${op("/api/second", "get")}"
        parameters:
          - {name: q, in: querystring, value: "$steps.first.outputs.next"}
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: third
        operationPath: "${op("/api/third", "get")}"
        parameters:
          - {name: w, in: query, value: "$steps.first.outputs.word"}
        successCriteria: [{condition: "$statusCode == 200"}]`,
    run: "edges",
    responses: [ok({ next: "t=x\ty&s=\ud800&p=\udc00z&e=😀%", word: "\udbff!" }), { status: 200 }, { status: 200 }],
  },
  {
    name: "cookie-parameter-over-jar",
    about:
      "Параметр in: cookie перекрывает cookie из Set-Cookie с тем же именем, другая cookie из Set-Cookie остаётся.",
    workflows: `
  - workflowId: prefs
    summary: "Prefs"
    steps:
      - stepId: hello
        operationPath: "${op("/api/hello", "get")}"
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: seen
        operationPath: "${op("/api/seen", "get")}"
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: prefs
        operationPath: "${op("/api/prefs", "get")}"
        parameters: [{name: lang, in: cookie, value: "fr"}]
        successCriteria: [{condition: "$statusCode == 200"}]`,
    run: "prefs",
    responses: [
      { status: 200, headers: { "Set-Cookie": "lang=en; Path=/" } },
      { status: 200, headers: { "Set-Cookie": "seen=1" } },
      { status: 200 },
    ],
  },
  {
    name: "setup-outputs",
    about: "Setup идёт один раз и отдаёт выходы шагов.",
    workflows: `
  - workflowId: browse
    summary: "Open a product"
    inputs: {type: object, properties: {ids: {type: array}}}
    steps:
      - stepId: view
        operationPath: "${op("/products", "get")}"
        parameters: [{name: id, in: query, value: "$inputs.ids#/1"}]
        successCriteria: [{condition: "$statusCode == 200"}]
  - workflowId: seed
    summary: "Create test products"
    steps:
      - stepId: create
        operationPath: "${op("/test/products", "post")}"
        successCriteria: [{condition: "$statusCode == 201"}]
        outputs: {ids: "$response.body#/ids"}`,
    load: `  setup: seed
  inputs:
    browse:
      ids: {kind: setup, from: "$steps.create.outputs.ids"}`,
    run: "setup",
    responses: [{ status: 201, headers: { "Content-Type": "application/json" }, body: json({ ids: ["p1", "p2"] }) }],
  },
  {
    name: "setup-input-in-load",
    about: "Итерация нагрузки читает выход setup целиком и по указателю.",
    workflows: `
  - workflowId: browse
    summary: "Open a product"
    inputs: {type: object, properties: {ids: {type: array}}}
    steps:
      - stepId: view
        operationPath: "${op("/products", "get")}"
        parameters: [{name: id, in: query, value: "$inputs.ids#/1"}]
        successCriteria: [{condition: "$statusCode == 200"}]
  - workflowId: seed
    summary: "Create test products"
    steps:
      - stepId: create
        operationPath: "${op("/test/products", "post")}"
        successCriteria: [{condition: "$statusCode == 201"}]
        outputs: {ids: "$response.body#/ids"}`,
    load: `  setup: seed
  inputs:
    browse:
      ids: {kind: setup, from: "$steps.create.outputs.ids"}`,
    run: "browse",
    setupOutputs: { create: { ids: ["p1", "p2"] } },
    responses: [{ status: 200 }],
  },
  {
    name: "structured-retry",
    about: "onFailure retry: два 503 и успех — итерация завершена, три запроса.",
    workflows: `
  - workflowId: pay
    summary: "Pay with retries"
    steps:
      - stepId: pay
        operationPath: "${op("/api/pay", "post")}"
        successCriteria: [{condition: "$statusCode == 200"}]
        onFailure: [{name: again, type: retry, retryAfter: 0, retryLimit: 3}]`,
    run: "pay",
    responses: [{ status: 503 }, { status: 503 }, ok({ paid: true })],
  },
  {
    name: "structured-retry-exhausted",
    about: "onFailure retry сверх retryLimit: итерация провалена на этом шаге.",
    workflows: `
  - workflowId: pay
    summary: "Pay with retries"
    steps:
      - stepId: pay
        operationPath: "${op("/api/pay", "post")}"
        successCriteria: [{condition: "$statusCode == 200"}]
        onFailure: [{name: again, type: retry, retryAfter: 0, retryLimit: 1}]`,
    run: "pay",
    responses: [{ status: 500 }, { status: 500 }],
  },
  {
    name: "structured-goto-poll",
    about: "onSuccess goto по условию на теле: опрос, пока state не done, затем следующий шаг.",
    workflows: `
  - workflowId: job
    summary: "Start a job and poll it"
    steps:
      - stepId: start
        operationPath: "${op("/api/jobs", "post")}"
        successCriteria: [{condition: "$statusCode == 202"}]
        outputs: {id: "$response.body#/id"}
      - stepId: poll
        operationPath: "${op("/api/jobs/{id}", "get")}"
        parameters: [{name: id, in: path, value: "$steps.start.outputs.id"}]
        successCriteria: [{condition: "$statusCode == 200"}]
        onSuccess:
          - name: wait
            type: goto
            stepId: poll
            criteria: [{condition: "$response.body#/state != 'done'"}]
      - stepId: result
        operationPath: "${op("/api/jobs/{id}/result", "get")}"
        parameters: [{name: id, in: path, value: "$steps.start.outputs.id"}]
        successCriteria: [{condition: "$statusCode == 200"}]`,
    run: "job",
    responses: [
      { status: 202, headers: { "Content-Type": "application/json" }, body: json({ id: "j1" }) },
      ok({ state: "running" }),
      ok({ state: "running" }),
      ok({ state: "DONE" }),
      ok({ value: 42 }),
    ],
  },
  {
    name: "structured-end-on-failure",
    about: "onFailure end с условием: провал шага с 404 завершает итерацию, следующий шаг не идёт.",
    workflows: `
  - workflowId: lookup
    summary: "Look up or stop"
    steps:
      - stepId: find
        operationPath: "${op("/api/find", "get")}"
        successCriteria: [{condition: "$statusCode == 200"}]
        onFailure:
          - name: gone
            type: end
            criteria: [{condition: "$statusCode == 404"}]
      - stepId: use
        operationPath: "${op("/api/use", "post")}"
        successCriteria: [{condition: "$statusCode == 200"}]`,
    run: "lookup",
    responses: [{ status: 404 }],
  },
  {
    name: "structured-jsonpath-criterion",
    about: "Критерий JSONPath с context: условие на узлы, а не на истинность значения.",
    workflows: `
  - workflowId: ready
    summary: "Wait until ready"
    steps:
      - stepId: nodes
        operationPath: "${op("/api/nodes", "get")}"
        successCriteria:
          - condition: "$statusCode == 200"
          - context: "$response.body"
            condition: "$.nodes[?@.state == 'ready' && @.load < 0.8]"
            type: jsonpath
        outputs:
          names: {context: "$response.body", selector: "$.nodes[?@.state == 'ready'].name", type: jsonpath}
          first: {context: "$response.body", selector: "$.nodes[0].name", type: jsonpath}
      - stepId: use
        operationPath: "${op("/api/use", "post")}"
        requestBody: {contentType: "application/json", payload: {names: "$steps.nodes.outputs.names", first: "$steps.nodes.outputs.first"}}
        successCriteria: [{condition: "$statusCode == 200"}]`,
    run: "ready",
    responses: [
      ok({
        nodes: [
          { name: "a", state: "busy", load: 0.1 },
          { name: "b", state: "ready", load: 0.5 },
          { name: "c", state: "ready", load: 0.9 },
        ],
      }),
      { status: 200 },
    ],
  },
  {
    name: "structured-nested-workflow",
    about: "Шаг вызывает другой workflow с аргументом и читает его выход.",
    workflows: `
  - workflowId: checkout
    summary: "Log in, then pay"
    steps:
      - stepId: auth
        workflowId: login
        parameters: [{name: user, value: "bob"}]
        outputs: {session: "$outputs.session"}
      - stepId: pay
        operationPath: "${op("/api/pay", "post")}"
        parameters:
          - {name: X-Session, in: header, value: "$steps.auth.outputs.session"}
        successCriteria: [{condition: "$statusCode == 200"}]
  - workflowId: login
    summary: "Log in"
    inputs: {type: object, properties: {user: {type: string}}}
    steps:
      - stepId: signin
        operationPath: "${op("/api/signin", "post")}"
        requestBody: {contentType: "application/json", payload: {user: "$inputs.user"}}
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs: {session: "$response.body#/session"}
    outputs: {session: "$steps.signin.outputs.session"}`,
    mix: ["checkout"],
    run: "checkout",
    responses: [ok({ session: "sess-1" }), { status: 200 }],
  },
  {
    name: "structured-request-budget",
    about: "Бесконечный goto упирается в maxRequests: итерация провалена целиком (failureScope business).",
    workflows: `
  - workflowId: spin
    summary: "Spin"
    steps:
      - stepId: ping
        operationPath: "${op("/api/ping", "get")}"
        successCriteria: [{condition: "$statusCode == 200"}]
        onSuccess: [{name: again, type: goto, stepId: ping}]`,
    load: `  execution:
    limits:
      spin: {maxRequests: 3}
    steps:
      spin:
        ping: {maxVisits: 10}`,
    run: "spin",
    responses: [{ status: 200 }, { status: 200 }, { status: 200 }],
  },
]
