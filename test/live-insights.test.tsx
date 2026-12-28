import { describe, expect, it } from "vitest"
import { insightsOf, liveHintOf } from "../shared/analysis/views/insights"
import type { LiveStage } from "../shared/analysis/progress"
import { limitEstimateOf } from "../shared/analysis/views/verdict"
import { scenarioGraphOf, transactionSharesOf, type ScenarioPlan } from "../shared/views/scenario"
import { sloLineOf } from "../shared/analysis/views/compare"
import { insightText } from "../src/ui/insights"
import { estimateText } from "../src/ui/run"
import { comparePage, type CompareView } from "../src/ui/compare"

/** Неразрывные пробелы чисел — обычными: так читаются ожидания. */
const plain = (text: string) => text.replace(/[\u00a0\u202f]/g, " ")

// live-series, задачи 6 и 7: подсказка по ступеням хода, правило 5 в поиске, «Предел ≈ N», доля транзакций, линия SLO.

const OPS = ["search", "home", "cart"]

/** Закрытая ступень хода: `steps` — [запросы, ошибки, p95] по порядку `OPS`. */
const live = (
  id: string,
  rps: number,
  verdict: string,
  p95: number,
  steps: Array<[number, number, number]> = [],
): LiveStage => ({
  id,
  start_s: rps,
  duration_s: 20,
  rps,
  requests: rps * 20,
  failed: 0,
  p95_ms: p95,
  verdict,
  end: verdict,
  steps,
})

describe("живая подсказка по ступеням хода", () => {
  it("A live hint about an operation", () => {
    const stages = [
      live("s1", 10, "pass", 100, [
        [200, 0, 120],
        [200, 0, 100],
        [200, 0, 80],
      ]),
      live("s2", 20, "pass", 130, [
        [400, 0, 310],
        [400, 0, 110],
        [400, 0, 88],
      ]),
    ]
    expect(liveHintOf({ stages, operations: OPS })).toEqual({
      rule: "faster",
      severity: "warn",
      operation: "search",
      from: 120,
      to: 310,
    })
  })

  it("правило 1: последняя закрытая ступень не довезена", () => {
    const stages = [live("s1", 10, "pass", 100), live("s2", 20, "not_delivered", 100)]
    expect(liveHintOf({ stages, operations: OPS })).toEqual({ rule: "not_delivered", severity: "bad", stage: "s2" })
  })

  it("правило 3: операция последней ступени с ошибками ≥ 1 %, без причины; 0,9 % — нет", () => {
    const stages = [
      live("s1", 10, "pass", 100),
      live("s2", 20, "fail", 100, [
        [1000, 9, 100],
        [1000, 20, 100],
      ]),
    ]
    expect(liveHintOf({ stages, operations: OPS })).toEqual({
      rule: "errors",
      severity: "bad",
      operation: "home",
      rate: 0.02,
      reason: null,
    })
  })

  it("правило 4: колено по p95 выдержанных ступеней", () => {
    const stages = [live("s1", 10, "pass", 100), live("s2", 20, "pass", 120), live("s3", 30, "pass", 250)]
    expect(liveHintOf({ stages, operations: OPS })).toEqual({
      rule: "knee",
      severity: "warn",
      stage: "s3",
      p95: 250,
      ratio: 2.5,
    })
  })

  it("правило 5 в поиске: выдержанные — pass по росту частоты, провал между ними не обрывает", () => {
    const stages = [
      live("s1", 10, "pass", 100, [
        [200, 0, 120],
        [200, 0, 100],
        [200, 0, 80],
      ]),
      live("s2", 40, "fail", 900, [
        [800, 0, 2000],
        [800, 0, 500],
        [800, 0, 400],
      ]),
      live("s4", 30, "pass", 150, [
        [600, 0, 360],
        [600, 0, 110],
        [600, 0, 88],
      ]),
      live("s3", 25, "pass", 140, [
        [500, 0, 300],
        [500, 0, 105],
        [500, 0, 85],
      ]),
    ]
    expect(liveHintOf({ stages, operations: OPS })).toMatchObject({
      rule: "faster",
      operation: "search",
      from: 120,
      to: 360,
    })
  })

  it("без закрытых ступеней (и у прогона из нескольких регионов) — доля ошибок окна, как раньше", () => {
    expect(liveHintOf({ stages: [], window: { sent: 200, failed: 2 } })).toEqual({
      rule: "errors",
      severity: "bad",
      operation: "",
      rate: 0.01,
      reason: null,
    })
    expect(liveHintOf({ window: { sent: 200, failed: 1 } })).toBeNull()
    expect(liveHintOf({ stages: [live("s1", 10, "pass", 100)], window: { sent: 200, failed: 20 } })).toBeNull()
  })
})

