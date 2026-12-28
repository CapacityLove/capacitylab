// Настройки сводки в LOAD/ (этап 3): путь значения в план и отказы `check`.
import { afterEach, describe, expect, test } from "bun:test"
import { Result } from "effect"
import { labelWarnings } from "../contracts/step-observations.js"
import { planRefusals } from "../spec.js"
import { requirementsOf } from "../../shared/requirements.js"
import { flowFolder, flowPlan, flowRefusal, removeFlowFolders, request } from "./flow-folder.js"

afterEach(removeFlowFolders)
const own = (settings: Readonly<Record<string, unknown>>) => ({ "x-capacitylab-load": settings })

describe("measure", () => {
  test("a step's level beats the workflow's, the plan carries it on steps", () => {
    const plan = flowPlan({
      workflow: own({ measure: "basic" }),
      steps: [request("home"), request("ready", own({ measure: "off" })), request("buy", own({ measure: "full" }))],
    })
    expect(plan.workflows[0]!.program.steps.map(({ measure }) => measure)).toEqual(["basic", "off", "full"])
    expect(plan.requires).toEqual(["metrics.detail-control"])
    expect([...requirementsOf(flowPlan({})).keys()]).toEqual([])
  })
  test("refusals name the place", () => {
    expect(flowRefusal({ steps: [request("home", own({ measure: "none" }))] })).toContain(
      "/workflows/0/steps/0/x-capacitylab-load/measure",
    )
    const refused = flowRefusal({
      steps: [request("ready", own({ measure: "off" }))],
      load: { stop: { when: [{ p95: "1s", operations: ["ready"] }] } },
    })
    expect(refused).toContain("Every step has measure: off or asks a helper")
    expect(refused).toContain('"ready" has measure: off')
  })
  test("each: operation skips a step that is off", () => {
    const { stopConditions } = flowPlan({
      steps: [request("home"), request("ready", own({ measure: "off" }))],
      load: { stop: { when: [{ p95: "1s", each: "operation" }] } },
    })
    expect(stopConditions!.conditions[0]!.operations).toEqual(["home"])
  })
})

describe("serverTiming", () => {
  test("a step can turn off what the document turned on", () => {
    const plan = flowPlan({
      steps: [request("home"), request("ready", own({ serverTiming: false }))],
      load: { serverTiming: true },
    })
    expect(plan.workflows[0]!.program.steps.map(({ serverTiming }) => serverTiming)).toEqual([true, undefined])
    expect(plan.requires).toEqual(["metrics.server-timing"])
  })
  test("only true or false", () => {
    expect(flowRefusal({ steps: [request("home", own({ serverTiming: "yes" }))] })).toContain("serverTiming")
  })
})

/** Отказ `check`: папка читается, план не сходится. */
const checkRefusal = (parts: Parameters<typeof flowPlan>[0]) =>
  planRefusals(Result.getOrThrow(flowFolder(parts)), "blood").join("\n")
const stepsOf = (parts: Parameters<typeof flowPlan>[0]) => flowPlan(parts).workflows[0]!.program.steps

describe("labels", () => {
  test("a step replaces the workflow's labels; the plan names them, listed ones first", () => {
    const plan = flowPlan({
      workflow: own({ labels: { page: "all" } }),
      steps: [request("home"), request("buy", own({ labels: { tier: "gold", area: 7 } }))],
      load: { labelValues: { tier: ["free", "gold"], unused: ["x"] } },
    })
    expect(plan.workflows[0]!.program.steps.map(({ labels }) => labels)).toEqual([
      { page: "all" },
      { tier: "gold", area: 7 },
    ])
    expect(plan.labels).toEqual([{ name: "tier", values: ["free", "gold"] }, { name: "area" }, { name: "page" }])
    expect(plan.requires).toEqual(["metrics.cardinality", "metrics.labels"])
  })
  test("without labels the plan is as before", () => {
    const plan = flowPlan({ load: { labelValues: { tier: ["free"] } } })
    expect([plan.labels, plan.requires]).toEqual([undefined, undefined])
  })
  test("refusals name the reason", () => {
    const refused = (labels: unknown) => flowRefusal({ steps: [request("home", own({ labels }))] })
    expect(refused({ a: "1", b: "1", c: "1", d: "1", e: "1" })).toContain("labels")
    expect(refused({ Tier: "1" })).toContain("lower-case")
    expect(refused({ status: "1" })).toContain("`status`: the summary already splits")
    expect(refused({ tier: { a: 1 } })).toContain("labels")
    expect(refused({ tier: "$response.body#/tier" })).toContain("record the value as your own metric")
    expect(refused({ tier: "$steps.gone.outputs.x" })).toContain("gone")
  })
  test("too many listed combinations", () => {
    const many = Array.from({ length: 20 }, (_, i) => `v${i}`)
    expect(
      checkRefusal({
        steps: [request("home", own({ labels: { a: "v1", b: "v2" } }))],
        load: { labelValues: { a: many, b: many } },
      }),
    ).toContain("400 combinations, and 64 rows fit")
  })
})

