// Адреса, окружения, вход OAuth2, подготовка пользователя и gRPC: что раньше называлось потерянным.
import { describe, expect, test } from "bun:test"
import { get, listOf } from "../../import/limits.js"
import { codes, importText, requestStepsOf, sourceFile, stepsOf, type Written } from "./helpers.js"

const block = (written: Written) => {
  expect(written.checked.problem).toBeUndefined()
  return get(written.document, "x-capacitylab-load")
}
const lost = (written: Written) => codes(written.items).filter((code) => code.startsWith("lost/"))
const POSTMAN = "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
const postman = (item: unknown[], options: object = {}, more: object = {}) =>
  importText("postman", { "a.json": JSON.stringify({ info: { schema: POSTMAN, name: "a" }, item, ...more }) }, options)

describe("адреса", () => {
  test("curl --resolve, --connect-to, -4", () => {
    const written = importText("curl", {
      "a.sh": `curl -4 --resolve 'Shop.example.com:443:203.0.113.7,[2001:db8::1]' --connect-to 'api.example.com:443:canary.example.com:8443' https://shop.example.com/a`,
    })
    expect(block(written)).toMatchObject({
      hosts: {
        "shop.example.com:443": ["203.0.113.7", "2001:db8::1"],
        "api.example.com:443": "canary.example.com:8443",
      },
      dns: { family: "only4" },
    })
    expect(lost(written)).toEqual([])
  })
  test("разные правила двух команд и маска — потеря", () => {
    const written = importText("curl", {
      "a.sh": "curl -4 https://a.example.com/a\ncurl -6 --resolve '*:443:1.2.3.4' https://a.example.com/b",
    })
    expect(get(block(written), "dns")).toEqual({ family: "only4" })
    expect(lost(written).sort()).toEqual(["lost/host_aliases", "lost/ip_family"])
  })
  test("k6 hosts и dns", () => {
    const written = importText("k6", {
      "a.js": `import http from "k6/http"
export const options = { vus: 1, duration: "10s", hosts: { "shop.example.com": "203.0.113.7", "api.example.com:443": "203.0.113.8:8443", "*.x.example.com": "203.0.113.9" }, dns: { ttl: "1m", select: "roundRobin", policy: "preferIPv6" } }
export default function () { http.get("https://shop.example.com/a") }`,
    })
    expect(block(written)).toMatchObject({
      hosts: { "shop.example.com": "203.0.113.7", "api.example.com:443": "203.0.113.8:8443" },
      dns: { ttl: "60s", select: "roundRobin", family: "prefer6" },
    })
    expect(lost(written)).toEqual(["lost/host_aliases"])
  })
  test("чужой Host уходит заголовком, а имя разрешено", () => {
    const written = importText("curl", { "a.sh": "curl -H 'Host: Shop.example.com' https://10.0.0.7/a" })
    expect(get(block(written), "allowHosts")).toEqual(["shop.example.com"])
    const [step] = requestStepsOf(written.document)
    expect(get(step, "x-capacitylab-load")).toEqual({ host: "shop.example.com" })
    expect(lost(written)).toEqual([])
  })
})

