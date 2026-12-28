// Генераторы исходника становятся входами LOAD/ (6.7, 6.11–6.13): строки, счётчики, вымышленные данные, тексты с `$`.
import { describe, expect, test } from "bun:test"
import { get } from "../../import/limits.js"
import { generated, literal, Template, type Generator, type Value } from "../../import/model.js"
import { codes, importPlan, importText, plan, request, requestStepsOf, type Written } from "./helpers.js"

const inputs = (written: Written) =>
  Object.values(get(written.document, "x-capacitylab-load", "inputs") as Record<string, object>)[0]
const k6 = (body: string, head = "") =>
  importText("k6", {
    "s.js": `import http from "k6/http"\n${head}\nexport default function () { http.get(\`https://shop.example.com/?q=${body}\`) }\n`,
  })
const artillery = (query: string) =>
  importText("artillery", {
    "a.yml": `config: {target: https://shop.example.com, phases: [{duration: 10, arrivalRate: 1}]}\nscenarios: [{flow: [{get: {url: "/", qs: {q: "${query}"}}}]}]\n`,
  })
const postman = (query: string) =>
  importText("postman", {
    "c.json": JSON.stringify({
      info: { name: "c", schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
      item: [{ name: "a", request: { method: "GET", url: `https://shop.example.com/?q=${query}` } }],
    }),
  })
const jmeter = (query: string, elements = "") =>
  importText("jmeter", {
    "p.jmx": `<?xml version="1.0"?><jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3"><hashTree>
<TestPlan testclass="TestPlan" testname="t"/><hashTree><ThreadGroup testclass="ThreadGroup" testname="g">${THREADS}</ThreadGroup><hashTree>${elements}
<HTTPSamplerProxy testclass="HTTPSamplerProxy" testname="a"><stringProp name="HTTPSampler.domain">shop.example.com</stringProp><stringProp name="HTTPSampler.path">/?q=${query}</stringProp><stringProp name="HTTPSampler.method">GET</stringProp></HTTPSamplerProxy><hashTree/>
</hashTree></hashTree></hashTree></jmeterTestPlan>`,
  })
const counter = (values: Readonly<Record<string, string>>) =>
  `<CounterConfig testclass="CounterConfig" testname="c">${Object.entries({ "CounterConfig.name": "n", ...values })
    .map(([name, value]) => `<stringProp name="${name}">${value}</stringProp>`)
    .join("")}</CounterConfig><hashTree/>`
/** Пять пользователей по кругу: закрытая модель. */
const THREADS =
  '<stringProp name="ThreadGroup.num_threads">5</stringProp><boolProp name="ThreadGroup.scheduler">true</boolProp><stringProp name="ThreadGroup.duration">60</stringProp><elementProp name="ThreadGroup.main_controller" elementType="LoopController"><stringProp name="LoopController.loops">-1</stringProp></elementProp>'
const LOWER = "abcdefghijklmnopqrstuvwxyz"

describe("случайные строки", () => {
  const cases: readonly (readonly [string, () => Written, object])[] = [
    ["k6 без набора — строчные", () => k6("${randomString(8)}", K6_UTILS), { length: 8, charset: "lower" }],
    ["k6 со своим набором", () => k6("${randomString(4, 'ab1')}", K6_UTILS), { length: 4, chars: "ab1" }],
    ["Artillery", () => artillery("{{ $randomString(12) }}"), { length: 12, charset: "alnum" }],
    ["Postman", () => postman("{{$randomAlphaNumeric}}"), { length: 1, chars: `${LOWER}0123456789` }],
    ["JMeter", () => jmeter("${__RandomString(6,xyz)}"), { length: 6, chars: "xyz" }],
  ]
  for (const [name, run, spec] of cases)
    test(name, () => {
      const written = run()
      expect(written.checked.problem).toBeUndefined()
      expect(codes(written.items)).not.toContain("changed/generator_replaced")
      expect(inputs(written)).toEqual({ random_string: { kind: "string", ...spec } })
    })
  test("длиннее 4096 знаков — запись остаётся", () => {
    expect(codes(k6("${randomString(5000)}", K6_UTILS).items)).toContain("changed/generator_replaced")
  })
})
const K6_UTILS = 'import { randomString } from "https://jslib.k6.io/k6-utils/1.4.0/index.js"'

describe("счётчики", () => {
  test("JMeter: начало, шаг, конец с возвратом, ширина и текст перед числом", () => {
    const written = jmeter(
      "${n}",
      counter({
        "CounterConfig.start": "5",
        "CounterConfig.incr": "2",
        "CounterConfig.end": "99",
        "CounterConfig.format": "user_000",
      }),
    )
    expect(written.checked.problem).toBeUndefined()
    expect(codes(written.items)).not.toContain("changed/counter_replaced")
    expect(inputs(written)).toEqual({ counter: { kind: "counter", start: 5, step: 2, max: 99, onMax: "wrap", pad: 3 } })
    expect(JSON.stringify(requestStepsOf(written.document)[0])).toContain("user_{$inputs.counter}")
  })
  test("JMeter: свой счётчик пользователя", () => {
    const user = { counter: { kind: "counter", start: 1, step: 1, scope: "user" } }
    expect(inputs(jmeter("${__counter(TRUE,)}"))).toEqual(user)
    expect(
      inputs(
        jmeter(
          "${n}",
          counter({ "CounterConfig.start": "1", "CounterConfig.incr": "1", "CounterConfig.per_user": "true" }),
        ),
      ),
    ).toEqual(user)
  })
  test("назад и заново в каждой итерации — запись остаётся", () => {
    for (const [name, value] of [
      ["incr", "-1"],
      ["reset_on_tg_iteration", "true"],
    ] as const)
      expect(codes(jmeter("${n}", counter({ [`CounterConfig.${name}`]: value })).items)).toContain(
        "changed/counter_replaced",
      )
  })
})

describe("вымышленные данные", () => {
  const cases: readonly (readonly [string, () => Written, string])[] = [
    ["Postman", () => postman("{{$randomFirstName}}"), "first_name"],
    ["Artillery fake-data", () => artillery("{{ $randEmail() }}"), "email"],
    [
      "k6 faker",
      () => k6("${faker.phone.number()}", 'import { faker } from "https://esm.sh/@faker-js/faker"'),
      "phone",
    ],
    ["xk6-faker", () => k6("${faker.person.name()}", 'import faker from "k6/x/faker"'), "full_name"],
  ]
  for (const [name, run, type] of cases)
    test(name, () => {
      const written = run()
      expect(written.checked.problem).toBeUndefined()
      expect(codes(written.items)).not.toContain("lost/fake_data")
      expect(inputs(written)).toEqual({ [type]: { kind: "fake", type } })
    })
  test("чему нет пары, остаётся потерей", () => {
    const written = postman("{{$randomBankAccountBic}}")
    expect(codes(written.items)).toContain("lost/fake_data")
  })
})

describe("тексты с $", () => {
  const sent = (value: Value) => {
    const body = { kind: "json" as const, contentType: "application/json", value: { a: new Template(value) } }
    const written = importPlan(plan([request({ method: "POST", body }), request({ name: "other" })]))
    expect(written.checked.problem).toBeUndefined()
    return {
      items: codes(written.items),
      body: get(requestStepsOf(written.document)[0], "requestBody", "payload", "a"),
    }
  }
  const uuid: Generator = { kind: "uuid" }
  test("похожее на ссылку пишется со вторым $", () => {
    for (const [text, written] of [
      ["$5.00", "$5.00"],
      ["$inputs.x", "$$inputs.x"],
      ["{$inputs.x} and {$b}", "{$$inputs.x} and {$$b}"],
      ["$$5", "$$$5"],
      ["$run.id", "$$run.id"],
    ] as const)
      expect(sent(literal(text))).toEqual({ items: ["changed/load_missing"], body: written })
  })
  test("рядом со вставкой", () => {
    expect(sent([...literal("{$a} "), ...generated(uuid), ...literal(" {$b}")]).body).toBe("{$$a} {$inputs.uuid} {$$b}")
    // `${` рядом со вставкой записать нельзя.
    expect(sent([...literal("${a} "), ...generated(uuid)]).items).toContain("lost/literal_dollar")
  })
})
