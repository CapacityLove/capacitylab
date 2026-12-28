// k6 (6.12): настройки → нагрузка, прямой код → шаги, остальное — потери со строкой; ничего не исполняется.
import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fieldsOf, get, listOf } from "../../import/limits.js"
import { codes, importText, sourceFile, requestStepsOf, stepsOf, type SourceOptions, type Written } from "./helpers.js"

const SAMPLES = join(import.meta.dir, "samples/k6")
const sample = (name: string) => readFileSync(join(SAMPLES, name), "utf8")
const neighbours = { "data/users.json": sample("data/users.json"), "data/goods.csv": sample("data/goods.csv") }
const HEAD = 'import http from "k6/http"\nimport { check, sleep, fail, group } from "k6"\n'

const load = (written: Written) => get(written.document, "x-capacitylab-load")
const run = (body: string, options: SourceOptions = {}) =>
  importText("k6", { "script.js": `${HEAD}export default function () {\n${body}\n}\n` }, options)
/** Настройки без скрипта: минимальный сценарий с ними. */
const settings = (options: unknown) =>
  importText(
    "k6",
    { "script.js": `${HEAD}export default function () { http.get("https://shop.example.com/") }\n` },
    { k6Options: sourceFile("options.json", JSON.stringify(options)) },
  )
const scripts = (written: Written) =>
  written.items
    .filter(({ code }) => code === "script")
    .map(({ origin, element }) => [origin.line, element.split("\n")[0]!])
const names = (written: Written, workflow = 0) => requestStepsOf(written.document, workflow).map(({ stepId }) => stepId)

