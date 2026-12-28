import { describe, expect, it } from "vitest"
import { insightsOf, liveHintOf } from "../shared/analysis/views/insights"

// cabinet-layout, задача 6: правила «Анализа» и живая подсказка.

type Steps = Record<string, number>

/** Выдержанная ступень частоты `rate` на 10 s; p95 операций — из `steps`. */
const stage = (id: string, rate: number, steps: Steps, extra: Record<string, unknown> = {}) => ({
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
  ...extra,
})

const summaryOf = (stages: ReturnType<typeof stage>[], extra: Record<string, unknown> = {}) =>
  ({ duration_s: stages.reduce((sum, s) => sum + s.duration_s, 0), stages, ...extra }) as never

const failures = (
  operation: string,
  requests: number,
  failed: number,
  reasons: Record<string, number> = { "500": failed },
) => ({ operation, method: "GET", path: `/${operation}`, requests, failed, reasons })

describe("insightsOf", () => {
  it("операция быстрее нагрузки: «Поиск» 120 → 360 мс при росте остальных в 1,2 раза", () => {
    const out = insightsOf(
      summaryOf([
        stage("s10", 10, { search: 120, home: 100, cart: 80, pay: 200 }),
        stage("s20", 20, { search: 360, home: 120, cart: 96, pay: 240 }),
      ]),
    )
    expect(out).toEqual([{ rule: "faster", severity: "warn", operation: "search", from: 120, to: 360 }])
  })

  it("порог «быстрее нагрузки» на границе: ровно 2× и +50 мс — да; +49 мс — нет", () => {
    const at = (from: number, to: number) =>
      insightsOf(
        summaryOf([stage("a", 10, { x: from, y: 100, z: 100 }), stage("b", 20, { x: to, y: 110, z: 110 })]),
      ).map((i) => i.rule)
    expect(at(50, 100)).toEqual(["faster"])
    expect(at(49, 98)).toEqual(["holds"])
    // Медиана остальных 1,3 → порог 1,95 ≤ 2 — «быстрее»; медиана 1,4 → порог 2,1 > 2 — нет.
    expect(
      insightsOf(summaryOf([stage("a", 10, { x: 100, y: 100 }), stage("b", 20, { x: 200, y: 130 })])).map(
        (i) => i.rule,
      ),
    ).toEqual(["faster"])
    expect(
      insightsOf(summaryOf([stage("a", 10, { x: 100, y: 100 }), stage("b", 20, { x: 200, y: 140 })])).map(
        (i) => i.rule,
      ),
    ).toEqual(["holds"])
  })

  it("ошибки ≥ 1 % с самой частой причиной; 0,9 % — нет", () => {
    const out = insightsOf(
      summaryOf([stage("a", 10, { x: 100 })], {
        failures: [failures("x", 1000, 10, { "500": 3, "429": 7 }), failures("y", 1000, 9)],
      }),
    )
    expect(out).toEqual([{ rule: "errors", severity: "bad", operation: "x", rate: 0.01, reason: "429" }])
  })

  it("колено: p95 ступени вдвое выше первой и на 50 мс", () => {
    const out = insightsOf(
      summaryOf([
        stage("s1", 10, {}, { latency_ms: { med: 50, p95: 100, p99: 150 } }),
        stage("s2", 20, {}, { latency_ms: { med: 60, p95: 120, p99: 180 } }),
        stage("s3", 30, {}, { latency_ms: { med: 120, p95: 250, p99: 400 } }),
      ]),
    )
    expect(out.map((i) => i.rule)).toEqual(["knee", "tail_shape"])
    expect(out[0]).toEqual({ rule: "knee", severity: "warn", stage: "s3", p95: 250, ratio: 2.5 })
  })

  it("кеш ≥ 50 %; генератор не довёз; ничего — «всё держит»", () => {
    const cache = {
      operation: "img",
      method: "GET",
      path: "/img",
      requests: 100,
      hits: 50,
      sources: { cloudflare: 50 },
    }
    expect(insightsOf(summaryOf([stage("a", 10, {})], { cache_hits: [cache] }))).toEqual([
      { rule: "cache", severity: "warn", operation: "img", share: 0.5 },
    ])
    expect(insightsOf(summaryOf([stage("a", 10, {})], { cache_hits: [{ ...cache, hits: 0, sources: {} }] }))).toEqual([
      { rule: "holds", severity: "ok" },
    ])
    const short = stage("a", 10, {}, { planned: 100, unsent_dispatch: 5 })
    expect(insightsOf(summaryOf([short])).map((i) => i.rule)).toEqual(["not_delivered"])
    expect(insightsOf(summaryOf([stage("a", 10, {})]))).toEqual([{ rule: "holds", severity: "ok" }])
  })

  it("не больше четырёх, по единой таблице приоритетов", () => {
    const out = insightsOf(
      summaryOf(
        [
          stage("s1", 10, { search: 100, home: 100, cart: 100 }, { latency_ms: { med: 50, p95: 100, p99: 150 } }),
          stage("s2", 20, { search: 300, home: 110, cart: 110 }, { latency_ms: { med: 120, p95: 250, p99: 400 } }),
          stage("s3", 30, { search: 400, home: 120, cart: 120 }, { latency_ms: { med: 150, p95: 300, p99: 450 } }),
        ],
        {
          slo_stop: { stage_id: "s3", breached: ["p95 > 280 ms"] },
          failures: [failures("home", 1000, 20)],
          cache_hits: [
            { operation: "cart", method: "GET", path: "/cart", requests: 100, hits: 90, sources: { cloudflare: 90 } },
          ],
        },
      ),
    )
    expect(out.map((i) => i.rule)).toEqual(["slo_stop", "errors", "cache", "knee"])
    expect(out[0]).toEqual({ rule: "slo_stop", severity: "warn", stage: "s3", held: "s2" })
  })
})