/** Ступень сводки с p95 операций из `steps`. */
const summaryStage = (id: string, rate: number, steps: Record<string, number>) => ({
  id,
  duration_s: 10,
  start_rps: rate,
  target_rps: rate,
  requests: rate * 10,
  business_operations: rate * 10,
  failed_rate: 0,
  latency_ms: { med: 50, p95: 100, p99: 150 },
  steps: Object.entries(steps).map(([operation, p95]) => ({
    operation,
    requests: rate * 10,
    failed: 0,
    latency_ms: { med: p95 / 2, p95 },
  })),
})

/** Поиск 10 pass → 40 fail → 25 pass → 30 pass: p95 «Поиска» 120 → 360 мс, остальные ~1,1×. */
const searchSummary = () => {
  const stages = [
    summaryStage("s1", 10, { search: 120, home: 100, cart: 80 }),
    { ...summaryStage("s2", 40, { search: 2000, home: 500, cart: 400 }), failed_rate: 0.2 },
    summaryStage("s3", 25, { search: 300, home: 105, cart: 85 }),
    summaryStage("s4", 30, { search: 360, home: 110, cart: 88 }),
  ]
  const decisions = [
    { stage: "s1", start_s: 0, rps: 10, outcome: "pass" },
    { stage: "s2", start_s: 10, rps: 40, outcome: "fail" },
    { stage: "s3", start_s: 20, rps: 25, outcome: "pass" },
    { stage: "s4", start_s: 30, rps: 30, outcome: "pass" },
  ]
  return {
    duration_s: 40,
    stages,
    search: { from: 10, to: 40, precision: 0.1, last_pass: 30, first_fail: 40, end: "precision", decisions },
  } as never
}

describe("правило 5 в итоге поиска", () => {
  it("A search goes back down", () => {
    expect(insightsOf(searchSummary()).filter((i) => i.rule === "faster")).toEqual([
      { rule: "faster", severity: "warn", operation: "search", from: 120, to: 360 },
    ])
  })
})

describe("доля транзакций", () => {
  const plan: ScenarioPlan = {
    workflows: [
      {
        id: "browse",
        role: "load",
        arrivals: { kind: "open" },
        phases: [{ rateMilli: 7000, startRateMilli: 7000 }],
        program: {
          steps: [
            { stepId: "a", operationId: "search" },
            { stepId: "b", operationId: "home" },
          ],
        },
      },
      {
        id: "buy",
        role: "load",
        arrivals: { kind: "open" },
        phases: [{ rateMilli: 3000, startRateMilli: 3000 }],
        program: { steps: [{ stepId: "c", operationId: "cart" }] },
      },
      {
        id: "warm",
        role: "background",
        arrivals: { kind: "open" },
        phases: [{ rateMilli: 1000, startRateMilli: 1000 }],
        program: { steps: [{ stepId: "d", operationId: "search" }] },
      },
    ],
  }

  it("The share of transactions", () => {
    const shares = transactionSharesOf(scenarioGraphOf(plan))
    expect(shares.get("search")).toBeCloseTo(0.7)
    expect(shares.get("cart")).toBeCloseTo(0.3)
    const faster = insightsOf(searchSummary(), shares).find((i) => i.rule === "faster")!
    expect(faster).toMatchObject({ operation: "search", transactions: 0.7 })
    expect(plain(insightText("ru", faster, (id) => (id === "search" ? "Поиск" : id))[0])).toContain(
      "Поиск: p95 120 мс → 360 мс, быстрее нагрузки; через него идут 70 % транзакций",
    )
  })

  it("прогон без spec.graph — без доли", () => {
    const faster = insightsOf(searchSummary()).find((i) => i.rule === "faster")!
    expect("transactions" in faster).toBe(false)
    expect(insightText("ru", faster, (id) => id)[0]).not.toContain("транзакций")
  })
})