describe("options", () => {
  const profile = (options: unknown) => get(load(settings(options)), "runs", "k6")
  const one = (spec: unknown) => profile({ scenarios: { a: spec } })

  test("each executor", () => {
    expect(one({ executor: "constant-arrival-rate", rate: 90, timeUnit: "1m", duration: "5m" })).toEqual({
      rps: 1.5,
      duration: "300s",
    })
    expect(
      one({ executor: "ramping-arrival-rate", startRate: 0, stages: [{ duration: "1m30s", target: 30 }], maxVUs: 40 }),
    ).toEqual({ stages: "30:90s", start: 0, maxVUs: 40 })
    expect(one({ executor: "constant-vus", vus: 10, duration: "2m" })).toMatchObject({ users: 10, duration: "120s" })
    // 10 с + 1 мин + 10 с — 80 секунд.
    expect(
      profile({
        stages: [
          { duration: "10s", target: 20 },
          { duration: "1m", target: 20 },
          { duration: "10s", target: 0 },
        ],
        vus: 1,
      }),
    ).toMatchObject({ users: 20, rampUp: "10s", duration: "70s" })
  })

  test("a zero stage is a jump", () => {
    const written = settings({
      scenarios: {
        a: {
          executor: "ramping-arrival-rate",
          startRate: 10,
          stages: [
            { duration: "1m", target: 10 },
            { duration: "0s", target: 50 },
            { duration: "1m", target: 50 },
          ],
        },
      },
    })
    expect(get(load(written), "runs", "k6")).toEqual({ stages: "10:60s,=50:60s", start: 10 })
    expect(codes(written.items)).not.toContain("changed/step_became_ramp")
  })

  test("what a run cannot keep is named: the ninth stop, the eleventh tag, connections and addresses", () => {
    const thresholds = {
      http_req_duration: Array.from({ length: 9 }, (_, n) => ({ threshold: `p(95)<${500 + n}`, abortOnFail: true })),
    }
    const written = settings({
      vus: 1,
      duration: "1m",
      thresholds,
      tags: Object.fromEntries(Array.from({ length: 11 }, (_, n) => [`t${n}`, "x"])),
      noVUConnectionReuse: true,
      blockHostnames: ["ads.example.com"],
      batchPerHost: 2,
    })
    const lost = codes(written.items)
    expect(lost).toContain("lost/too_many_stop_conditions")
    expect(lost).toContain("lost/too_many_tags")
    const elements = written.items.map(({ element }) => element)
    for (const name of ["noVUConnectionReuse", "blockHostnames", "batchPerHost"]) expect(elements).toContain(name)
  })

  test("a number of iterations and waves of users", () => {
    const shared = settings({ vus: 5, iterations: 100 })
    expect(shared.checked.problem).toBeUndefined()
    expect(get(load(shared), "runs", "k6")).toMatchObject({ users: 5, iterations: 100, maxDuration: "600s" })
    expect(one({ executor: "per-vu-iterations", vus: 4, iterations: 3, maxDuration: "2m" })).toMatchObject({
      users: 4,
      iterationsPerUser: 3,
      maxDuration: "120s",
    })
    const waves = settings({
      stages: [
        { duration: "1m", target: 5 },
        { duration: "1m", target: 50 },
        { duration: "0s", target: 10 },
        { duration: "30s", target: 10 },
      ],
    })
    expect(waves.checked.problem).toBeUndefined()
    expect(get(load(waves), "runs", "k6")).toMatchObject({ startUsers: 1, users: ["5:60s", "50:60s", "=10:30s"] })
    expect(codes([...shared.items, ...waves.items]).filter((code) => code.startsWith("lost/"))).toEqual([])
    const long = settings({ stages: Array.from({ length: 70 }, (_, i) => ({ duration: "1s", target: (i % 9) + 1 })) })
    expect(codes(long.items)).toContain("lost/closed_stages")
  })

  test("a time to finish and a least time of an iteration", () => {
    const written = settings({ vus: 5, duration: "1m", minIterationDuration: "2s" })
    expect(written.checked.problem).toBeUndefined()
    expect(get(load(written), "model", "pace")).toBe("2000ms")
    const stop = settings({
      scenarios: { a: { executor: "constant-vus", vus: 2, duration: "1m", gracefulStop: "5s" } },
    })
    expect(stop.checked.problem).toBeUndefined()
    expect(get(load(stop), "runs", "k6", "drain")).toBe("5s")
    expect(codes([...written.items, ...stop.items])).not.toContain("changed/graceful_stop")
    const open = settings({
      minIterationDuration: "2s",
      scenarios: { a: { executor: "constant-arrival-rate", rate: 1, duration: "1m", preAllocatedVUs: 2 } },
    })
    expect(codes(open.items)).toContain("lost/pacing")
  })

  test("what has no counterpart is named", () => {
    const control = settings({ scenarios: { a: { executor: "externally-controlled", vus: 1, duration: "1m" } } })
    expect(control.items.some(({ needs }) => needs === "load-model.live-control")).toBe(true)
  })

  test("different schedules become profiles, their shares keep each rate", () => {
    const written = importText(
      "k6",
      {
        "a.js": `${HEAD}export function one() { http.get("https://shop.example.com/1") }\nexport function two() { http.get("https://shop.example.com/2") }`,
      },
      {
        k6Options: sourceFile(
          "o.json",
          JSON.stringify({
            scenarios: {
              one: { executor: "constant-arrival-rate", rate: 30, duration: "1m", exec: "one" },
              two: { executor: "constant-arrival-rate", rate: 10, duration: "2m", exec: "two", startTime: "30s" },
            },
          }),
        ),
      },
    )
    expect(get(load(written), "mix")).toEqual({ one: 30, two: 10 })
    expect(get(load(written), "runs")).toEqual({
      one: { rps: 40, duration: "60s" },
      two: { rps: 40, duration: "120s" },
    })
    expect(codes(written.items)).toEqual(expect.arrayContaining(["changed/scenarios_split", "lost/start_time"]))
    expect(written.checked.problem).toBeUndefined()
  })

  test("the environment of an archive is never read", () => {
    const written = settings({ options: { vus: 1, duration: "1m" }, env: { API_KEY: "live-9f8e7d6c5b4a" } })
    expect(JSON.stringify([written.files, written.report])).not.toContain("live-9f8e7d6c5b4a")
    expect(JSON.stringify(written.report)).not.toContain("API_KEY")
  })
})