describe("insightsOf quota", () => {
  it("caps repeatable per-operation rules at two slots when another rule fired", () => {
    const failures = ["a", "b", "c", "d"].map((op) => ({
      operation: op,
      method: "GET",
      path: `/${op}`,
      requests: 1000,
      failed: 30,
      reasons: { "500": 30 },
    }))
    const out = insightsOf(summaryOf([stage("a", 10, {})], { failures }))
    expect(out.filter((i) => i.rule === "errors")).toHaveLength(4)
    expect(out.every((i) => i.rule === "errors")).toBe(true)
    const mixed = insightsOf(
      summaryOf([stage("a", 10, {}), stage("b", 20, {}, { latency_ms: { med: 50, p95: 250, p99: 400 } })], {
        failures,
        slo_stop: { stage_id: "b", breached: ["p95"] },
      }),
    )
    expect(mixed.filter((i) => i.rule === "errors")).toHaveLength(2)
    expect(mixed.some((i) => i.rule === "slo_stop" || i.rule === "knee")).toBe(true)
  })
})

describe("liveHintOf", () => {
  it("без ступеней — доля ошибок окна", () => {
    expect(liveHintOf({ window: { sent: 200, failed: 2 } })).toEqual({
      rule: "errors",
      severity: "bad",
      operation: "",
      rate: 0.01,
      reason: null,
    })
    expect(liveHintOf({ window: { sent: 200, failed: 1 } })).toBeNull()
  })
})

describe("ограничитель частоты у цели", () => {
  /** Ступень длится 10 с — две точки по 5 с; `limited` — ответов 429 на 100 запросов. */
  const at = (limited: number[], extra: Record<string, unknown> = {}) =>
    insightsOf(
      summaryOf(
        limited.map((_, i) => stage(`s${i + 1}`, 10, { home: 50 })),
        {
          timeline: limited.flatMap((share, i) =>
            [0, 5].map((shift) => ({
              t_s: i * 10 + shift,
              seconds: 5,
              sent: 100,
              failed: share,
              more: { status: [100 - share, 0, share, 0, 0], reasons: { "429": share } },
            })),
          ),
          ...extra,
        },
      ),
    ).filter(({ rule }) => rule === "rate_limited")

  it("доля 429 больше 5 % и вдвое выше первой ступени — подсказка с числом адресов", () => {
    expect(at([2, 4, 12], { parts: [{}, {}, {}] })).toMatchObject([
      { stage: "s3", share: 0.12, first_share: 0.02, addresses: 3 },
    ])
    expect(at([0, 6])).toMatchObject([{ stage: "s2", addresses: 1 }])
  })

  it("ступени рядом и ступени поиска с паузой берутся по своим началам", () => {
    const point = (t_s: number, share: number) => ({
      t_s,
      seconds: 5,
      sent: 100,
      failed: share,
      more: { status: [100 - share, 0, share, 0, 0], reasons: { "429": share } },
    })
    const found = (stages: ReturnType<typeof stage>[], shares: number[], extra: Record<string, unknown> = {}) =>
      insightsOf(summaryOf(stages, { timeline: shares.map((share, i) => point(i * 5, share)), ...extra })).filter(
        ({ rule }) => rule === "rate_limited",
      )
    const own = (id: string, start_s: number) => stage(id, 10, { home: 50 }, { workflow: id, start_s })
    // Обе ступени идут с нуля: вторая не хуже первой.
    expect(found([own("a", 0), own("b", 0)], [2, 2, 30, 30])).toEqual([])
    const decisions = [
      { stage: "s1", start_s: 0, outcome: "pass", pause_s: 10 },
      { stage: "s2", start_s: 20, outcome: "pass" },
    ]
    const steps = [stage("s1", 10, { home: 50 }), stage("s2", 10, { home: 50 })]
    expect(found(steps, [2, 2, 0, 0, 12, 12], { search: { decisions } })).toMatchObject([{ stage: "s2", share: 0.12 }])
  })

  it("ровно 5 %, ровно вдвое и падение доли — молчит", () => {
    expect([at([0, 5]), at([6, 12]), at([20, 6])]).toEqual([[], [], []])
  })
})
