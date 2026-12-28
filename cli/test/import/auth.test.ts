// Вход, который ведёт генератор: digest и подпись JWT из каждого формата; пароль и ключ в папку не попадают.
import { describe, expect, test } from "bun:test"
import { get } from "../../import/limits.js"
import { codes, importText, requestStepsOf, snapshot, type Written } from "./helpers.js"

const PASSWORD = "Qz7-digest-word"
const authOf = (written: Written) => {
  expect(written.checked.problem).toBeUndefined()
  const step = requestStepsOf(written.document)[0]
  expect(get(step, "x-capacitylab-load", "disabled")).toBeUndefined()
  return get(step, "x-capacitylab-load", "auth")
}
const isHidden = (written: Written, value: string) => {
  expect([...written.secrets.values()]).toContain(value)
  const files = Object.values(snapshot(written.dir)).map((text) => Buffer.from(text, "base64").toString())
  expect(files.join("\n") + JSON.stringify(written.report)).not.toContain(value)
}
const digest = { type: "digest", username: "admin", password: { secret: expect.any(String) } }

describe("digest", () => {
  const sources: Readonly<Record<string, () => Written>> = {
    curl: () => importText("curl", { "a.sh": `curl --digest -u 'admin:${PASSWORD}' https://shop.example.com/a` }),
    "curl, флаги наоборот": () =>
      importText("curl", { "a.sh": `curl -u 'admin:${PASSWORD}' --digest https://shop.example.com/a` }),
    k6: () =>
      importText("k6", {
        "a.js": `import http from "k6/http"\nexport default function () { http.get("https://admin:${PASSWORD}@shop.example.com/a", { auth: "digest" }) }\n`,
      }),
    postman: () =>
      importText("postman", {
        "a.json": JSON.stringify({
          info: { schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json", name: "a" },
          item: [
            {
              name: "a",
              request: {
                method: "GET",
                url: "https://shop.example.com/a",
                auth: {
                  type: "digest",
                  digest: [
                    { key: "username", value: "admin" },
                    { key: "password", value: PASSWORD },
                  ],
                },
              },
            },
          ],
        }),
      }),
    jmeter: () =>
      importText("jmeter", {
        "a.jmx": `<?xml version="1.0"?><jmeterTestPlan version="1.2"><hashTree><TestPlan testclass="TestPlan" testname="t"/><hashTree><ThreadGroup testclass="ThreadGroup" testname="g"/><hashTree>
<AuthManager testclass="AuthManager" testname="auth"><collectionProp name="AuthManager.auth_list"><elementProp name="" elementType="Authorization"><stringProp name="Authorization.url">https://shop.example.com/</stringProp><stringProp name="Authorization.username">admin</stringProp><stringProp name="Authorization.password">${PASSWORD}</stringProp><stringProp name="Authorization.mechanism">DIGEST</stringProp></elementProp></collectionProp></AuthManager><hashTree/>
<HTTPSamplerProxy testclass="HTTPSamplerProxy" testname="a"><stringProp name="HTTPSampler.protocol">https</stringProp><stringProp name="HTTPSampler.domain">shop.example.com</stringProp><stringProp name="HTTPSampler.path">/a</stringProp><stringProp name="HTTPSampler.method">GET</stringProp></HTTPSamplerProxy><hashTree/>
</hashTree></hashTree></hashTree></jmeterTestPlan>`,
      }),
  }
  for (const [name, source] of Object.entries(sources))
    test(name, () => {
      const written = source()
      expect(authOf(written)).toEqual(digest)
      expect(codes(written.items)).not.toContain("lost/auth_scheme")
      isHidden(written, PASSWORD)
    })
  test("описание API: имя и пароль — секреты", () => {
    const written = importText("openapi", {
      "a.json": JSON.stringify({
        openapi: "3.1.0",
        info: { title: "t" },
        servers: [{ url: "https://a.example.com" }],
        components: { securitySchemes: { door: { type: "http", scheme: "digest" } } },
        security: [{ door: [] }],
        paths: { "/a": { get: { responses: { "200": { description: "ok" } } } } },
      }),
    })
    expect(authOf(written)).toMatchObject({ type: "digest" })
    expect([...written.secrets.keys()].sort()).toEqual(["DOOR_PASSWORD", "DOOR_USERNAME"])
  })
  test("NTLM остаётся потерей", () => {
    const { items } = importText("curl", { "a.sh": "curl --ntlm -u 'a:b' https://shop.example.com/a" })
    expect(codes(items)).toContain("lost/auth_scheme")
  })
})

describe("JWT из Postman", () => {
  const KEY = "k3y-of-forty-characters-for-hs256-abcdef"
  const token = (fields: Readonly<Record<string, string | boolean>>) =>
    importText("postman", {
      "a.json": JSON.stringify({
        info: { schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json", name: "a" },
        item: [
          {
            name: "a",
            request: {
              method: "GET",
              url: "https://shop.example.com/a",
              auth: { type: "jwt", jwt: Object.entries(fields).map(([key, value]) => ({ key, value })) },
            },
          },
        ],
      }),
    })
  test("подпись, поля и срок", () => {
    const written = token({
      algorithm: "HS256",
      secret: KEY,
      payload: '{"sub": "u-1", "admin": true, "iat": 1700000000, "exp": 1700000600}',
      headerPrefix: "JWT",
    })
    expect(authOf(written)).toEqual({
      type: "jwt",
      alg: "HS256",
      ttl: "600s",
      prefix: "JWT",
      claims: { sub: "u-1", admin: true },
      key: { secret: expect.any(String) },
    })
    isHidden(written, KEY)
  })
  test("короткий ключ и токен в адресе — потеря, шаг выключен", () => {
    const cases: readonly Readonly<Record<string, string>>[] = [
      { secret: "short" },
      { secret: KEY, addTokenTo: "queryParam" },
    ]
    for (const fields of cases) {
      const written = token({ algorithm: "HS256", payload: "{}", ...fields })
      expect(codes(written.items)).toContain("lost/auth_scheme")
      expect(get(requestStepsOf(written.document)[0], "x-capacitylab-load", "disabled")).toBeDefined()
    }
  })
})