describe("samples", () => {
  test("a checkout: steps, outputs, checks, load and thresholds", () => {
    const written = importText("k6", { "01-checkout.js": sample("01-checkout.js") })
    expect(written.checked.problem).toBeUndefined()
    expect(names(written)).toEqual(["post_api_login", "get_api_products", "product", "create_order"])
    expect(get(load(written), "runs", "k6")).toEqual({
      stages: "20:60s,20:180s,0:30s",
      start: 5,
      maxVUs: 200,
      tags: ["team:shop"],
    })
    expect(get(load(written), "slo")).toEqual({
      aggregate: { latency: { percentile: "p95", maxMs: 500 }, errorRatio: 0.01 },
    })
    expect(get(load(written), "stop", "when")).toEqual([{ errors: 0.01 }])
    expect(JSON.stringify(written.files)).not.toContain("S3cret-pass-01")
    expect(scripts(written)).toEqual([])
    const [login, , product] = requestStepsOf(written.document)
    expect(JSON.stringify(login)).toContain("$response.body#/token")
    expect(JSON.stringify(product)).toContain("$steps.get_api_products.outputs.")
  })

  test("data, setup and teardown", () => {
    const written = importText("k6", { "02-users.js": sample("02-users.js") }, { neighbours })
    expect(written.checked.problem).toBeUndefined()
    expect(get(load(written), "setup")).toBe("setup")
    expect(get(load(written), "teardown")).toBe("teardown")
    expect(get(load(written), "model")).toMatchObject({ kind: "closed", users: 20, maxRate: 20 })
    expect(Object.keys(written.files).filter((name) => name.startsWith("data/"))).toHaveLength(1)
    expect(JSON.stringify(written.document)).toContain("sequential")
    expect(scripts(written)).toEqual([])
  })

  test("what only a run knows is lost with its line and never enabled", () => {
    const written = importText("k6", { "03-branches.js": sample("03-branches.js") })
    expect(scripts(written)).toEqual([
      [12, 'const signature = sign("payload")'],
      [14, 'ws.connect("wss://shop.example.com/live", null, function (socket) {'],
    ])
    const signed = requestStepsOf(written.document)[2]
    expect(get(signed, "x-capacitylab-load", "disabled")).toBeDefined()
    expect(written.checked.problem).toBeUndefined()
  })

  test("conditions, random choices, early returns and lists become blocks", () => {
    const at = (path: string) => `http.get("https://shop.example.com/${path}")`
    const written = run(
      [
        `const cart = ${at("cart")}`,
        `if (cart.json("total") > 100 && cart.json("coupon")) { ${at("discount")} } else { ${at("full")} }`,
        `if (Math.random() < 0.25) { ${at("rare")} }`,
        `if (cart.status === 404) { ${at("create")} }`,
        `for (const item of cart.json("items")) { http.get(\`https://shop.example.com/i/\${item.id}\`) }`,
        `if (cart.json("total") === 0) return`,
        at("pay"),
      ].join("\n"),
    )
    expect(written.checked.problem).toBeUndefined()
    expect(scripts(written)).toEqual([])
    expect(names(written)).toEqual([
      "get_cart",
      "get_discount",
      "get_full",
      "get_rare",
      "get_create",
      "get_i_id",
      "get_pay",
    ])
    const blocks = stepsOf(written.document).map((step) => fieldsOf(step["x-capacitylab-load"]))
    expect(blocks.map(({ steps: _, choose: __, ...settings }) => settings)).toEqual([
      { expectedStatuses: ["200..399", 404] },
      { when: "($steps.get_cart.outputs.total > 100) && ($fn.exists($steps.get_cart.outputs.coupon) == true)" },
      { when: "$steps.when.outcome == 'skipped'" },
      {},
      { when: "$steps.get_cart.outputs.status == 404" },
      { foreach: { in: "$steps.get_cart.outputs.items", as: "item", to: 1000 } },
      { when: "!($steps.get_cart.outputs.total == 0)" },
    ])
    expect(blocks[3]!["choose"]).toMatchObject([
      { name: "then", weight: 25 },
      { name: "otherwise", weight: 75 },
    ])
  })

  test("equal schedules are weights, thresholds keep their scope", () => {
    const written = importText("k6", { "04-mixed.js": sample("04-mixed.js") })
    expect(written.checked.problem).toBeUndefined()
    expect(get(load(written), "mix")).toEqual({ browse: 15, buy: 5 })
    expect(get(load(written), "runs", "k6")).toMatchObject({ rps: 2, duration: "300s" })
    expect(get(load(written), "stop", "when")).toEqual([
      { p99: "900ms", workflows: ["buy"] },
      { p95: "700ms", operations: ["cart"] },
    ])
    expect(names(written)).toHaveLength(3)
    expect(scripts(written).map(([line]) => line)).toEqual([])
  })

  test("a user's number and row of his own need a closed model", () => {
    const script = (options: string) =>
      importText(
        "k6",
        {
          "s.js": `${HEAD}import { SharedArray } from "k6/data"
const users = new SharedArray("users", () => JSON.parse(open("./data/users.json")))
export const options = ${options}
export default function () { http.get(\`https://shop.example.com/\${users[__VU % users.length].login}?vu=\${__VU}\`) }`,
        },
        { neighbours },
      )
    const closed = script('{ vus: 3, duration: "1m" }')
    expect(closed.checked.problem).toBeUndefined()
    expect(Object.values(fieldsOf(get(load(closed), "inputs", "default")))).toEqual(
      expect.arrayContaining([{ kind: "row", data: "users", order: "sequential", scope: "user" }, { kind: "user" }]),
    )
    expect(JSON.stringify(closed.document)).toContain("$fn.calc($inputs.user + 1)")
    const open = script('{ scenarios: { a: { executor: "constant-arrival-rate", rate: 5, duration: "1m" } } }')
    expect(codes(open.items)).toEqual(expect.arrayContaining(["changed/rows_shared", "changed/user_number_replaced"]))
  })

  test("a table of papaparse and functions with arguments", () => {
    const written = importText("k6", { "05-csv.js": sample("05-csv.js") }, { neighbours })
    expect(written.checked.problem).toBeUndefined()
    expect(names(written)).toHaveLength(2)
    expect(get(load(written), "slo")).toEqual({ aggregate: { latency: { percentile: "p50", maxMs: 100 } } })
    expect(codes(written.items)).toContain("lost/threshold")
  })

  test("a hostile file is read, not run", () => {
    const started = performance.now()
    const written = importText("k6", { "06-hostile.js": sample("06-hostile.js") })
    expect(performance.now() - started).toBeLessThan(1000)
    expect(existsSync("/tmp/imported-by-mistake")).toBe(false)
    expect(scripts(written).map(([line]) => line)).toEqual([4, 5])
    expect(names(written)).toEqual(["get_catalog"])
  })
})