describe("metrics and record", () => {
  const metrics = { cart_total: { kind: "histogram", unit: "By" }, empty: { kind: "rate" } }
  const record = (value: unknown) => request("home", own({ record: [value] }))
  test("a comparison is taken apart, a value stays", () => {
    const plan = flowPlan({
      steps: [
        request(
          "home",
          own({
            record: [
              { metric: "empty", value: "$response.body#/total == 0" },
              { metric: "cart_total", value: "$response.body#/sum", on: "always", labels: { code: "$statusCode" } },
            ],
          }),
        ),
      ],
      load: { metrics },
    })
    expect(plan.workflows[0]!.program.steps[0]!.record).toEqual([
      { metric: "empty", value: "$response.body#/total", op: "==", right: 0 },
      { metric: "cart_total", value: "$response.body#/sum", on: "always", labels: { code: "$statusCode" } },
    ])
    expect(plan.metrics).toEqual([
      { name: "cart_total", kind: "histogram", unit: "By" },
      { name: "empty", kind: "rate" },
    ])
    expect(plan.requires).toEqual(["metrics.cardinality", "metrics.custom", "metrics.labels"])
  })
  test("refusals name the reason", () => {
    const load = { metrics }
    expect(checkRefusal({ steps: [record({ metric: "cart_totl", value: 1 })], load })).toContain(
      "did you mean cart_total",
    )
    expect(flowRefusal({ load: { metrics: { x: { kind: "trend" } } } })).toContain("kind")
    const many = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`m${i}`, { kind: "counter" }]))
    expect(flowRefusal({ load: { metrics: many } })).toContain("metrics")
    expect(
      checkRefusal({
        steps: [request("home", own({ measure: "off", record: [{ metric: "empty", value: true }] })), request("b")],
        load,
      }),
    ).toContain("measure: off and records metrics")
  })
})

test("a label that differs in every iteration is a warning, a listed one is not", () => {
  const inputs = { buy: { n: { kind: "uuid" } } }
  const parts = {
    workflow: { inputs: { type: "object", properties: { n: { type: "string" } } } },
    steps: [request("home", own({ labels: { order: "$inputs.n" } }))],
    load: { inputs },
  }
  expect(labelWarnings([flowPlan(parts)]).join()).toContain("label `order` of buy.home")
  expect(labelWarnings([flowPlan({ ...parts, load: { inputs, labelValues: { order: ["1"] } } })])).toEqual([])
})

describe("metadata", () => {
  test("reads the answer; nine fields are refused", () => {
    const parts = { steps: [request("home", own({ metadata: { order: "$response.body#/id" } }))] }
    expect(stepsOf(parts)[0]!.metadata).toEqual({ order: "$response.body#/id" })
    expect(flowPlan(parts).requires).toEqual(["metrics.metadata"])
    const nine = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`m${i}`, "1"]))
    expect(flowRefusal({ steps: [request("home", own({ metadata: nine }))] })).toContain("metadata")
  })
})