/** Ступень сводки для оценки предела. */
const stage = (
  id: string,
  rate: number,
  p: { p95?: number; p99?: number; failed?: number; start?: number; unsent?: number } = {},
) => ({
  id,
  duration_s: 10,
  start_rps: p.start ?? rate,
  target_rps: rate,
  requests: rate * 10,
  business_operations: rate * 10 - (p.unsent ?? 0),
  planned: rate * 10,
  unsent_dispatch: p.unsent ?? 0,
  failed_rate: p.failed ?? 0,
  latency_ms: { med: 1, p90: 1, p95: p.p95 ?? 100, p99: p.p99 ?? 100 },
})

const sloRun = (held: ReturnType<typeof stage>, failed: ReturnType<typeof stage>) =>
  ({
    duration_s: 30,
    stages: [stage("s10", 10, { p99: 400, p95: 300 }), held, failed],
    slo_stop: { stage_id: failed.id, breached: ["p99"] },
  }) as never

const P99_800 = [
  { label: "p99 < 800 ms", bounds: [{ metric: "latency" as const, percentile: 99 as const, maxMs: 800 }] },
]

describe("«Предел ≈ N»", () => {
  it("An estimate by p99", () => {
    const estimate = limitEstimateOf(
      sloRun(stage("s20", 20, { p99: 600 }), stage("s40", 40, { p99: 1100 })),
      P99_800,
      "tps",
    )
    expect(estimate).toEqual({ value: 28, unit: "tps", held: 20, failed: 40, by: "p99" })
    expect(estimateText("ru", estimate!)).toEqual(["Предел ≈ 28 TPS", "между 20 и 40 TPS, оценка по p99"])
  })

  it("A scoped condition", () => {
    const scoped = [
      {
        label: "p95 < 500 ms",
        bounds: [{ metric: "latency" as const, percentile: 95 as const, maxMs: 500 }],
        operations: ["op_pay"],
      },
    ]
    expect(
      limitEstimateOf(sloRun(stage("s20", 20, { p95: 300 }), stage("s40", 40, { p95: 900 })), scoped, "tps"),
    ).toBeNull()
  })

  it("Neighbouring stages", () => {
    expect(
      limitEstimateOf(sloRun(stage("s20", 20, { p99: 600 }), stage("s21", 21, { p99: 900 })), P99_800, "tps"),
    ).toBeNull()
  })

  it("The generator did not deliver", () => {
    // Предел по ошибкам: на 40 ошибок 5 %, но генератор начал лишь половину плана.
    const limit = {
      duration_s: 30,
      stages: [stage("s10", 10), stage("s20", 20, { failed: 0.002 }), stage("s40", 40, { failed: 0.05, unsent: 200 })],
    } as never
    expect(limitEstimateOf(limit, undefined, "tps")).toBeNull()
    expect(
      limitEstimateOf(
        sloRun(stage("s20", 20, { p99: 600 }), stage("s40", 40, { p99: 1100, unsent: 200 })),
        P99_800,
        "tps",
      ),
    ).toBeNull()
  })

  it("предел по ошибкам против 1 %, в единицах клиента; недобор при ошибках ниже 1 % — без оценки", () => {
    const run = (failed: number) =>
      ({
        duration_s: 30,
        stages: [stage("s10", 10), stage("s20", 20, { failed: 0.002 }), stage("s40", 40, { failed })],
      }) as never
    expect(limitEstimateOf(run(0.05), undefined, "tps")).toEqual({
      value: 23,
      unit: "tps",
      held: 20,
      failed: 40,
      by: "errors",
    })
    expect(limitEstimateOf(run(0.05), undefined, "tpm")).toMatchObject({ value: 1400, unit: "tpm" })
    expect(estimateText("ru", limitEstimateOf(run(0.05), undefined, "tpm")!).map(plain)).toEqual([
      "Предел ≈ 1 400 TPM",
      "между 1 200 и 2 400 TPM, оценка по ошибкам",
    ])
    const short = {
      duration_s: 30,
      stages: [
        stage("s10", 10),
        stage("s20", 20),
        { ...stage("s40", 40, { failed: 0.005 }), business_operations: 200 },
      ],
    } as never
    expect(limitEstimateOf(short, undefined, "tps")).toBeNull()
  })

  it("упавшая ступень — разгон: без оценки", () => {
    expect(
      limitEstimateOf(
        sloRun(stage("s20", 20, { p99: 600 }), stage("r40", 40, { p99: 1100, start: 20 })),
        P99_800,
        "tps",
      ),
    ).toBeNull()
  })

  it("условия по порядку: первое, у которого m(H) < T < m(F); время ответа раньше ошибок", () => {
    const conditions = [
      { label: "p95 < 2000 ms", bounds: [{ metric: "latency" as const, percentile: 95 as const, maxMs: 2000 }] },
      {
        label: "p99 < 800 ms or errors < 1%",
        bounds: [{ metric: "latency" as const, percentile: 99 as const, maxMs: 800 }],
        errorRatio: 0.01,
      },
    ]
    const estimate = limitEstimateOf(
      sloRun(stage("s20", 20, { p95: 300, p99: 600 }), stage("s40", 40, { p95: 900, p99: 1100, failed: 0.03 })),
      conditions,
      "tps",
    )
    expect(estimate).toMatchObject({ value: 28, by: "p99" })
  })

  it("поиск: только при precision/inconclusive_zone и решении fail у first_fail", () => {
    const stages = [
      stage("s1", 10, { p95: 200 }),
      stage("s2", 40, { p95: 3000 }),
      stage("s3", 25, { p95: 600 }),
      stage("s4", 30, { p95: 1000 }),
    ]
    const search = (end: string, outcome: string) =>
      ({
        duration_s: 40,
        stages,
        search: {
          from: 10,
          to: 40,
          precision: 0.1,
          last_pass: 25,
          first_fail: 30,
          end,
          decisions: [
            { stage: "s1", start_s: 0, rps: 10, outcome: "pass" },
            { stage: "s2", start_s: 10, rps: 40, outcome: "fail" },
            { stage: "s3", start_s: 20, rps: 25, outcome: "pass" },
            { stage: "s4", start_s: 30, rps: 30, outcome },
          ],
        },
      }) as never
    const p95 = [
      { label: "p95 < 800 ms", bounds: [{ metric: "latency" as const, percentile: 95 as const, maxMs: 800 }] },
    ]
    expect(limitEstimateOf(search("precision", "fail"), p95, "tps")).toEqual({
      value: 28,
      unit: "tps",
      held: 25,
      failed: 30,
      by: "p95",
    })
    expect(limitEstimateOf(search("precision", "inconclusive"), p95, "tps")).toBeNull()
    expect(limitEstimateOf(search("stopped", "fail"), p95, "tps")).toBeNull()
  })

  it("старый прогон без условий остановки: шапка как раньше", () => {
    expect(
      limitEstimateOf(sloRun(stage("s20", 20, { p99: 600 }), stage("s40", 40, { p99: 1100 })), undefined, "tps"),
    ).toBeNull()
    expect(
      limitEstimateOf({ duration_s: 20, stages: [stage("a", 10), stage("b", 20)] } as never, undefined, "tps"),
    ).toBeNull()
  })
})