describe("forms of the script", () => {
  const GET = 'http.get("https://shop.example.com/a")'
  test.each<[string, string, readonly string[], readonly number[]]>([
    [
      "a condition of the environment",
      `if (__ENV.FULL === "1") { ${GET} } else { http.get("https://shop.example.com/b") }`,
      ["get_b"],
      [],
    ],
    ["a switch", `switch (__VU) { case 1: ${GET} }\nhttp.get("https://shop.example.com/b")`, ["get_b"], [4]],
    ["try and catch", `try { ${GET} } catch (e) {}\nhttp.get("https://shop.example.com/b")`, ["get_b"], [4]],
    [
      "a loop over literals",
      `for (const id of [1, 2]) { http.get(\`https://shop.example.com/a/\${id}\`) }`,
      ["get_a_id", "get_a_id_2"],
      [],
    ],
    ["a deep chain of functions", `const f = (n) => n === 0 ? null : f(n - 1)\nf(9)\n${GET}`, ["get_a"], [5]],
    [
      "a request object",
      `http.request("PUT", "https://shop.example.com/a", "x", { headers: { "Content-Type": "text/plain" } })`,
      ["put_a"],
      [],
    ],
    ["an unknown address", `http.get(makeUrl())\n${GET}`, ["get_a"], [4]],
    [
      "a guarded return",
      `const r = ${GET}\nif (r.status !== 200) return\nhttp.get("https://shop.example.com/b")`,
      ["get_a", "get_b"],
      [],
    ],
    [
      "asynchronous requests",
      `const r = await http.asyncRequest("GET", "https://shop.example.com/a")\ncheck(r, { ok: (x) => x.status === 200 })`,
      ["get_a"],
      [],
    ],
  ])("%s", (_name, body, steps, lines) => {
    const written = importText(
      "k6",
      { "script.js": `${HEAD}export default ${body.includes("await") ? "async " : ""}function () {\n${body}\n}` },
      { env: { FULL: "0" } },
    )
    expect(names(written)).toEqual([...steps])
    expect(scripts(written).map(([line]) => line)).toEqual([...lines])
    expect(written.checked.problem).toBeUndefined()
  })

  test("checks are soft unless a failure ends the iteration", () => {
    const checks = (written: Written) => JSON.stringify(get(load(written), "checks"))
    const soft = run(`const r = http.get("https://shop.example.com/a"); check(r, { x: (r) => r.json("ok") === true })`)
    expect(checks(soft)).toContain('"severity":"warn"')
    const hard = run(
      `const r = http.get("https://shop.example.com/a"); check(r, { x: (r) => r.json("ok") === true }) || fail("no")`,
    )
    expect(checks(hard)).not.toContain("severity")
  })

  test("a value made once is one input, a value made on each pass is several", () => {
    const inputs = (body: string) =>
      Object.keys(fieldsOf(get(load(run(body)), "inputs", "default"))).filter((name) => name.startsWith("uuid"))
    const post =
      'http.post("https://shop.example.com/a", JSON.stringify({ id }), { headers: { "Content-Type": "application/json" } })'
    expect(inputs(`const id = crypto.randomUUID()\n${post}\n${post}`)).toHaveLength(1)
    expect(inputs(`for (let i = 0; i < 3; i++) { const id = crypto.randomUUID()\n${post} }`)).toHaveLength(3)
  })

  test("TypeScript, a script without the function and settings without requests are refused", () => {
    expect(() => importText("k6", { "a.ts": "const a: number = 1" })).toThrow(/k6_typescript|TypeScript/u)
    expect(() => importText("k6", { "a.js": 'import http from "k6/http"\nexport function other() {}' })).toThrow(
      /other/u,
    )
    expect(() => importText("k6", { "options.json": '{"vus":1,"duration":"1m"}' })).toThrow(/--requests/u)
  })
  test("a script that unfolds without end is refused quickly", () => {
    const calls = (name: string) => `${name}();`.repeat(300)
    const script = `import http from "k6/http"\nfunction c(){${"http.get('https://shop.example.com/a');".repeat(50)}}\nfunction b(){${calls("c")}}\nfunction a(){${calls("b")}}\nexport default function(){${calls("a")}}`
    expect(() => importText("k6", { "a.js": script })).toThrow(/too many steps/u)
  })
})

