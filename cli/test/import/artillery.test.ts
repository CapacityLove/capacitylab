// Artillery (6.11): фазы → ступени, шаги, данные, пороги; незнакомый ключ назван, фаза без частоты — ошибка.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fieldsOf, get } from "../../import/limits.js"
import { codes, importText, requestStepsOf, stepsOf, type Written } from "./helpers.js"

const SAMPLES = join(import.meta.dir, "samples/artillery")
const sample = (name: string) => readFileSync(join(SAMPLES, name), "utf8")
const neighbours = { "data/users.csv": sample("data/users.csv") }
const load = (written: Written) => get(written.document, "x-capacitylab-load")
const names = (written: Written, workflow = 0) => requestStepsOf(written.document, workflow).map(({ stepId }) => stepId)
const file = (config: string, flow = "- get: { url: / }") =>
  importText("artillery", {
    "a.yml": `config:\n  target: https://shop.example.com\n${config.replace(/^/gmu, "  ")}\nscenarios:\n  - flow:\n${flow.replace(/^/gmu, "      ")}\n`,
  })
const PHASE = "phases: [{ duration: 10, arrivalRate: 1 }]"

/** Итерации профиля: площадь под ступенями. */
function iterations(profile: unknown): number {
  let from = Number(get(profile, "start"))
  return String(get(profile, "stages"))
    .split(",")
    .reduce((sum, stage) => {
      const [to, seconds] = stage.split(":")
      const area = ((from + Number(to)) / 2) * Number.parseInt(seconds!, 10)
      from = Number(to)
      return sum + area
    }, 0)
}