describe("линия SLO в сравнении", () => {
  const conditions = [
    {
      label: "pay p95",
      bounds: [{ metric: "latency" as const, percentile: 95 as const, maxMs: 300 }],
      operations: ["pay"],
    },
    {
      label: "p95 < 800 ms",
      bounds: [{ metric: "latency" as const, percentile: 95 as const, maxMs: 800 }],
      errorRatio: 0.05,
    },
  ]
  const view = (metric: CompareView["metric"], slo: number | null): CompareView => ({
    base: { id: "a", label: "R1" },
    run: { id: "b", label: "R2" },
    series: [
      {
        name: "R1",
        points: [
          { rate: 10, value: 200 },
          { rate: 20, value: 400 },
        ],
      },
      {
        name: "R2",
        points: [
          { rate: 10, value: 150 },
          { rate: 30, value: 900 },
        ],
      },
    ],
    changes: [],
    warnings: [],
    host: "shop.example.com",
    held: [null, null],
    errors: [null, null],
    metric,
    slo,
    choices: [],
  })

  it("The SLO line", () => {
    expect(sloLineOf(conditions, "p95")).toBe(800)
    expect(sloLineOf(conditions, "p99")).toBeNull()
    expect(comparePage("ru", view("p95", sloLineOf(conditions, "p95")))).toContain("SLO 800 мс")
    expect(comparePage("ru", view("p99", sloLineOf(conditions, "p99")))).not.toContain("SLO")
  })

  it("«Ошибки» — errorRatio в процентах; без условий — нет линии", () => {
    expect(sloLineOf(conditions, "errors")).toBe(5)
    expect(plain(comparePage("ru", view("errors", 5)))).toContain("SLO 5 %")
    expect(sloLineOf(undefined, "p95")).toBeNull()
  })
})