describe("--requests and archives", () => {
  test("the load of k6 over the requests of a recording", () => {
    const har = readFileSync(join(import.meta.dir, "samples/har/chrome.har"), "utf8")
    const written = importText(
      "k6",
      {
        "options.json": JSON.stringify({
          scenarios: { a: { executor: "constant-arrival-rate", rate: 7, duration: "1m" } },
        }),
      },
      { requests: sourceFile("run.har", har) },
    )
    expect(get(load(written), "runs", "k6")).toEqual({ rps: 7, duration: "60s" })
    expect(codes(written.items)).toContain("changed/single_path")
    expect(listOf(get(written.document, "workflows")).length).toBeGreaterThan(0)
  })

  test("only metadata.json and data of a tar are read", () => {
    const entry = (name: string, content: string) => {
      const header = Buffer.alloc(512)
      header.write(name, 0)
      header.write(Buffer.byteLength(content).toString(8).padStart(11, "0"), 124)
      header.write("0", 156)
      header.write("ustar", 257)
      const body = Buffer.alloc(Math.ceil(Buffer.byteLength(content) / 512) * 512)
      body.write(content)
      return Buffer.concat([header, body])
    }
    const archive = Buffer.concat([
      entry("../../etc/passwd", "no"),
      entry(
        "metadata.json",
        JSON.stringify({ type: "js", options: { vus: 3, duration: "1m" }, env: { TOKEN: "live-token-123" } }),
      ),
      entry("data", `${HEAD}export default function () { http.get("https://shop.example.com/a") }`),
      Buffer.alloc(1024),
    ])
    const written = importText("k6", { "archive.tar": archive })
    expect(names(written)).toEqual(["get_a"])
    expect(get(load(written), "model")).toMatchObject({ users: 3 })
    expect(JSON.stringify(written.files)).not.toContain("live-token-123")
    expect(() => importText("k6", { "cut.tar": archive.subarray(0, 700) })).toThrow(/tar|archive/u)
  })
})