describe("окружения", () => {
  const values = (pairs: Record<string, string>, secret: string[] = []) => ({
    values: Object.entries(pairs).map(([key, value]) => ({
      key,
      value,
      enabled: true,
      type: secret.includes(key) ? "secret" : "default",
    })),
    _postman_variable_scope: "environment",
  })
  const environments = [
    [
      "stage.json",
      { name: "Stage EU", ...values({ base: "https://stage.example.com", key: "St-key-771", n: "1" }, ["key"]) },
    ],
    ["prod.json", { name: "Prod", ...values({ base: "https://www.example.com", key: "Pr-key-992", n: "2" }, ["key"]) }],
  ] as const
  test("Postman: файл среды — окружение", () => {
    const written = postman(
      [
        {
          name: "a",
          request: { method: "GET", url: "{{base}}/a?n={{n}}", header: [{ key: "X-Api-Key", value: "{{key}}" }] },
        },
      ],
      { environments: environments.map(([name, value]) => sourceFile(name, JSON.stringify(value))) },
    )
    const found = get(block(written), "environments")
    const [source] = listOf(get(written.document, "sourceDescriptions"))
    const name = String(get(source, "name"))
    const [secret] = listOf(get(block(written), "secrets")).map(String)
    expect(found).toEqual({
      "stage-eu": { targets: { [name]: "https://stage.example.com" } },
      prod: { targets: { [name]: "https://www.example.com" }, secrets: { [secret!]: `PROD_${secret}` } },
    })
    expect(written.items.filter(({ code }) => code === "environments").map(({ element }) => element)).toEqual([
      "Prod: n",
    ])
    expect(JSON.stringify(written.files)).not.toContain("Pr-key-992")
  })
  test("Artillery: свой адрес и свои фазы", () => {
    const written = importText("artillery", {
      "a.yml": `config:
  target: https://shop.example.com
  phases: [{ duration: 10, arrivalRate: 1 }]
  environments:
    Staging: { target: "https://stage.example.com", phases: [{ duration: 20, arrivalRate: 2 }] }
    other: { target: "https://x.example.com/v2" }
scenarios: [{ flow: [{ get: { url: /a } }] }]`,
    })
    const [source] = listOf(get(written.document, "sourceDescriptions"))
    expect(get(block(written), "environments")).toEqual({
      staging: { targets: { [String(get(source, "name"))]: "https://stage.example.com" }, profile: "staging" },
    })
    expect(lost(written)).toEqual(["lost/environments"])
  })
})

describe("OAuth2", () => {
  const oauth = (settings: Record<string, unknown>) =>
    postman([
      {
        name: "a",
        request: {
          method: "GET",
          url: "https://shop.example.com/a",
          auth: { type: "oauth2", oauth2: Object.entries(settings).map(([key, value]) => ({ key, value })) },
        },
      },
    ])
  const CLIENT = {
    accessTokenUrl: "https://login.example.com/token",
    clientId: "shop",
    clientSecret: "Cl13nt-secret-9",
  }
  test("client_credentials", () => {
    const written = oauth({ ...CLIENT, grant_type: "client_credentials", scope: "read", client_authentication: "body" })
    expect(get(block(written), "allowHosts")).toEqual(["login.example.com"])
    expect(get(requestStepsOf(written.document)[0], "x-capacitylab-load", "auth")).toEqual({
      type: "oauth2",
      grant: "client_credentials",
      tokenUrl: "https://login.example.com/token",
      clientId: "shop",
      clientSecret: { secret: expect.any(String) },
      clientAuth: "body",
      scope: "read",
    })
    expect([...written.secrets.values()]).toContain("Cl13nt-secret-9")
    expect(lost(written)).toEqual([])
  })
  test("password", () => {
    const written = oauth({ ...CLIENT, grant_type: "password_credentials", username: "anna", password: "An-pass-551" })
    expect(get(requestStepsOf(written.document)[0], "x-capacitylab-load", "auth")).toMatchObject({
      grant: "password",
      username: "anna",
      password: { secret: expect.any(String) },
      clientSecret: { secret: expect.any(String) },
    })
    expect(lost(written)).toEqual([])
  })
  test("вход через браузер — потеря", () => {
    expect(lost(oauth({ ...CLIENT, grant_type: "authorization_code" }))).toEqual(["lost/auth_scheme"])
  })
})

const http = (name: string, path: string, more = "") =>
  `<HTTPSamplerProxy testclass="HTTPSamplerProxy" testname="${name}"><stringProp name="HTTPSampler.protocol">https</stringProp><stringProp name="HTTPSampler.domain">shop.example.com</stringProp><stringProp name="HTTPSampler.path">${path}</stringProp><stringProp name="HTTPSampler.method">GET</stringProp></HTTPSamplerProxy><hashTree>${more}</hashTree>`
const jmx = (inside: string) =>
  importText("jmeter", {
    "a.jmx": `<?xml version="1.0"?><jmeterTestPlan version="1.2" jmeter="5.6.3"><hashTree><TestPlan testclass="TestPlan" testname="t"/><hashTree><ThreadGroup testclass="ThreadGroup" testname="g"><stringProp name="ThreadGroup.num_threads">3</stringProp><boolProp name="ThreadGroup.scheduler">true</boolProp><stringProp name="ThreadGroup.duration">60</stringProp><elementProp name="ThreadGroup.main_controller" elementType="LoopController"><intProp name="LoopController.loops">-1</intProp></elementProp></ThreadGroup><hashTree>${inside}</hashTree></hashTree></hashTree></jmeterTestPlan>`,
  })