describe("stop limits", () => {
  const conditionsOf = (when: readonly unknown[], parts: Parameters<typeof flowPlan>[0] = {}) =>
    flowPlan({ ...parts, load: { ...parts.load, stop: { when } } })
  const refused = (when: readonly unknown[], parts: Parameters<typeof flowPlan>[0] = {}) =>
    flowRefusal({ ...parts, load: { ...parts.load, stop: { when } } })

  test("percentiles, averages, counts and rates become limits", () => {
    const plan = conditionsOf([
      { name: "tail", "p99.9": "3s", avg: "300ms", max: "10s" },
      { name: "no errors", errors_count: 0 },
      { name: "delivered", requests_rate: { at_least: "1000/s" } },
    ])
    expect(plan.stopConditions!.conditions.map(({ limits }) => limits)).toEqual([
      [
        { metric: "latency", stat: "p99.9", op: "le", value: 3000 },
        { metric: "latency", stat: "avg", op: "le", value: 300 },
        { metric: "latency", stat: "max", op: "le", value: 10_000 },
      ],
      [{ metric: "errors", stat: "count", op: "le", value: 0 }],
      [{ metric: "requests", stat: "rate", op: "ge", value: 1000 }],
    ])
    expect(plan.requires).toEqual(["slo.count-bounds", "slo.percentile-bounds"])
    expect(conditionsOf([{ p99: "3s", errors: "1%" }]).requires).toBeUndefined()
  })
  test("any metric, one side or both", () => {
    const plan = conditionsOf(
      [
        { metric: "tls", stat: "p95", at_most: "100ms" },
        { metric: "custom:empty", stat: "share", under: "2%" },
        { metric: "body_in", stat: "avg", between: ["1KB", "200KiB"] },
        { metric: "wait", stat: "max", over: "1ms", under: "1.5s" },
      ],
      {
        steps: [request("home", own({ record: [{ metric: "empty", value: "$statusCode == 200" }] }))],
        load: { metrics: { empty: { kind: "rate" } } },
      },
    )
    expect(plan.stopConditions!.conditions.map(({ limits }) => limits)).toEqual([
      [{ metric: "tls", stat: "p95", op: "le", value: 100 }],
      [{ metric: "custom:empty", stat: "share", op: "lt", value: 0.02 }],
      [{ metric: "body_in", stat: "avg", op: "between", value: 1000, high: 204_800 }],
      [
        { metric: "wait", stat: "max", op: "lt", value: 1500 },
        { metric: "wait", stat: "max", op: "gt", value: 1 },
      ],
    ])
    expect(plan.requires).toEqual(["metrics.custom", "slo.any-metric"])
    // Names nobody wrote repeat, and a verdict finds the rows by the name.
    expect(plan.stopConditions!.conditions.map(({ label }) => label)).toEqual([
      "all requests",
      "all requests (2)",
      "all requests (3)",
      "all requests (4)",
    ])
  })
  test("the messages of a gRPC stream", () => {
    const plan = conditionsOf([
      { metric: "first_message", stat: "avg", at_most: "1s" },
      { metric: "grpc_message", stat: "p99", under: "20ms" },
    ])
    expect(plan.stopConditions!.conditions.map(({ limits }) => limits)).toEqual([
      [{ metric: "first_message", stat: "avg", op: "le", value: 1000 }],
      [{ metric: "grpc_message", stat: "p99", op: "lt", value: 20 }],
    ])
    expect(plan.requires).toEqual(["slo.any-metric"])
  })
  test("an iteration, a group and a label", () => {
    const plan = conditionsOf(
      [
        { name: "order", metric: "iteration", time: "active", stat: "p95", at_most: "5s", workflows: ["buy"] },
        { name: "premium", p95: "300ms", labels: { tier: "gold" }, operations: ["pay"] },
        { name: "paying", errors: "1%", group: "checkout" },
      ],
      {
        steps: [
          request("home"),
          { stepId: "g", ...own({ group: "checkout", steps: [request("pay", own({ labels: { tier: "gold" } }))] }) },
        ],
      },
    )
    const [order, premium, paying] = plan.stopConditions!.conditions
    expect(order!.limits).toEqual([{ metric: "iteration", stat: "p95", time: "active", op: "le", value: 5000 }])
    expect(premium!.labels).toEqual({ tier: "gold" })
    expect(paying!.group).toBe("checkout")
    expect(plan.requires).toEqual(expect.arrayContaining(["slo.iteration-duration", "slo.scope", "slo.tag-filter"]))
  })
  describe("a limit on a group of steps", () => {
    const steps = [
      request("home"),
      {
        stepId: "g",
        ...own({
          group: "checkout",
          steps: [request("cart"), { stepId: "p", ...own({ group: "pay", steps: [request("pay")] }) }],
        }),
      },
    ]
    test("names the paths of the passes it judges", () => {
      const plan = conditionsOf(
        [
          { metric: "group_duration", stat: "p95", at_most: "3s", groups: ["checkout"], workflows: ["buy"] },
          { metric: "group_response", stat: "avg", under: "800ms", groups: ["checkout", "checkout/pay"] },
        ],
        { steps },
      )
      expect(plan.stopConditions!.conditions.map(({ limits }) => limits)).toEqual([
        [{ metric: "group_duration", stat: "p95", op: "le", value: 3000, groups: ["checkout"] }],
        [{ metric: "group_response", stat: "avg", op: "lt", value: 800, groups: ["checkout", "checkout/pay"] }],
      ])
      expect(plan.requires).toEqual(["flow.block", "metrics.groups", "slo.any-metric"])
    })
    test("refuses what a pass does not have", () => {
      const limit = { metric: "group_duration", stat: "p95", at_most: "3s" }
      for (const [entry, text] of [
        [limit, "needs groups"],
        [{ ...limit, groups: [] }, "needs groups"],
        [{ ...limit, groups: ["chekout"] }, "checkout"],
        [{ ...limit, groups: ["pay"] }, "no group `pay`"],
        [{ ...limit, stat: "count", groups: ["checkout"] }, "a percentile, avg or max"],
        [{ ...limit, groups: ["checkout"], operations: ["pay"] }, "not operations"],
        [{ ...limit, groups: ["checkout"], group: "checkout" }, "not group"],
        [{ ...limit, metric: "tls", groups: ["checkout"] }, "groups goes only with"],
        [{ p95: "1s", groups: ["checkout"] }, "goes with metric"],
      ] as const)
        expect(`${JSON.stringify(entry)} ${refused([entry], { steps })}`).toContain(text)
    })
  })
  test("refusals name the field and the way out", () => {
    const labelled = {
      steps: [request("home", own({ labels: { tier: "gold" }, metadata: { order: "$statusCode" } }))],
      load: { labelValues: { tier: ["gold", "free"] } },
    }
    for (const [entry, text] of [
      [{ "p99.999": "1s" }, "p1 to p99.99"],
      [{ errors_count: 1.5 }, "a whole number"],
      [{ avg: 300 }, "with its unit"],
      [{ requests_count: 5 }, "needs a side"],
      [{ errors: "0%" }, "errors_count: 0"],
      [{ metric: "errors", stat: "share", at_most: "0%" }, "errors_count: 0"],
      [{ metric: "latncy", stat: "p95", at_most: "1s" }, "latency"],
      [{ metric: "body_in", stat: "p95", at_most: "1KB" }, "avg, max, sum or rate"],
      [{ metric: "iteration", stat: "p95", at_most: "1s" }, "time: full"],
      [{ metric: "custom:x", stat: "sum", at_most: 1 }, "does not declare"],
      [{ metric: "tpot", stat: "avg", at_most: "50ms" }, "applies only to streaming steps"],
      [{ p95: "1s", group: "nope" }, "no group"],
      [{ p95: "1s", group: "nope", workflows: ["buy"] }, "not both"],
      [{ p95: "1s", labels: { teir: "gold" } }, "has the label"],
      [{ p95: "1s", labels: { tier: "silver" } }, "labelValues.tier"],
      [{ p95: "1s", labels: { order: "7" } }, "is metadata"],
    ] as const)
      expect(`${JSON.stringify(entry)} ${refused([entry], labelled)}`).toContain(text)
    expect(refused([{ p100: "1s" }])).toContain("p1 to p99.99")
    expect(
      refused([
        { name: "a", avg: "1s" },
        { name: "a", max: "1s" },
      ]),
    ).toContain('Two conditions are named "a"')
  })
})