describe("the shop sample", () => {
  const written = importText("artillery", { "01-shop.yml": sample("01-shop.yml") }, { neighbours })

  test("the folder passes check, the steps go in order", () => {
    expect(written.checked.problem).toBeUndefined()
    expect(names(written, 1)).toEqual(["get_api_products", "product", "post_api_orders", "get_api_products_id"])
    expect(JSON.stringify(written.document)).toContain('"repeat":2')
    expect(get(load(written), "mix")).toEqual({ browse_and_buy: 3, cart: 1 })
    expect(get(load(written), "setup")).toBe("before")
  })

  test("phases: 1650 and 15000 iterations, an environment is a profile", () => {
    expect(get(load(written), "runs", "artillery")).toEqual({
      stages: "50:60s,50:300s",
      start: 5,
      maxVUs: 400,
      gate: { errors: "1%" },
    })
    expect(iterations(get(load(written), "runs", "artillery"))).toBe(1650 + 15_000)
    expect(get(load(written), "runs", "staging")).toEqual({
      rps: 2,
      duration: "30s",
      gate: { errors: "1%" },
    })
    expect(codes(written.items).filter((code) => code === "lost/environments")).toHaveLength(1)
  })

  test("values keep their types, a table and a list are data", () => {
    const text = JSON.stringify(written.document)
    // `qs` у Artillery заменяет query адреса, а не дополняет.
    expect(JSON.stringify(requestStepsOf(written.document, 1)[0]?.["parameters"])).not.toContain('"page"')
    expect(written.files["data/users.json"]).toContain('"age": 31')
    expect(Object.keys(written.files)).toContain("data/city.csv")
    expect(text).toContain("sequential")
    // Число из ответа остаётся числом: вставка без кавычек.
    expect(text).toMatch(/\\"product\\": ?\{\$steps|"product":"\$steps/u)
  })
})

test("ensure is read in both places", () => {
  const slo = { aggregate: { latency: { percentile: "p95", maxMs: 200 } } }
  expect(get(load(file(`${PHASE}\nensure: { p95: 200 }`)), "slo")).toEqual(slo)
  expect(
    get(load(file(`${PHASE}\nplugins: { ensure: { thresholds: [{ http.response_time.p95: 200 }] } }`)), "slo"),
  ).toEqual(slo)
  const conditions = file(
    `${PHASE}\nensure:\n  conditions:\n    - expression: "http.response_time.p95 < 200 and http.response_time.p99 < 900"\n    - expression: "a > 1 or b < 2"`,
  )
  expect(get(load(conditions), "slo")).toEqual(slo)
  expect(codes(conditions.items)).toContain("lost/ensure_expression")
})

describe("phases", () => {
  test("a different rate at the border is a jump, a pause is a zero stage", () => {
    const written = file("phases: [{ duration: 10, arrivalRate: 5 }, { pause: 5 }, { duration: 10, arrivalCount: 40 }]")
    expect(get(load(written), "runs", "artillery")).toEqual({ stages: "5:10s,=0:5s,=4:10s", start: 5 })
    expect(codes(written.items)).toContain("changed/count_became_rate")
    const exact = file("phases: [{ duration: 60, arrivalCount: 40 }]")
    expect(exact.checked.problem).toBeUndefined()
    expect(get(load(exact), "runs", "artillery")).toEqual({ iterations: 40, over: "60s" })
    expect(codes(exact.items)).not.toContain("changed/count_became_rate")
  })

  test("a phase without a rate is refused with the nearest known key", () => {
    expect(() => file("phases: [{ duration: 10, arivalRate: 5 }]")).toThrow(/unknown_key: arivalRate → arrivalRate/u)
  })

  test("an unknown key elsewhere is a loss with a hint", () => {
    const written = file(`${PHASE}\ntarger: x`)
    const [item] = written.items.filter(({ code }) => code === "unknown_key")
    expect(item?.reason).toContain("target")
  })
})

test("a WebSocket scenario is one session", () => {
  const written = importText("artillery", { "02-live.yml": sample("02-live.yml") })
  expect(written.checked.problem).toBeUndefined()
  const [step] = requestStepsOf(written.document)
  expect(get(step, "x-capacitylab-websocket", "messages")).toHaveLength(4)
  expect(codes(written.items)).toContain("changed/websocket_no_expect")
})

test("what has no counterpart is named, its readers are switched off, no key leaks", () => {
  const written = importText("artillery", { "03-hard.yml": sample("03-hard.yml") })
  expect(written.checked.problem).toBeUndefined()
  expect(codes(written.items)).toEqual(
    expect.arrayContaining(["lost/script", "lost/listener", "lost/file_missing", "lost/engine", "lost/condition"]),
  )
  const enabled = requestStepsOf(written.document).filter(
    (step) => get(step, "x-capacitylab-load", "disabled") === undefined,
  )
  expect(enabled.map(({ stepId }) => stepId)).toEqual([
    "get_catalog",
    "post_cart",
    "get_orders",
    "get_api_products_id_2",
    "get_api_products_id_3",
    "get_api_products",
  ])
  expect(JSON.stringify([written.files, written.report])).not.toContain("dd-live-1234567890abcdef")
})

test("probability is a choice, a pause and a list may come from an answer", () => {
  const written = file(
    PHASE,
    `- get: { url: /a, capture: [{ json: "$.wait", as: wait, strict: false }, { json: "$.items", as: items }] }
- think: "{{ wait }}"
- loop: [{ get: { url: "/i/{{ $loopElement.id }}", ifTrue: "wait > 2 && wait != 7" } }]
  over: items
- get: { url: /b }
  probability: 20`,
  )
  expect(written.checked.problem).toBeUndefined()
  const blocks = stepsOf(written.document).map((step) => fieldsOf(step["x-capacitylab-load"]))
  expect(blocks[1]!["pause"]).toEqual({ value: "$steps.get_a.outputs.wait", unit: "s", max: "600s" })
  expect(blocks[2]).toMatchObject({
    foreach: { in: "$steps.get_a.outputs.items", as: "loop_element", to: 1000 },
    steps: [{ "x-capacitylab-load": { when: "($steps.get_a.outputs.wait > 2) && ($steps.get_a.outputs.wait != 7)" } }],
  })
  expect(blocks[3]!["choose"]).toMatchObject([{ weight: 20 }, { weight: 80 }])
  expect(JSON.stringify(written.document)).toContain('"value":"$inputs.loop_element#/id"')
  expect(codes(written.items)).toEqual(["changed/status_assumed"])
})

test("scenarios keep their own values of one variable", () => {
  const written = importText("artillery", {
    "a.yml": `config: { target: "https://shop.example.com", ${PHASE} }
scenarios:
  - { name: one, variables: { sku: first }, flow: [{ get: { url: "/p/{{ sku }}" } }] }
  - { name: two, variables: { sku: second }, flow: [{ get: { url: "/q/{{ sku }}" } }] }
`,
  })
  const text = JSON.stringify(written.document)
  expect(text).toContain("first")
  expect(text).toContain("second")
})