describe("JMeter", () => {
  test("User Parameters — строка на пользователя", () => {
    const column = (index: number, values: string[]) =>
      `<collectionProp name="${index}">${values.map((value, at) => `<stringProp name="${at}">${value}</stringProp>`).join("")}</collectionProp>`
    const written = jmx(
      `<UserParameters testclass="UserParameters" testname="People"><collectionProp name="UserParameters.names"><stringProp name="0">who</stringProp><stringProp name="1">n</stringProp></collectionProp><collectionProp name="UserParameters.thread_values">${column(1, ["anna", "1"])}${column(2, ["boris", "2"])}</collectionProp></UserParameters><hashTree/>${http("a", "/a/${who}")}`,
    )
    expect(JSON.stringify(get(block(written), "inputs"))).toContain('"scope":"user"')
    expect(written.files["data/People.json"] ?? written.files["data/people.json"]).toBe(
      `${JSON.stringify(
        [
          { who: "anna", n: 1 },
          { who: "boris", n: 2 },
          { who: "anna", n: 1 },
        ],
        null,
        2,
      )}\n`,
    )
    expect(lost(written)).toEqual([])
  })
  test("DNS Cache Manager — hosts", () => {
    const written = jmx(
      `<DNSCacheManager testclass="DNSCacheManager" testname="dns"><collectionProp name="DNSCacheManager.servers"/><collectionProp name="DNSCacheManager.hosts"><elementProp name="shop.example.com" elementType="StaticHost"><stringProp name="StaticHost.Name">shop.example.com</stringProp><stringProp name="StaticHost.Address">203.0.113.7, 203.0.113.8</stringProp></elementProp></collectionProp><boolProp name="DNSCacheManager.isCustomResolver">true</boolProp></DNSCacheManager><hashTree/>${http("a", "/a")}`,
    )
    expect(get(block(written), "hosts")).toEqual({ "shop.example.com": ["203.0.113.7", "203.0.113.8"] })
    expect(lost(written)).toEqual([])
  })
  const extract = `<JSONPostProcessor testclass="JSONPostProcessor" testname="j"><stringProp name="JSONPostProcessor.referenceNames">token</stringProp><stringProp name="JSONPostProcessor.jsonPathExprs">$.token</stringProp><stringProp name="JSONPostProcessor.match_numbers">1</stringProp></JSONPostProcessor><hashTree/>`
  const once = `<OnceOnlyController testclass="OnceOnlyController" testname="Login once"/><hashTree>${http("login", "/login", extract)}</hashTree>`
  const cookies = (clears: boolean) =>
    `<CookieManager testclass="CookieManager" testname="c"><collectionProp name="CookieManager.cookies"/><boolProp name="CookieManager.clearEachIteration">${clears}</boolProp></CookieManager><hashTree/>`
  test("Once Only Controller — подготовка пользователя", () => {
    const written = jmx(`${cookies(false)}${once}${http("a", "/a/${token}")}`)
    const own = get(listOf(get(written.document, "workflows"))[0], "x-capacitylab-load")
    expect(get(own, "user")).toEqual({ keep: ["cookies"], values: { token: null } })
    const [login] = listOf(get(own, "userSetup", "steps"))
    expect(get(login, "stepId")).toBe("login")
    expect(get(login, "x-capacitylab-load", "user")).toEqual({ set: { token: "$steps.login.outputs.token" } })
    const steps = stepsOf(written.document)
    expect(steps.map((step) => get(step, "stepId"))).toEqual(["a"])
    expect(JSON.stringify(steps)).toContain("$user.token")
    expect(codes(written.items)).toContain("changed/once_only")
    expect(lost(written)).toEqual([])
  })
  test("после другого запроса — остаётся в итерации и названо", () => {
    const written = jmx(`${http("first", "/first")}${once}`)
    expect(lost(written)).toEqual(["lost/once_only"])
    expect(requestStepsOf(written.document).map((step) => get(step, "stepId"))).toHaveLength(2)
  })
  test("cookie между итерациями", () => {
    const user = (written: Written) => {
      block(written)
      return get(listOf(get(written.document, "workflows"))[0], "x-capacitylab-load", "user")
    }
    expect(user(jmx(`${cookies(false)}${http("a", "/a")}`))).toEqual({ keep: ["cookies"] })
    expect(user(jmx(`${cookies(true)}${http("a", "/a")}`))).toBeUndefined()
  })
})