describe("what the review of the importer found", () => {
  const at = (path: string) => `http.get("https://shop.example.com/${path}")`
  const flows = (written: Written) =>
    listOf(get(written.document, "workflows")).map((_, index) => ({
      weight: Object.values(fieldsOf(get(load(written), "mix")))[index],
      steps: names(written, index),
    }))

  test("a pause next to a random choice stays in every branch", () => {
    const written = run(`if (Math.random() < 0.5) { ${at("a")} } else { ${at("b")} }\nsleep(5)`)
    expect(written.checked.problem).toBeUndefined()
    expect(flows(written)).toHaveLength(2)
    expect(JSON.stringify(written.document).match(/"5s"/gu)).toHaveLength(2)
  })

  test("else if on the same draw shares what is left of it", () => {
    const written = run(
      `const r = Math.random() * 100\n${at("first")}\nif (r < 30) { ${at("a")} } else if (r < 60) { ${at("b")} } else { ${at("c")} }`,
    )
    expect(written.checked.problem).toBeUndefined()
    const text = JSON.stringify(written.document)
    expect(text).toContain('"weight":4286')
    expect(text).toContain('"weight":5714')
    expect(scripts(written)).toEqual([])
  })

  test("a second condition on a used draw is reported, not drawn again", () => {
    const written = run(
      `const r = Math.random()\nif (r < 0.5) { ${at("a")} }\nif (r >= 0.5) { ${at("b")} }\n${at("c")}`,
    )
    expect(scripts(written)).toHaveLength(1)
  })

  test("one random number is one value everywhere", () => {
    const written = importText("k6", {
      "script.js": `${HEAD}import { randomIntBetween } from "https://jslib.k6.io/k6-utils/1.4.0/index.js"
export default function () {
  const id = randomIntBetween(1, 1000)
  http.get(\`https://shop.example.com/item/\${id}\`)
  http.get(\`https://shop.example.com/cart?item=\${id}\`)
}
`,
    })
    const [inputs] = Object.values(fieldsOf(get(load(written), "inputs")))
    expect(Object.keys(fieldsOf(inputs))).toHaveLength(1)
  })

  test("a loop that carries a value from pass to pass is reported", () => {
    const written = run(
      `let next = ""\nfor (let i = 0; i < 5; i++) { const r = http.get(\`https://shop.example.com/x?c=\${next}\`); next = r.json("next") }\n${at("end")}`,
    )
    expect(scripts(written)).toHaveLength(1)
    const plain = run(
      `let r\nfor (let i = 0; i < 5; i++) { r = ${at("x")}; check(r, { ok: (one) => one.status === 200 }) }`,
    )
    expect(scripts(plain)).toEqual([])
  })

  test("a cookie written as a header is a cookie", () => {
    const written = run(
      `const token = http.get("https://shop.example.com/login").json("token")\nhttp.get("https://shop.example.com/me", { headers: { Cookie: \`sid=\${token}; lang=en\` } })`,
    )
    const cookies = listOf(get(requestStepsOf(written.document)[1], "parameters")).filter(
      (item) => get(item, "in") === "cookie",
    )
    expect(cookies.map((item) => get(item, "name"))).toEqual(["sid", "lang"])
  })

  test("a schema outside the folder is not taken along", () => {
    const written = importText(
      "k6",
      {
        "script.js": `${HEAD}import grpc from "k6/net/grpc"
const client = new grpc.Client()
client.load(["a/b/c/d/e"], "../../../../../shop.proto")
export default function () { ${at("a")} }
`,
      },
      {
        neighbours: { "a/b/c/d/e/../../../../../shop.proto": 'syntax = "proto3";', "shop.proto": 'syntax = "proto3";' },
      },
    )
    expect(Object.keys(written.files).filter((path) => path.includes(".."))).toEqual([])
  })

  test("a stop condition of a split scenario covers every part of it", () => {
    const written = importText("k6", {
      "script.js": `${HEAD}export const options = {
  scenarios: { buy: { executor: "constant-vus", vus: 2, duration: "10s", exec: "buy" } },
  thresholds: { "http_req_failed{scenario:buy}": [{ threshold: "rate<0.1", abortOnFail: true }] },
}
export function buy() { if (Math.random() < 0.5) { ${at("a")} } else { ${at("b")} } }
`,
    })
    expect(written.checked.problem).toBeUndefined()
    expect(get(load(written), "stop", "when", 0, "workflows")).toHaveLength(2)
  })
})