describe("k6", () => {
  test.each([
    ["__ITER === 0", "let token\n"],
    ["!token", "let token = null\n"],
  ])("if (%s) — подготовка пользователя", (condition, declared) => {
    const written = importText("k6", {
      "a.js": `import http from "k6/http"
export const options = { vus: 2, duration: "10s" }
${declared}export default function () {
  if (${condition}) { const res = http.post("https://shop.example.com/login"); token = res.json("token") }
  http.get("https://shop.example.com/a", { headers: { Authorization: \`Bearer \${token}\` } })
}`,
    })
    block(written)
    expect(lost(written)).toEqual([])
    expect(JSON.stringify(get(listOf(get(written.document, "workflows"))[0], "x-capacitylab-load"))).toContain(
      "userSetup",
    )
    expect(JSON.stringify(stepsOf(written.document))).toContain("Bearer {$user.token}")
  })
  const PROTO = `syntax = "proto3";
package shop.v1;
import "common/money.proto";
service Cart { rpc Add (AddRequest) returns (AddReply); }
message AddRequest { string sku = 1; int32 item_count = 2; }
message AddReply { string cart_id = 1; common.Money total = 2; }
`
  const MONEY = `syntax = "proto3";\npackage common;\nmessage Money { int64 units = 1; }\n`
  const grpc = (body: string, connect = `{ plaintext: true }`) =>
    importText(
      "k6",
      {
        "a.js": `import grpc from "k6/net/grpc"
import { check } from "k6"
const client = new grpc.Client()
client.load(["protos"], "shop.proto")
export const options = { vus: 1, duration: "10s" }
export default function () {
  if (__ITER == 0) client.connect("cart.example.com:50051", ${connect})
  ${body}
}`,
      },
      { neighbours: { "protos/shop.proto": Buffer.from(PROTO), "protos/common/money.proto": Buffer.from(MONEY) } },
    )
  test("простой вызов gRPC", () => {
    const written =
      grpc(`const res = client.invoke("shop.v1.Cart/Add", { sku: "a", itemCount: 2 }, { metadata: { "x-who": "k6" }, timeout: "2s" })
  check(res, { "status is OK": (r) => r && r.status === grpc.StatusOK, "has a cart": (r) => r.message.cartId !== "" })
  client.invoke("shop.v1.Cart/Add", { sku: res.message.cartId })
  client.close()`)
    expect(written.checked.problem).toBeUndefined()
    const [first, second] = requestStepsOf(written.document)
    expect(get(first, "requestBody")).toEqual({ contentType: "application/grpc", payload: { sku: "a", item_count: 2 } })
    expect(get(first, "x-capacitylab-load", "grpc")).toEqual({ schema: "shop", deadline: "2s" })
    expect(String(get(first, "operationPath"))).toEndWith("#/paths/~1shop.v1.Cart~1Add/post")
    expect(JSON.stringify(second)).toContain("outputs.cart_id")
    expect(JSON.stringify(first)).toContain("$response.body#/cart_id")
    expect(
      Object.keys(written.files)
        .filter((name) => name.startsWith("data/"))
        .sort(),
    ).toEqual(["data/proto/common/money.proto", "data/proto/shop.proto"])
    expect(lost(written)).toEqual([])
  })
  test("другой код успеха; отражение сервера — потеря", () => {
    const missing = grpc(`const res = client.invoke("shop.v1.Cart/Add", { sku: "a" })
  check(res, { "not found": (r) => r.status === grpc.StatusNotFound })`)
    expect(get(requestStepsOf(missing.document)[0], "x-capacitylab-load", "grpc", "ok")).toEqual(["NOT_FOUND"])
    const reflected = importText("k6", {
      "a.js": `import grpc from "k6/net/grpc"
import http from "k6/http"
const client = new grpc.Client()
export default function () {
  client.connect("cart.example.com:50051", { reflect: true })
  client.invoke("shop.v1.Cart/Add", {})
  http.get("https://shop.example.com/a")
}`,
    })
    expect(new Set(lost(reflected))).toEqual(new Set(["lost/engine"]))
  })
})
