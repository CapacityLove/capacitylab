// Склейка сводок нескольких генераторов: чистая функция, проверяется без D1 и сети.
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { histogramOf, histogramQuantile, histogramTotal } from "../shared/analysis/histogram"
import { measuredView } from "../shared/analysis/measured"
import { lostRegionText, outcomeLines } from "../shared/analysis/run-notes"
import { p95Maps, snapshotOfBase } from "../shared/analysis/snapshot"
import { generatorStopText } from "../shared/analysis/self-check"
import { Summary as SummarySchema } from "../shared/analysis/summary"
import { insightsOf } from "../shared/analysis/views/insights"
import { mergeSummaries } from "../src/merge"
import type { Summary } from "../src/schema"
import { stagePlannedIterations } from "../shared/analysis/stages"
// Настоящая сводка прежнего генератора v17: лестница из 16 ступеней до 200 итераций/с (замер 2026-12-05),
// переведённая в summary/2 так же, как сводки D1 (задача 22a).
import stairs from "./fixtures/stairs-summary.json"

const real = stairs as unknown as Summary
/** Гистограмма своего генератора: scale 7, µs. */
const hist = (samples: ReadonlyArray<number>) =>
  histogramOf(
    samples.map((ms) => [ms * 1000, 1] as const),
    7,
  )
const sumOf = (values: ReadonlyArray<number>) => values.reduce((a, b) => a + b, 0)
const exact = (samples: ReadonlyArray<number>, q: number) =>
  [...samples].sort((a, b) => a - b)[Math.ceil(q * samples.length) - 1]!
/** Сводка машины по её временам ответа, как её собрал бы генератор. */
const machine = (samples: ReadonlyArray<number>, extra: Partial<Summary> = {}): Summary => ({
  schema: "capacitylab.summary/2",
  precision: "exact",
  requests: samples.length,
  failed_rate: 0,
  unsent_dispatch: 0,
  unsent_slot: 0,
  rps_actual: samples.length / 60,
  duration_s: 60,
  latency_ms: {
    avg: samples.reduce((a, b) => a + b, 0) / samples.length,
    min: Math.min(...samples),
    med: exact(samples, 0.5),
    p90: exact(samples, 0.9),
    p95: exact(samples, 0.95),
    p99: exact(samples, 0.99),
    max: Math.max(...samples),
  },
  latency_hist: hist(samples),
  statuses: { "2xx": samples.length },
  business_operations: samples.length,
  ...extra,
})
// Франкфурт рядом с целью, Вирджиния дальше, Сингапур далеко.
const fra = Array.from({ length: 6000 }, (_, i) => 3 + (i % 30) / 10)
const iad = Array.from({ length: 3000 }, (_, i) => 85 + (i % 40) / 2)
const sin = Array.from({ length: 1000 }, (_, i) => 160 + (i % 50))

describe("склейка сводок нескольких генераторов", () => {
  it("room_members_max — сумма частей: каждая держит свои комнаты одновременно с другими", () => {
    const part = (region: string, room_members_max: number) => ({
      region,
      weight: 1,
      summary: machine([10, 20], { room_members_max }),
    })
    expect(mergeSummaries([part("fra", 190), part("iad", 120)])!.room_members_max).toBe(310)
  })

  it("поля этапа 0: счётчики складываются, худшее побеждает, «ни разу» — только у всех частей", () => {
    const latency = { med: 10, p95: 20, p99: 20 }
    const part = (region: string, n: number, extra: Partial<Summary>) => ({
      region,
      weight: 1,
      summary: machine(
        Array.from({ length: n }, (_, i) => 10 + (i % 2) * 10),
        {
          workflows: [
            {
              workflow: "checkout",
              iterations: n,
              duration_ms: latency,
              duration_hist: hist([10, 20]),
              outcomes: { completed: n - 3, failed: 2, refused: 0, interrupted: 1 },
              failed_at: [
                { step: region === "fra" ? "pay" : "login", count: 1 },
                { step: "cart", count: 1 },
              ],
              completed_ms: latency,
              completed_hist: hist([10, 20]),
            },
          ],
          client_retry: { attempts: 9, retried: 3, recovered: 2, exhausted: 1 },
          ...extra,
        },
      ),
    })
    const generator = { lag_p99_ms: 1, sched_p99_max_ms: 1, cpu_pct_max: 1, rss_max_mb: 1, invalid_seconds: 0 }
    const engine = { name: "blood", version: "0.4.0" } as const
    const measured = (requests: number, ms: number) => ({
      seconds: 60,
      requests,
      failed_rate: 0,
      rps_actual: requests / 60,
      latency_ms: { avg: ms, min: ms, med: ms, p90: ms, p95: ms, p99: ms, max: ms },
      latency_hist: hist(Array.from({ length: requests }, () => ms)),
      excluded: { stages: ["warmup"], seconds: 30, requests: 5 },
    })
    const merged = mergeSummaries([
      part("fra", 10, {
        engine,
        started_at: "2026-12-24T21:04:10Z",
        ended_at: "2026-12-24T21:14:10Z",
        reduced: [
          { what: "exemplars", level: 200, was: 600 },
          { what: "stage_hist", level: 5 },
        ],
        generator: { ...generator, cpus: 2, throttled_ms_max: 40, throttled_seconds: 1 },
        warnings: [
          { code: "step_never_ran", workflow: "checkout", step: "pay", count: 10 },
          { code: "step_never_ran", workflow: "checkout", step: "gift", count: 10 },
          { code: "answers_abandoned", count: 4 },
        ],
        measured: measured(100, 10),
      }),
      part("iad", 20, {
        engine,
        started_at: "2026-12-24T21:04:09.500Z",
        ended_at: "2026-12-24T21:14:12Z",
        reduced: [{ what: "stage_hist", level: 3 }],
        generator: { ...generator, cpus: 4, throttled_ms_max: 80, throttled_seconds: 3 },
        warnings: [{ code: "step_never_ran", workflow: "checkout", step: "gift", count: 17 }],
        measured: measured(300, 20),
      }),
    ])!
    expect(Schema.decodeUnknownSync(SummarySchema)(merged)).toEqual(merged)
    expect(merged.workflows![0]).toMatchObject({
      outcomes: { completed: 24, failed: 4, refused: 0, interrupted: 2 },
      failed_at: [
        { step: "cart", count: 2 },
        { step: "login", count: 1 },
        { step: "pay", count: 1 },
      ],
    })
    expect(histogramTotal(merged.workflows![0]!.completed_hist!)).toBe(4)
    expect(merged).toMatchObject({
      client_retry: { attempts: 18, retried: 6, recovered: 4, exhausted: 2 },
      engine,
      started_at: "2026-12-24T21:04:09.500Z",
      ended_at: "2026-12-24T21:14:12Z",
      reduced: [
        { what: "exemplars", level: 200, was: 600 },
        { what: "stage_hist", level: 3 },
      ],
      generator: { cpus: 4, throttled_ms_max: 80, throttled_seconds: 3 },
      warnings: [
        { code: "step_never_ran", workflow: "checkout", step: "gift", count: 27 },
        { code: "answers_abandoned", count: 4 },
      ],
      measured: { requests: 400, seconds: 60, excluded: { stages: ["warmup"], seconds: 30, requests: 10 } },
    })
    expect(merged.measured!.latency_ms.p95).toBeCloseTo(20, 0)
    // Главные числа прогона — без разогрева, и только они.
    expect(measuredView(merged)).toMatchObject({ requests: 400, duration_s: 60, business_operations: 30 })
  })

  it("служебные запросы складываются по назначению и шагу, лишние строки — в other своего назначения", () => {
    const row = (operation: string, requests: number, purpose = "hop") => ({
      purpose,
      operation,
      requests,
      failed: 1,
      bytes_in: 10,
      duration: { p50: requests, p95: requests, p99: requests },
      reasons: { "503": 1 },
    })
    const merged = mergeSummaries(
      [[row("home", 4), row("home", 2, "auth")], [row("home", 6)]].map((auxiliary, index) => ({
        region: ["fra", "iad"][index]!,
        weight: 1,
        summary: machine([10], { auxiliary }),
      })),
    )!
    expect(merged.auxiliary).toEqual([
      { ...row("home", 10), failed: 2, bytes_in: 20, duration: { p50: 6, p95: 6, p99: 6 }, reasons: { "503": 2 } },
      row("home", 2, "auth"),
    ])
    const many = (from: number) => Array.from({ length: 64 }, (_, index) => row(`s${from + index}`, 100 - index))
    const wide = mergeSummaries(
      [many(0), many(64)].map((auxiliary, index) => ({
        region: ["fra", "iad"][index]!,
        weight: 1,
        summary: machine([10], { auxiliary }),
      })),
    )!
    expect(Schema.decodeUnknownSync(SummarySchema)(wide).auxiliary).toHaveLength(57)
    expect(sumOf(wide.auxiliary!.map(({ requests }) => requests))).toBe(
      2 * sumOf(many(0).map(({ requests }) => requests)),
    )
  })

  it("машины: строка на каждую, выбивается та, чья p95 или доля ошибок хуже медианы остальных", () => {
    const usual = Array.from({ length: 300 }, (_, i) => 10 + (i % 5))
    const example = {
      kind: "slow",
      operation: "a",
      at_s: 1,
      status: 200,
      ms: 90,
      sampled: true,
      timing_ms: {},
    } as const
    const part = (region: string, samples: ReadonlyArray<number>, n: number, extra: Partial<Summary> = {}) => ({
      region,
      weight: 1,
      summary: machine(samples, { exemplars: [{ ...example, trace_id: String(n).repeat(32) }], ...extra }),
    })
    const slow = usual.map((ms) => ms + 100)
    const outliersOf = (parts: Parameters<typeof mergeSummaries>[0]) =>
      mergeSummaries(parts)!.parts!.map(({ name, outlier }) => [name, outlier])

    const merged = mergeSummaries([part("fra", usual, 1), part("fra", usual, 2), part("fra", slow, 3)])!
    expect(merged.parts!.map(({ part, name, outlier }) => [part, name, outlier])).toEqual([
      [0, "fra #1", undefined],
      [1, "fra #2", undefined],
      [2, "fra #3", ["latency"]],
    ])
    expect(merged.exemplars!.map(({ trace_id, part }) => [trace_id[0], part])).toEqual([
      ["1", 0],
      ["2", 1],
      ["3", 2],
    ])
    expect(Schema.decodeUnknownSync(SummarySchema)(merged).parts).toEqual(merged.parts)
    expect(insightsOf(merged).map(({ rule }) => rule)).toContain("odd_machine")

    expect(outliersOf([part("fra", usual, 1), part("fra", slow, 2)])).toEqual([
      ["fra #1", undefined],
      ["fra #2", undefined],
    ])
    // Регионы по задержке не сравниваются, по ошибкам — да.
    expect(outliersOf([part("fra", usual, 1), part("iad", usual, 2), part("sin", slow, 3)])[2]![1]).toBeUndefined()
    expect(
      outliersOf([part("fra", usual, 1), part("iad", usual, 2, { failed_rate: 0.05 }), part("sin", usual, 3)])[1],
    ).toEqual(["iad", ["errors"]])
    expect(outliersOf([part("fra", usual, 1), part("fra", usual, 2), part("fra", slow.slice(0, 199), 3)])[2]![1]).toBe(
      undefined,
    )
  })

  it("50 машин одного региона: одна строка региона, все — в машинах", () => {
    const parts = Array.from({ length: 50 }, (_, i) => ({
      region: "fra",
      weight: 1,
      summary: machine([10 + i, 20 + i]),
    }))
    const merged = mergeSummaries([...parts.slice(0, 49), { region: "fra", weight: 1, summary: null }])!
    expect(merged.parts).toHaveLength(50)
    expect(merged.regions).toEqual([
      {
        region: "fra",
        weight: 50,
        share: 1,
        requests: 98,
        failed_rate: 0,
        rps_actual: expect.any(Number),
        latency_ms: { med: merged.latency_ms.med, p95: merged.latency_ms.p95, p99: merged.latency_ms.p99 },
        lost: true,
      },
    ])
    expect(Schema.decodeUnknownSync(SummarySchema)(merged).regions).toEqual(merged.regions)
    const two = mergeSummaries([...parts.slice(0, 2), { region: "iad", weight: 2, summary: machine([500]) }])!
    expect(two.regions!.map(({ region, share, requests }) => [region, share, requests])).toEqual([
      ["fra", 0.5, 4],
      ["iad", 0.5, 1],
    ])
    expect(two.regions![0]!.latency_ms!.p99).toBeLessThan(30)
  })

  it("потерянная часть: счёт кадров — у её региона, в итог не входит", () => {
    const partial = { until_s: 50, requests: 500, failed: 1, latency_ms: { med: 1, p95: 2, p99: 3 }, stages: [] }
    const alive = { region: "fra", weight: 1, summary: machine([10, 20]) }
    const merged = mergeSummaries([
      { ...alive, partial },
      { region: "iad", weight: 1, summary: null, partial },
    ])!
    expect(merged.requests).toBe(2)
    expect(merged.regions).toMatchObject([{ requests: 2 }, { lost: true, partial }])
    expect(merged.regions![0]).not.toHaveProperty("partial")
    expect(lostRegionText(merged.regions![1]!)).toBe(
      "lost at 0:50: 500 requests until then, errors 0.2%, p95 2 ms (partial, not in the totals)",
    )
  })

  it("план на 256 операций: сводка проходит схему, склейка и снимок базы не теряют операций", () => {
    const latency = { med: 10, p95: 20, p99: 30 }
    const ids = Array.from({ length: 256 }, (_, i) => `op${i}`)
    const part = machine([10, 20], {
      operations: ids.map((operation) => ({
        operation,
        method: "GET",
        path: "/",
        requests: 1,
        latency_ms: latency,
        latency_hist: hist([10]),
        bytes_in: 100,
      })),
      failures: ids.map((operation) => ({
        operation,
        method: "GET",
        path: "/",
        requests: 1,
        failed: 1,
        reasons: { "500": 1 },
      })),
    })
    const stage = {
      id: "s1",
      duration_s: 1,
      start_rps: 1,
      target_rps: 1,
      requests: 256,
      business_operations: 1,
      failed_rate: 0,
      latency_ms: latency,
      steps: ids.map((operation) => ({ operation, requests: 1, failed: 0, latency_ms: { med: 10, p95: 20 } })),
    }
    const merged = mergeSummaries([
      { region: "fra", weight: 1, summary: { ...part, stages: [stage] } },
      { region: "iad", weight: 1, summary: { ...part, stages: [stage] } },
    ])!
    expect(merged.operations).toHaveLength(256)
    expect(merged.failures).toHaveLength(256)
    expect(merged.stages?.[0]?.steps).toHaveLength(256)
    const previous = snapshotOfBase(
      {
        run_id: "r",
        created_at: "2026-12-22T00:00:00Z",
        explicit: false,
        same_scenario: true,
        same_schedule: true,
        reasons: [],
      },
      merged,
      undefined,
    )
    expect(Object.keys(previous.operations_requests ?? {})).toHaveLength(256)
    expect(Object.keys(previous.operations_avg_bytes ?? {})).toHaveLength(256)
    expect(() =>
      Schema.decodeUnknownSync(SummarySchema)(JSON.parse(JSON.stringify({ ...merged, previous }))),
    ).not.toThrow()
  })

  it("счётчики складываются, перцентили читаются из сложенных гистограмм, регионы остаются в таблице", () => {
    const merged = mergeSummaries([
      { region: "fra", weight: 60, summary: machine(fra) },
      { region: "iad", weight: 30, summary: machine(iad) },
      { region: "sin", weight: 10, summary: machine(sin) },
    ])!
    const all = [...fra, ...iad, ...sin]
    expect(merged.requests).toBe(10_000)
    expect(merged.business_operations).toBe(10_000)
    expect(merged.statuses).toEqual({ "2xx": 10_000 })
    // Машины работали одновременно: частоты складываются, длительность не растёт.
    expect(merged.rps_actual).toBeCloseTo(10_000 / 60, 6)
    expect(merged.duration_s).toBe(60)
    for (const [key, q] of [
      ["med", 0.5],
      ["p90", 0.9],
      ["p95", 0.95],
      ["p99", 0.99],
    ] as const) {
      const truth = exact(all, q)
      expect(Math.abs(merged.latency_ms[key] - truth) / truth, key).toBeLessThan(0.006)
    }
    expect(merged.latency_ms.min).toBe(Math.min(...all))
    expect(merged.latency_ms.max).toBe(Math.max(...all))
    expect(merged.latency_ms.avg).toBeCloseTo(all.reduce((a, b) => a + b, 0) / all.length, 6)
    expect(histogramTotal(merged.latency_hist!)).toBe(10_000)
    expect(merged.precision).toBe("exact")
    // Общий p95 — это дальние регионы; среднее трёх p95 показало бы совсем другое число.
    const averaged = (exact(fra, 0.95) + exact(iad, 0.95) + exact(sin, 0.95)) / 3
    expect(Math.abs(averaged - exact(all, 0.95)) / exact(all, 0.95)).toBeGreaterThan(0.3)

    expect(merged.regions).toEqual([
      {
        region: "fra",
        weight: 60,
        share: 0.6,
        requests: 6000,
        failed_rate: 0,
        rps_actual: 100,
        latency_ms: { med: exact(fra, 0.5), p95: exact(fra, 0.95), p99: exact(fra, 0.99) },
      },
      {
        region: "iad",
        weight: 30,
        share: 0.3,
        requests: 3000,
        failed_rate: 0,
        rps_actual: 50,
        latency_ms: { med: exact(iad, 0.5), p95: exact(iad, 0.95), p99: exact(iad, 0.99) },
      },
      {
        region: "sin",
        weight: 10,
        share: 0.1,
        requests: 1000,
        failed_rate: 0,
        rps_actual: 1000 / 60,
        latency_ms: { med: exact(sin, 0.5), p95: exact(sin, 0.95), p99: exact(sin, 0.99) },
      },
    ])
    // Машины не прислали строк по шагам и сценариям: склейка их не выдумывает.
    expect(merged.operations).toBeUndefined()
    expect(merged.workflows).toBeUndefined()
  })

  it("время итерации по сценарию: итерации складываются, перцентили — из сложенной гистограммы", () => {
    const flow = (samples: ReadonlyArray<number>): Partial<Summary> => ({
      workflows: [
        {
          workflow: "buy",
          iterations: samples.length,
          duration_ms: { med: exact(samples, 0.5), p95: exact(samples, 0.95), p99: exact(samples, 0.99) },
          duration_hist: hist(samples),
        },
      ],
    })
    const merged = mergeSummaries([
      { region: "fra", weight: 60, summary: machine(fra, flow(fra)) },
      { region: "iad", weight: 30, summary: machine(iad, flow(iad)) },
    ])!
    const all = [...fra, ...iad]
    expect(merged.workflows).toHaveLength(1)
    const [row] = merged.workflows!
    expect(row).toMatchObject({ workflow: "buy", iterations: all.length })
    for (const [key, q] of [
      ["med", 0.5],
      ["p95", 0.95],
      ["p99", 0.99],
    ] as const) {
      const truth = exact(all, q)
      expect(Math.abs(row!.duration_ms[key] - truth) / truth, key).toBeLessThan(0.006)
    }
  })

  it("доля ошибок считается по запросам, ошибки по шагам и ответы из кэша складываются", () => {
    const failing: Partial<Summary> = {
      failed_rate: 0.5,
      statuses: { "2xx": 500, "5xx": 500 },
      response_check_passed: 0.5,
      failures: [
        {
          operation: "op_cart",
          method: "GET",
          path: "/cart",
          requests: 1000,
          failed: 500,
          reasons: { "502": 400, timeout: 100 },
        },
      ],
      cache_hits: [
        { operation: "op_home", method: "GET", path: "/", requests: 1000, hits: 10, sources: { cloudflare: 10 } },
      ],
    }
    const healthy: Partial<Summary> = {
      response_check_passed: 1,
      failures: [
        { operation: "op_cart", method: "GET", path: "/cart", requests: 6000, failed: 6, reasons: { "502": 6 } },
      ],
      cache_hits: [
        {
          operation: "op_home",
          method: "GET",
          path: "/",
          requests: 6000,
          hits: 90,
          sources: { cloudflare: 60, age: 30 },
        },
      ],
    }
    const merged = mergeSummaries([
      {
        region: "fra",
        weight: 60,
        summary: machine(fra, { ...healthy, failed_rate: 0.001, statuses: { "2xx": 5994, "5xx": 6 } }),
      },
      { region: "sin", weight: 10, summary: machine(sin, failing) },
    ])!
    // 6 из 6000 и 500 из 1000: всего 506 из 7000, а не среднее двух долей.
    expect(merged.failed_rate).toBeCloseTo(506 / 7000, 6)
    expect(merged.response_check_passed).toBeCloseTo((6000 + 500) / 7000, 6)
    expect(merged.statuses).toEqual({ "2xx": 6494, "5xx": 506 })
    expect(merged.failures).toEqual([
      {
        operation: "op_cart",
        method: "GET",
        path: "/cart",
        requests: 7000,
        failed: 506,
        reasons: { "502": 406, timeout: 100 },
      },
    ])
    expect(merged.cache_hits).toEqual([
      {
        operation: "op_home",
        method: "GET",
        path: "/",
        requests: 7000,
        hits: 100,
        sources: { cloudflare: 70, age: 30 },
      },
    ])
    expect(merged.regions!.map((row) => [row.region, row.share])).toEqual([
      ["fra", 6 / 7],
      ["sin", 1 / 7],
    ])
  })

  it("лишние отправки частей складываются у прогона и у операции", () => {
    const part = (stale: number, refused: number) => ({
      region: "fra",
      weight: 1,
      summary: machine(fra, { resent: { stale, refused } }),
    })
    expect(mergeSummaries([part(3, 0), part(1, 2)])!.resent).toEqual({ stale: 4, refused: 2 })
    expect(mergeSummaries([part(3, 0), { region: "iad", weight: 1, summary: machine(iad) }])!.resent!.stale).toBe(3)
  })

  it("причины ступени: секунды и худшее — наибольшие, как у недостоверных секунд", () => {
    const part = (causes: ReadonlyArray<{ code: string; seconds: number; worst: number }>) => ({
      region: "fra",
      weight: 1,
      summary: machine(fra, {
        stages: [
          {
            id: "s1",
            duration_s: 60,
            start_rps: 1,
            target_rps: 1,
            requests: 60,
            business_operations: 60,
            failed_rate: 0,
            latency_ms: { med: 1, p95: 1, p99: 1 },
            causes,
          },
        ],
      }),
    })
    const merged = mergeSummaries([
      part([{ code: "thread", seconds: 10, worst: 97 }]),
      part([
        { code: "thread", seconds: 5, worst: 88 },
        { code: "ports", seconds: 1, worst: 3 },
      ]),
    ])!
    expect(merged.stages![0]!.causes).toEqual([
      { code: "thread", seconds: 10, worst: 97 },
      { code: "ports", seconds: 1, worst: 3 },
    ])
  })

  it("ошибки генератора складываются по коду, секунда — самая ранняя", () => {
    const part = (code: string, count: number, first_s: number) => ({
      region: "fra",
      weight: 1,
      summary: machine(fra, { generator_errors: [{ code, count, first_s }] }),
    })
    const parts = [part("generator_ports", 5, 9), part("generator_ports", 2, 3), part("generator_files", 1, 7)]
    expect(mergeSummaries(parts)!.generator_errors).toEqual([
      { code: "generator_ports", count: 7, first_s: 3 },
      { code: "generator_files", count: 1, first_s: 7 },
    ])
  })

  it("адреса складываются по имени и адресу, сверх предела — в other", () => {
    const row = (address: string, requests: number, host = "a.test") => ({ host, address, connections: 1, requests })
    const part = (addresses: ReturnType<typeof row>[]) => ({
      region: "fra",
      weight: 1,
      summary: machine(fra, { addresses, dns_select: "random" }),
    })
    const two = mergeSummaries([part([row("10.0.0.1", 5), row("10.0.0.2", 4)]), part([row("10.0.0.2", 3)])])!
    expect(two.dns_select).toBe("random")
    expect(two.addresses).toEqual([{ ...row("10.0.0.2", 7), connections: 2 }, row("10.0.0.1", 5)])
    const list = (from: number) => Array.from({ length: 20 }, (_, i) => row(`10.0.${from}.${i}`, 100 - i))
    const many = mergeSummaries([part(list(1)), part([...list(2), row("other", 9, "")])])!.addresses!
    expect(many).toHaveLength(32)
    expect(many[31]).toMatchObject({ host: "", address: "other", connections: 10 })
    expect(many.reduce((sum, one) => sum + one.requests, 0)).toBe(2 * 1810 + 9)
  })

  it("сбои сети: складываются по коду, этапу и стороне, пример — первой части, строк не больше 32", () => {
    const row = (code: string, count: number, sample: string) =>
      ({ code, phase: "connect", side: "target", count, sample }) as const
    const part = (transport: ReadonlyArray<ReturnType<typeof row>>) => ({
      region: "fra",
      weight: 1,
      summary: machine(fra, {
        failures: [
          { operation: "op", method: "GET", path: "/", requests: 9, failed: 9, reasons: { no_response: 9 }, transport },
        ],
      }),
    })
    const merged = (...parts: Array<ReadonlyArray<ReturnType<typeof row>>>) =>
      mergeSummaries(parts.map(part))!.failures![0]!.transport
    expect(merged([row("reset", 1, "a")], [row("connect_refused", 3, "b"), row("reset", 1, "c")])).toEqual([
      row("connect_refused", 3, "b"),
      row("reset", 2, "a"),
    ])
    expect(
      merged(
        Array.from({ length: 30 }, (_, i) => row(`x${i}`, 1, "")),
        [row("a", 1, ""), row("b", 1, ""), row("c", 5, "")],
      ),
    ).toHaveLength(32)
  })

  it("output больше предела: у склеенного шага — самый большой из частей", () => {
    const part = (bytes?: number) => {
      const row = { operation: "op", method: "GET", path: "/", requests: 1, failed: 1, reasons: { check: 1 } }
      const output_limit = bytes === undefined ? undefined : { step: "s", output: "list", bytes, limit: 4096 }
      const failures = [{ ...row, ...(output_limit === undefined ? {} : { output_limit }) }]
      return { region: "fra", weight: 1, summary: machine(fra, { failures }) }
    }
    const limitOf = (...sizes: Array<number | undefined>) => mergeSummaries(sizes.map(part))!.failures![0]!.output_limit
    expect(limitOf(undefined, 5000, 9000)).toEqual({ step: "s", output: "list", bytes: 9000, limit: 4096 })
    expect(limitOf(undefined, undefined)).toBeUndefined()
  })

  it("кэш: нули одной машины складываются с попаданиями другой, строка с попаданиями — первая", () => {
    const row = (operation: string, hits: number): NonNullable<Summary["cache_hits"]>[number] => ({
      operation,
      method: "GET",
      path: `/${operation}`,
      requests: 1000,
      hits,
      sources: hits === 0 ? {} : { x_cache: hits },
    })
    const merged = (...parts: Summary["cache_hits"][]) =>
      mergeSummaries(parts.map((rows) => ({ region: "fra", weight: 1, summary: machine(fra, { cache_hits: rows }) })))!
        .cache_hits
    expect(merged([row("cart", 0), row("home", 0)], [row("home", 500), row("cart", 0)])).toEqual([
      { ...row("home", 500), requests: 2000 },
      { ...row("cart", 0), requests: 2000 },
    ])
  })

  it("ступени склеиваются по id: расписание общее, запросы суммируются, перцентиль — из суммы гистограмм", () => {
    const stage = (id: string, samples: ReadonlyArray<number>) => ({
      id,
      duration_s: 30,
      start_rps: 100,
      target_rps: 100,
      requests: samples.length,
      business_operations: samples.length,
      failed_rate: 0,
      latency_ms: { med: exact(samples, 0.5), p95: exact(samples, 0.95), p99: exact(samples, 0.99) },
      latency_hist: hist(samples),
    })
    const a1 = fra.slice(0, 1800),
      a2 = fra.slice(1800, 3600),
      b1 = sin.slice(0, 200),
      b2 = sin.slice(200, 400)
    const merged = mergeSummaries([
      {
        region: "fra",
        weight: 90,
        summary: machine([...a1, ...a2], { stages: [stage("stage_1", a1), stage("stage_2", a2)] }),
      },
      {
        region: "sin",
        weight: 10,
        summary: machine([...b1, ...b2], { stages: [stage("stage_1", b1), stage("stage_2", b2)] }),
      },
    ])!
    expect(merged.stages!.map((row) => [row.id, row.requests, row.target_rps, row.duration_s])).toEqual([
      ["stage_1", 2000, 100, 30],
      ["stage_2", 2000, 100, 30],
    ])
    const truth = exact([...a1, ...b1], 0.95)
    expect(Math.abs(merged.stages![0]!.latency_ms.p95 - truth) / truth).toBeLessThan(0.006)
    expect(histogramTotal(merged.stages![0]!.latency_hist!)).toBe(2000)
    // Все части прислали сводку: числа ступени покрывают весь план, доля не пишется.
    expect(merged.stages![0]!.share).toBeUndefined()
    const parts = (extra: Partial<Summary>) => [
      {
        region: "fra",
        weight: 60,
        summary: machine([...a1, ...a2], { stages: [stage("stage_1", a1), stage("stage_2", a2)], ...extra }),
      },
      { region: "sin", weight: 40, summary: null },
    ]
    // Регион потерян без остановки — это не измерение: ступени судятся по всему плану.
    expect(mergeSummaries(parts({}))!.stages![0]!.share).toBeUndefined()
    // Регион остановил прогон, машину с 40 % плана Worker уничтожил: ступень судят по 60 % заданных итераций.
    const partial = mergeSummaries(
      parts({ slo_stop: { stage_id: "stage_2", breached: ["all requests: errors 20% >= 5%"] } }),
    )!
    expect(partial.stages![0]!.share).toBeCloseTo(0.6)
    expect(stagePlannedIterations(partial.stages![0]!, 30)).toBeCloseTo(1800)
  })

  it("остановка одной части видна в общей сводке вместе с регионом, где она случилась", () => {
    const merged = mergeSummaries([
      { region: "fra", weight: 50, summary: machine(fra) },
      {
        region: "sin",
        weight: 50,
        summary: machine(sin, { slo_stop: { stage_id: "stage_3", breached: ["checkout: p95 1192 ms >= 800 ms"] } }),
      },
    ])!
    expect(merged.slo_stop).toEqual({ stage_id: "stage_3", breached: ["sin: checkout: p95 1192 ms >= 800 ms"] })
    // Полку судила ведущая часть по замерам всех: нарушение не этого региона, а прогона.
    const stop = { stage_id: "h", breached: ["p95: 0 of 91 within the bound, target 95%"] }
    const hold = {
      id: "h",
      duration_s: 22,
      start_rps: 10,
      target_rps: 10,
      requests: 91,
      business_operations: 91,
      failed_rate: 0,
      latency_ms: { med: 1, p95: 1, p99: 1 },
      adaptive_hold: { end: "fail" as const, min_s: 20, max_s: 60 },
    }
    const judged = mergeSummaries([
      { region: "fra", weight: 50, summary: machine(fra, { slo_stop: stop, stages: [hold] }) },
      { region: "sin", weight: 50, summary: machine(sin) },
    ])!
    expect(judged.slo_stop).toEqual(stop)
    const dead = mergeSummaries([
      { region: "fra", weight: 50, summary: machine(fra) },
      { region: "sin", weight: 50, summary: machine(sin, { target_stop: { reason: "no_response" } }) },
    ])!
    expect(dead.target_stop).toEqual({ reason: "no_response" })
  })

  it("часть без результата не попадает в цифры и помечена потерянной; без единой сводки склеивать нечего", () => {
    const merged = mergeSummaries([
      { region: "fra", weight: 60, summary: machine(fra) },
      { region: "iad", weight: 30, summary: null },
      { region: "sin", weight: 10, summary: machine(sin) },
    ])!
    expect(merged.requests).toBe(7000)
    expect(merged.regions![1]).toEqual({ region: "iad", weight: 30, share: 0.3, lost: true })
    expect(mergeSummaries([{ region: "fra", weight: 1, summary: null }])).toBeUndefined()
    expect(mergeSummaries([])).toBeUndefined()
  })

  it("если у части нет гистограммы, общий перцентиль не выдумывается: берётся худший среди частей", () => {
    const { latency_hist: _dropped, ...withoutHistogram } = machine(sin)
    const merged = mergeSummaries([
      { region: "fra", weight: 60, summary: machine(fra) },
      { region: "sin", weight: 10, summary: withoutHistogram },
    ])!
    expect(merged.latency_hist).toBeUndefined()
    expect(merged.latency_ms.p95).toBe(exact(sin, 0.95))
    expect(merged.latency_ms.med).toBe(exact(sin, 0.5))
  })

  it("две одинаковые настоящие машины: вдвое больше запросов, те же перцентили и ступени", () => {
    const merged = mergeSummaries([
      { region: "fra", weight: 50, summary: real },
      { region: "ams", weight: 50, summary: real },
    ])!
    expect(merged.requests).toBe(real.requests * 2)
    expect(merged.unsent_slot).toBe(real.unsent_slot * 2)
    expect(merged.precision).toBe("coarse")
    expect(merged.rps_actual).toBeCloseTo(real.rps_actual * 2, 6)
    expect(merged.duration_s).toBe(real.duration_s)
    // Гистограмма суммы двух одинаковых даёт тот же перцентиль, что гистограмма одной (ранг при
    // удвоенном числе ответов округляется чуть иначе, отсюда расхождение в доли процента).
    for (const [key, q] of [
      ["med", 0.5],
      ["p95", 0.95],
      ["p99", 0.99],
    ] as const) {
      const single = histogramQuantile(real.latency_hist!, q)!
      expect(Math.abs(merged.latency_ms[key] - single) / single, key).toBeLessThan(0.01)
      // И он в пределах шага корзины от точного значения прежнего генератора.
      expect(Math.abs(merged.latency_ms[key] - real.latency_ms[key]) / real.latency_ms[key], key).toBeLessThan(0.22)
    }
    expect(merged.stages).toHaveLength(real.stages!.length)
    merged.stages!.forEach((row, index) => {
      const own = real.stages![index]!
      expect([row.id, row.requests, row.target_rps]).toEqual([own.id, own.requests * 2, own.target_rps])
      expect(Math.abs(row.latency_ms.p95 - own.latency_ms.p95) / own.latency_ms.p95, row.id).toBeLessThan(0.22)
    })
  })

  it("четверти прогона (soak_quarters) склеиваются по q1..q4 с суммой запросов и худшим p95", () => {
    const q = (quarter: "q1" | "q2" | "q3" | "q4", requests: number, failed: number, p95: number, p99: number) => ({
      quarter,
      requests,
      failed_rate: failed / requests,
      latency_ms: { med: p95 / 2, p95, p99 },
    })
    const merged = mergeSummaries([
      {
        region: "fra",
        weight: 60,
        summary: machine(fra, {
          duration_s: 1200,
          soak_quarters: [
            q("q1", 100, 0, 40, 80),
            q("q2", 100, 1, 50, 90),
            q("q3", 100, 2, 70, 120),
            q("q4", 100, 4, 110, 180),
          ],
        }),
      },
      {
        region: "iad",
        weight: 40,
        summary: machine(iad, {
          duration_s: 1200,
          soak_quarters: [
            q("q1", 50, 0, 90, 130),
            q("q2", 50, 0, 95, 140),
            q("q3", 50, 1, 120, 170),
            q("q4", 50, 2, 160, 220),
          ],
        }),
      },
    ])!
    expect(merged.soak_quarters).toHaveLength(4)
    expect(merged.soak_quarters![0]).toEqual({
      quarter: "q1",
      requests: 150,
      failed_rate: 0,
      latency_ms: { med: 45, p95: 90, p99: 130 },
    })
    expect(merged.soak_quarters![3]!.requests).toBe(150)
    expect(merged.soak_quarters![3]!.failed_rate).toBeCloseTo(6 / 150, 6)
    expect(merged.soak_quarters![3]!.latency_ms.p95).toBe(160)
  })

  it("стримы машин: счётчики складываются, перцентили первого события — худшие", () => {
    const stream = (requests: number, p95: number, tokens: number) => ({
      requests,
      events: requests * 40,
      output_tokens: tokens,
      first_event_ms: { med: p95 / 2, p95, p99: p95 * 1.5 },
    })
    const merged = mergeSummaries([
      { region: "fra", weight: 50, summary: machine(fra, { stream: stream(100, 400, 5000) }) },
      { region: "iad", weight: 50, summary: machine(iad, { stream: stream(50, 900, 2500) }) },
    ])!
    expect(merged.stream).toEqual({
      requests: 150,
      events: 6000,
      output_tokens: 7500,
      first_event_ms: { med: 450, p95: 900, p99: 1350 },
    })
    // Без стримов поля нет.
    expect(mergeSummaries([{ region: "fra", weight: 1, summary: machine(fra) }])!.stream).toBeUndefined()
  })

  it("голосовые части: счётчики складываются, turn_hist объединяется", () => {
    const voice = (
      turns: number,
      completed: number,
      noAudio: number,
      hist: ReadonlyArray<readonly [number, number]>,
    ) => ({
      turns,
      completed,
      no_audio: noAudio,
      timeout: 0,
      turn_ms: { med: 500, p95: 1200, p99: 1500 },
      turn_hist: histogramOf(hist, 7),
      agent_speech_ms: { med: 1000, p95: 2000, p99: 2500 },
    })
    const merged = mergeSummaries([
      { region: "fra", weight: 50, summary: machine(fra, { voice: voice(50, 40, 10, [[500_000, 40]]) }) },
      { region: "iad", weight: 50, summary: machine(iad, { voice: voice(50, 45, 5, [[500_000, 45]]) }) },
    ])!
    expect(merged.voice).toMatchObject({ turns: 100, completed: 85, no_audio: 15, timeout: 0 })
    expect(histogramTotal(merged.voice!.turn_hist!)).toBe(85)
    expect(merged.voice!.turn_ms.med).toBeGreaterThan(400)
  })

  it("стримы машин: first_text, first_tool, tool_calls и input_tokens складываются по гистограммам", () => {
    const stream = (textP95: number, toolP95: number) => ({
      requests: 50,
      events: 1000,
      output_tokens: 500,
      input_tokens: 200,
      tool_calls: 20,
      first_event_ms: { med: 100, p95: 200, p99: 300 },
      first_event_hist: histogramOf(
        [
          [100_000, 40],
          [200_000, 10],
        ],
        7,
      ),
      no_first_event: 0,
      first_text_ms: { med: 100, p95: textP95, p99: textP95 * 1.5 },
      first_text_hist: histogramOf(
        [
          [100_000, 25],
          [textP95 * 1000, 10],
        ],
        7,
      ),
      no_first_text: 15,
      first_tool_ms: { med: 200, p95: toolP95, p99: toolP95 * 1.5 },
      first_tool_hist: histogramOf(
        [
          [200_000, 15],
          [toolP95 * 1000, 5],
        ],
        7,
      ),
      no_first_tool: 30,
    })
    const merged = mergeSummaries([
      { region: "fra", weight: 50, summary: machine(fra, { stream: stream(600, 900) }) },
      { region: "iad", weight: 50, summary: machine(iad, { stream: stream(2000, 3000) }) },
    ])!
    const s = merged.stream!
    expect(s.requests).toBe(100)
    expect(s.tool_calls).toBe(40)
    expect(s.input_tokens).toBe(400)
    expect(s.no_first_text).toBe(30)
    expect(s.no_first_tool).toBe(60)
    expect(histogramTotal(s.first_text_hist!)).toBe(70)
    expect(histogramTotal(s.first_tool_hist!)).toBe(40)
    expect(s.first_text_ms!.p95).toBeGreaterThan(1000)
    expect(s.first_tool_ms!.p95).toBeGreaterThan(1500)
    expect(histogramQuantile(s.first_text_hist!, 0.5)).toBeLessThan(500)
  })

  it("сессии WebSocket машин: счётчики складываются, перцентили худшие, средняя длина — по сессиям", () => {
    const socket = (sessions: number, replyP95: number, avg: number) => ({
      sessions,
      dropped: 1,
      messages: sessions * 5,
      connect_ms: { med: 10, p95: 20, p99: 30 },
      reply_ms: { med: replyP95 / 2, p95: replyP95, p99: replyP95 * 2 },
      session_ms: { avg, med: avg, p95: avg },
    })
    const merged = mergeSummaries([
      { region: "fra", weight: 50, summary: machine(fra, { websocket: socket(300, 40, 30_000) }) },
      { region: "iad", weight: 50, summary: machine(iad, { websocket: socket(100, 90, 10_000) }) },
    ])!
    expect(merged.websocket).toEqual({
      sessions: 400,
      dropped: 2,
      messages: 2000,
      connect_ms: { med: 10, p95: 20, p99: 30 },
      reply_ms: { med: 45, p95: 90, p99: 180 },
      session_ms: { avg: 25_000, med: 30_000, p95: 30_000 },
    })
  })

  it("ws-named-moves: ходы с именем машин складываются, перцентили — по сумме гистограмм", () => {
    const socket = (sent: number, replies: number[]) => ({
      sessions: 10,
      dropped: 0,
      messages: 50,
      connect_ms: { med: 10, p95: 20, p99: 30 },
      reply_ms: { med: 1, p95: 1, p99: 1 },
      session_ms: { avg: 1, med: 1, p95: 1 },
      moves: {
        play_card: {
          step: "play",
          sent,
          replies: replies.length,
          unanswered: sent - replies.length,
          reply_ms: { med: 0, p95: 0, p99: 0 },
          reply_hist: hist(replies),
        },
      },
    })
    const merged = mergeSummaries([
      { region: "fra", weight: 50, summary: machine(fra, { websocket: socket(fra.length + 5, fra) }) },
      { region: "iad", weight: 50, summary: machine(iad, { websocket: socket(iad.length, iad) }) },
    ])!
    const kill = merged.websocket?.moves?.play_card
    expect(kill).toMatchObject({
      step: "play",
      sent: fra.length + iad.length + 5,
      replies: fra.length + iad.length,
      unanswered: 5,
    })
    expect(kill?.reply_ms.p95).toBeCloseTo(exact([...fra, ...iad], 0.95), -1)
  })

  it("summary/2 своего генератора: склеивает operations, steps ступеней, generator, timeline и exemplars", () => {
    const traceId = (n: number) => n.toString(16).padStart(32, "0")
    const partA = machine(fra, {
      operations: [
        {
          operation: "op_checkout",
          method: "POST",
          path: "/checkout",
          requests: fra.length,
          latency_ms: { med: exact(fra, 0.5), p95: exact(fra, 0.95), p99: exact(fra, 0.99) },
          latency_hist: hist(fra),
          intended_hist: hist(fra.map((v) => v + 2)),
        },
      ],
      stages: [
        {
          id: "stage_1",
          duration_s: 60,
          start_rps: 100,
          target_rps: 100,
          requests: fra.length,
          business_operations: fra.length,
          failed_rate: 0,
          latency_ms: { med: exact(fra, 0.5), p95: exact(fra, 0.95), p99: exact(fra, 0.99) },
          latency_hist: hist(fra),
          planned: 6000,
          unsent_dispatch: 0,
          unsent_slot: 0,
          dispatch_delay_p99_ms: 1.2,
          slot_wait_p99_ms: 0.4,
          steps: [
            {
              operation: "op_checkout",
              requests: fra.length,
              failed: 0,
              latency_ms: { med: exact(fra, 0.5), p95: exact(fra, 0.95) },
              latency_hist: hist(fra),
              intended_hist: hist(fra.map((v) => v + 2)),
            },
          ],
        },
      ],
      timeline: [
        {
          t_s: 0,
          seconds: 10,
          sent: 1000,
          failed: 0,
          rps: 100,
          med_ms: 4,
          p99_ms: 6,
          in_flight: 10,
          dispatch_delay_p99_ms: 1.0,
          invalid_seconds: 0,
        },
        {
          t_s: 10,
          seconds: 10,
          sent: 1000,
          failed: 1,
          rps: 100,
          med_ms: 5,
          p99_ms: 8,
          in_flight: 12,
          dispatch_delay_p99_ms: 1.2,
          invalid_seconds: 0,
        },
      ],
      generator: { lag_p99_ms: 1.2, sched_p99_max_ms: 0.8, cpu_pct_max: 35, rss_max_mb: 18, invalid_seconds: 0 },
      exemplars: [
        {
          kind: "slow",
          operation: "op_checkout",
          stage_id: "stage_1",
          at_s: 5,
          status: 200,
          ms: 90,
          trace_id: traceId(1),
          sampled: true,
        },
        {
          kind: "error",
          operation: "op_checkout",
          stage_id: "stage_1",
          at_s: 12,
          status: 503,
          ms: 40,
          trace_id: traceId(2),
          sampled: true,
        },
      ],
    })
    const partB = machine(sin, {
      operations: [
        {
          operation: "op_checkout",
          method: "POST",
          path: "/checkout",
          requests: sin.length,
          latency_ms: { med: exact(sin, 0.5), p95: exact(sin, 0.95), p99: exact(sin, 0.99) },
          latency_hist: hist(sin),
          intended_hist: hist(sin.map((v) => v + 5)),
        },
      ],
      stages: [
        {
          id: "stage_1",
          duration_s: 60,
          start_rps: 100,
          target_rps: 100,
          requests: sin.length,
          business_operations: sin.length,
          failed_rate: 0,
          latency_ms: { med: exact(sin, 0.5), p95: exact(sin, 0.95), p99: exact(sin, 0.99) },
          latency_hist: hist(sin),
          planned: 1000,
          unsent_dispatch: 3,
          unsent_slot: 0,
          dispatch_delay_p99_ms: 7.5,
          slot_wait_p99_ms: 1.1,
          steps: [
            {
              operation: "op_checkout",
              requests: sin.length,
              failed: 2,
              latency_ms: { med: exact(sin, 0.5), p95: exact(sin, 0.95) },
              latency_hist: hist(sin),
              intended_hist: hist(sin.map((v) => v + 5)),
            },
          ],
        },
      ],
      timeline: [
        {
          t_s: 0,
          seconds: 10,
          sent: 160,
          failed: 0,
          rps: 16,
          med_ms: 180,
          p99_ms: 210,
          in_flight: 4,
          dispatch_delay_p99_ms: 7.5,
          invalid_seconds: 2,
        },
        {
          t_s: 10,
          seconds: 10,
          sent: 160,
          failed: 2,
          rps: 16,
          med_ms: 185,
          p99_ms: 215,
          in_flight: 5,
          dispatch_delay_p99_ms: 6.0,
          invalid_seconds: 1,
        },
      ],
      generator: { lag_p99_ms: 7.5, sched_p99_max_ms: 3.1, cpu_pct_max: 91, rss_max_mb: 24, invalid_seconds: 3 },
      exemplars: [
        {
          kind: "slow",
          operation: "op_checkout",
          stage_id: "stage_1",
          at_s: 8,
          status: 200,
          ms: 215,
          trace_id: traceId(3),
          sampled: true,
        },
        // Дубль trace_id не повторяется.
        {
          kind: "slow",
          operation: "op_checkout",
          stage_id: "stage_1",
          at_s: 5,
          status: 200,
          ms: 90,
          trace_id: traceId(1),
          sampled: true,
        },
      ],
    })

    const merged = mergeSummaries([
      { region: "fra", weight: 85, summary: partA },
      { region: "sin", weight: 15, summary: partB },
    ])!
    // Итоговая сводка проходит реальную схему capacitylab.summary/2.
    expect(() => Schema.decodeUnknownSync(SummarySchema)(merged)).not.toThrow()

    const all = [...fra, ...sin]
    expect(merged.operations).toHaveLength(1)
    expect(merged.operations![0]!.requests).toBe(all.length)
    expect(Math.abs(merged.operations![0]!.latency_ms.p95 - exact(all, 0.95)) / exact(all, 0.95)).toBeLessThan(0.006)
    expect(histogramTotal(merged.operations![0]!.intended_hist!)).toBe(all.length)

    // Ступень сохраняет steps, dispatch_delay_p99_ms и slot_wait_p99_ms.
    const st = merged.stages![0]!
    expect(st.dispatch_delay_p99_ms).toBe(7.5)
    expect(st.slot_wait_p99_ms).toBe(1.1)
    expect(st.steps).toHaveLength(1)
    expect(st.steps![0]!.requests).toBe(all.length)
    expect(st.steps![0]!.failed).toBe(2)
    expect(Math.abs(st.steps![0]!.latency_ms.p95 - exact(all, 0.95)) / exact(all, 0.95)).toBeLessThan(0.006)

    // Самоконтроль берёт худшую машину, так что перегрузка одного шарда не теряется.
    expect(merged.generator).toEqual({
      lag_p99_ms: 7.5,
      sched_p99_max_ms: 3.1,
      cpu_pct_max: 91,
      rss_max_mb: 24,
      invalid_seconds: 3,
    })
    // Таймлайн складывает sent/rps/in_flight по секундам.
    expect(merged.timeline).toHaveLength(2)
    expect(merged.timeline![0]).toMatchObject({
      t_s: 0,
      sent: 1160,
      rps: 116,
      in_flight: 14,
      p99_ms: 210,
      invalid_seconds: 2,
    })
    // Примеры без дублей.
    expect(merged.exemplars?.map((e) => e.trace_id)).toEqual([traceId(1), traceId(2), traceId(3)])

    // Правило у всех гистограмм одно: нет её у части с замерами — нет и у суммы, а перцентиль у худшей машины.
    const noHistOp: Summary = {
      ...partB,
      operations: [
        {
          operation: "op_checkout",
          method: "POST",
          path: "/checkout",
          requests: sin.length,
          latency_ms: partB.operations![0]!.latency_ms,
        },
      ],
    }
    const [checkout] = mergeSummaries([
      { region: "fra", weight: 50, summary: partA },
      { region: "sin", weight: 50, summary: noHistOp },
    ])!.operations!
    expect(checkout!.latency_hist).toBeUndefined()
    expect(checkout!.latency_ms.p95).toBe(
      Math.max(partA.operations![0]!.latency_ms.p95, partB.operations![0]!.latency_ms.p95),
    )
  })

  it("недостоверная секунда без invalid_seconds не теряется при склейке и сжатии таймлайна", () => {
    const gen = { lag_p99_ms: 1, sched_p99_max_ms: 1, cpu_pct_max: 10, rss_max_mb: 10, invalid_seconds: 0 }
    // 400 односекундных точек без invalid_seconds, у первой задержка отправки выше порога 5 ms.
    const timeline = Array.from({ length: 400 }, (_, i) => ({
      t_s: i,
      seconds: 1,
      sent: 10,
      failed: 0,
      rps: 10,
      med_ms: 1,
      p99_ms: 2,
      in_flight: 1,
      dispatch_delay_p99_ms: i === 0 ? 9 : 1,
    }))
    const part = machine(fra, { timeline, generator: gen })
    const parallel = mergeSummaries([
      { region: "fra", weight: 50, summary: part },
      { region: "sin", weight: 50, summary: part },
    ])!
    expect(parallel.timeline!.length).toBeLessThanOrEqual(300)
    // Машины идут одновременно: максимум, а не сумма.
    expect(sumOf(parallel.timeline!.map((p) => p.invalid_seconds ?? 0))).toBe(1)
  })

  it("параллельные таймлайны с разным шагом раскладываются на общую сетку, rps = sent / seconds", () => {
    const point = (t_s: number, seconds: number, sent: number) => ({
      t_s,
      seconds,
      sent,
      failed: 0,
      rps: sent / seconds,
      med_ms: 1,
      p99_ms: 2,
      in_flight: 1,
    })
    const a = machine(fra, { timeline: [point(0, 10, 1000), point(10, 10, 1000)] })
    const b = machine(sin, { timeline: Array.from({ length: 20 }, (_, i) => point(i, 1, 50)) })
    const merged = mergeSummaries([
      { region: "fra", weight: 50, summary: a },
      { region: "sin", weight: 50, summary: b },
    ])!
    expect(merged.timeline).toHaveLength(2)
    expect(merged.timeline![0]).toMatchObject({ t_s: 0, seconds: 10, sent: 1500, rps: 150 })
    expect(merged.timeline![1]).toMatchObject({ t_s: 10, seconds: 10, sent: 1500, rps: 150 })
  })
})

describe("склейка media (livekit-media)", () => {
  const together = (summaries: ReadonlyArray<Summary>) =>
    mergeSummaries(summaries.map((summary, i) => ({ region: ["fra", "iad"][i]!, weight: 50, summary })))
  const mediaOf = (participants: number, packets: number, loss: number) => ({
    step: "play",
    participants,
    cancelled: participants,
    connect_ms: { med: 100, p95: 200, p99: 300 },
    first_ms: { med: 20, p95: 40, p99: 60 },
    packets,
    loss,
    jitter_ms: 5,
    in_kbps: 300,
    out_kbps: 32,
    tracks: { expected: participants * 9, received: participants * 9 },
  })
  it("loss взвешивается по пакетам, а не по участникам: малая часть с большой потерей не тянет весь прогон", () => {
    const merged = together([
      machine(fra.slice(0, 100), { media: mediaOf(10, 99_000, 0.01) }),
      machine(fra.slice(0, 100), { media: mediaOf(10, 500, 0.5) }),
    ])!
    // потеряно 1000 + 500 из ожидавшихся 100 000 + 1000
    expect(merged.media!.packets).toBe(99_500)
    expect(merged.media!.loss).toBeCloseTo(1500 / 101_000, 6)
    expect(merged.media!.participants).toBe(20)
    expect(merged.media!.video).toBeUndefined()
  })
  it("видео склеивается отдельно: пакеты складываются, битрейт — средний по всем участникам", () => {
    const merged = together([
      machine(fra.slice(0, 100), {
        media: { ...mediaOf(10, 1000, 0), video: { packets: 9000, loss: 0.1, in_kbps: 3000 } },
      }),
      machine(fra.slice(0, 100), { media: mediaOf(10, 1000, 0) }),
    ])!
    expect(merged.media!.video).toEqual({ packets: 9000, loss: expect.closeTo(0.1, 6), in_kbps: 1500 })
  })
})

describe("ответы WebSocket шага ступени (steps[].websocket)", () => {
  const part = (replies: ReadonlyArray<number>, unanswered?: number): Summary =>
    machine([10, 10], {
      stages: [
        {
          id: "s1",
          duration_s: 60,
          start_rps: 1,
          target_rps: 1,
          requests: 2,
          business_operations: 2,
          failed_rate: 0,
          latency_ms: { med: 10, p95: 10, p99: 10 },
          latency_hist: hist([10, 10]),
          steps: [
            {
              operation: "ws",
              requests: 2,
              failed: 0,
              latency_ms: { med: 10, p95: 10 },
              latency_hist: hist([10, 10]),
              websocket: {
                reply_hist: hist(replies),
                ...(unanswered === undefined ? {} : { answer_unanswered: unanswered }),
              },
            },
          ],
        },
      ],
    })

  it("гистограммы и неотвеченные частей складываются: по ним судят reply_pXX с operations", () => {
    const step = mergeSummaries([
      { region: "fra", weight: 1, summary: part([100, 100]) },
      { region: "iad", weight: 1, summary: part([900], 3) },
    ])?.stages?.[0]?.steps?.[0]
    expect(histogramTotal(step!.websocket!.reply_hist!)).toBe(3)
    expect(step!.websocket!.answer_unanswered).toBe(3)
  })

  it("часть с нагрузкой без ответов шага делает шаг неизмеренным, а не «годным по остальным регионам»", () => {
    const silent = part([100])
    const { websocket: _dropped, ...bare } = silent.stages![0]!.steps![0]!
    const step = mergeSummaries([
      { region: "fra", weight: 1, summary: part([100, 100]) },
      { region: "iad", weight: 1, summary: { ...silent, stages: [{ ...silent.stages![0]!, steps: [bare] }] } },
    ])?.stages?.[0]?.steps?.[0]
    expect(step!.requests).toBe(4)
    expect(step!.websocket).toBeUndefined()
  })

  it("регион, где не ответил никто, не отнимает гистограмму ответов у прогона", () => {
    const zero = { med: 0, p95: 0, p99: 0 }
    const websocket = { sessions: 3, dropped: 0, messages: 0, connect_ms: zero, session_ms: { avg: 0, med: 0, p95: 0 } }
    const merged = mergeSummaries([
      {
        region: "fra",
        weight: 1,
        summary: {
          ...part([100]),
          websocket: { ...websocket, reply_ms: { med: 100, p95: 100, p99: 100 }, reply_hist: hist([100, 100]) },
        },
      },
      {
        region: "iad",
        weight: 1,
        summary: { ...part([100]), websocket: { ...websocket, reply_ms: zero, answer_unanswered: 3 } },
      },
    ])?.websocket
    expect(histogramTotal(merged!.reply_hist!)).toBe(2)
    expect(merged!.answer_unanswered).toBe(3)
  })
})

describe("groups", () => {
  it("складывает проходы и времена групп двух машин", () => {
    const group = (path: string, samples: ReadonlyArray<number>, failed?: number) => ({
      workflow: "buy",
      path,
      runs: samples.length + (failed ?? 0),
      ...(failed === undefined ? {} : { failed }),
      duration_ms: { med: exact(samples, 0.5), p95: exact(samples, 0.95), p99: exact(samples, 0.99) },
      duration_hist: hist(samples),
    })
    const parts = [machine([5], { groups: [group("page", [100, 110], 1), group("page/pay", [10])] })]
    parts.push(machine([5], { groups: [group("page", [900, 910, 920])] }))
    const merged = mergeSummaries(parts.map((summary, i) => ({ region: ["fra", "iad"][i]!, weight: 1, summary })))!
    expect(Schema.is(SummarySchema)(merged)).toBe(true)
    const page = merged.groups!.find(({ path }) => path === "page")!
    expect([page.runs, page.failed, histogramTotal(page.duration_hist!)]).toEqual([6, 1, 5])
    expect(page.duration_ms!.med).toBeGreaterThan(890)
    expect(p95Maps(merged).groups_p95!["buy: page/pay"]).toBeCloseTo(10, 1)
  })
})

describe("соединения, байты и подробности точек (3.10–3.13)", () => {
  const conns = {
    closed_local: 0,
    reset: 0,
    refused: 1,
    timeout: 0,
    tls_full: 0,
    tls_resumed: 0,
    dns: 1,
    dns_failed: 0,
  }
  const part = (region: string, at: number, reasons: Record<string, number>, hosts: number) => ({
    region,
    weight: 1,
    summary: machine([10, 20], {
      traffic: { body_in: 100, body_out: 10, wire_in: 150, wire_out: 40, overhead_in: 5 },
      connections: {
        ...conns,
        open_max: 7,
        opened: 9,
        closed_remote: 4,
        reused_requests: 5,
        by_address: Array.from({ length: hosts }, (_, i) => ({
          address: `10.0.0.${i + 1}`,
          host: "target",
          opened: 1,
          refused: 0,
          reset: 0,
          requests: i + 1,
        })),
      },
      timeline: [0, 1].map((t_s) => ({
        ...{ t_s, seconds: 1, sent: 1, failed: 1, rps: 1, med_ms: 10, p99_ms: 10, in_flight: 1 },
        open_conns: t_s === at ? 7 : 1,
        more: { status: [0, 0, 0, 1, 0], reasons, phases: { wait: [5, 9] }, bytes_in: 75, bytes_out: 20 },
      })),
      websocket: {
        ...{ sessions: 4, dropped: 3, messages: 0 },
        ...{ connect_ms: { med: 1, p95: 1, p99: 1 }, reply_ms: { med: 0, p95: 0, p99: 0 } },
        ...{ session_ms: { avg: 1, med: 1, p95: 1 }, closed: { r1011: 3, s1000: 1 } },
      },
    }),
  })
  const sum = mergeSummaries([
    part("fra", 0, { a: 5, b: 4, common: 3 }, 15),
    part("iad", 1, { c: 5, d: 4, common: 3 }, 16),
  ])!

  it("счётчики складываются, открытые разом — по общим секундам, а не суммой пиков", () => {
    expect(sum.traffic).toEqual({ body_in: 200, body_out: 20, wire_in: 300, wire_out: 80, overhead_in: 10 })
    expect([sum.connections!.opened, sum.connections!.closed_remote, sum.connections!.open_max]).toEqual([18, 8, 8])
    expect(sum.websocket!.closed).toEqual({ r1011: 6, s1000: 2 })
    Schema.decodeUnknownSync(SummarySchema)(sum)
  })
  it("третья причина обеих машин не теряется, но в точке прогона причин две", () => {
    expect(sum.timeline![0]!.more!.status).toEqual([0, 0, 0, 2, 0])
    expect(sum.timeline![0]!.more!.reasons).toEqual({ common: 6, a: 5, other: 13 })
  })
  it("адресов не больше шестнадцати, остаётся один и тот же набор, запросы не теряются", () => {
    const rows = sum.connections!.by_address!
    const many = mergeSummaries([part("a", 0, {}, 40), part("b", 0, {}, 40)])!.connections!.by_address!
    expect(rows.length).toBe(16)
    expect(rows.reduce((all, row) => all + row.requests, 0)).toBe(256)
    expect([many.length, many.at(-1)!.address]).toEqual([16, "_other"])
  })
})

describe("соединения шага", () => {
  const at = (from: number, address: (i: number) => string) => ({
    region: `r${from}`,
    weight: 1,
    summary: machine([1], {
      operations: [
        {
          operation: "a",
          method: "GET",
          path: "/a",
          requests: 16,
          latency_ms: { med: 1, p95: 1, p99: 1 },
          connection: {
            tls: { "1.3 TLS_AES_128_GCM_SHA256 X25519": 16 },
            addresses: Array.from({ length: 16 }, (_, i) => ({
              address: address(from + i),
              requests: 1,
              failed: i % 2,
              p95_ms: from + i,
            })),
          },
        },
      ],
    }),
  })
  it("адрес складывается, лишние уходят в other, запросы не теряются", () => {
    const { tls, addresses } = mergeSummaries([at(0, String), at(8, String)])!.operations![0]!.connection!
    expect(tls).toEqual({ "1.3 TLS_AES_128_GCM_SHA256 X25519": 32 })
    expect(addresses.length).toBe(16)
    expect(addresses.reduce((n, row) => n + row.requests, 0)).toBe(32)
    expect(addresses.reduce((n, row) => n + row.failed, 0)).toBe(16)
    expect(addresses.find((row) => row.address === "9")).toEqual({ address: "9", requests: 2, failed: 2, p95_ms: 9 })
    expect(addresses.at(-1)).toMatchObject({ address: "other", p95_ms: 23 })
  })
})

describe("TLS машин", () => {
  type Rows = NonNullable<Summary["tls_connections"]>
  const at = (rows: Rows, days_left: number, med: number) => {
    const ms = { med, p95: med, p99: med }
    const host = "shop:443"
    const certificate = {
      host,
      subject: "CN=shop",
      names: ["shop"],
      issuer: "CN=ca",
      not_after: "2027-01-04T00:00:00Z",
    }
    return {
      region: `r${days_left}-${rows.length}-${med}`,
      weight: 1,
      summary: machine([1], {
        tls_connections: rows,
        tls_handshakes: { full: 1, resumed: 2, full_ms: ms },
        certificates: [{ ...certificate, days_left, chain_len: 2 }],
        warnings: [{ code: "certificate_expires", workflow: host, count: days_left }],
      }),
    }
  }
  const row = (cipher: string, connections: number) => ({ version: "1.3", cipher, group: "X25519", connections })
  it("соединения и рукопожатия складываются, дни до конца сертификата — нет", () => {
    const sum = mergeSummaries([at([row("A", 2)], 9, 5), at([row("B", 9), row("A", 4)], 8, 3)])!
    expect(sum.tls_connections).toEqual([row("B", 9), row("A", 6)])
    expect(sum.tls_handshakes).toEqual({ full: 2, resumed: 4, full_ms: { med: 5, p95: 5, p99: 5 } })
    expect(sum.certificates!.map((one) => one.days_left)).toEqual([8])
    expect(sum.warnings).toEqual([{ code: "certificate_expires", workflow: "shop:443", count: 8 }])
    Schema.decodeUnknownSync(SummarySchema)(sum)
  })
  it("семнадцатая разновидность соединения уходит в other, соединения не теряются", () => {
    const many = (from: number) => Array.from({ length: 12 }, (_, i) => row(`C${from + i}`, 1))
    const rows = mergeSummaries([at(many(0), 9, 1), at(many(6), 9, 1)])!.tls_connections!
    expect([rows.length, rows.reduce((all, one) => all + one.connections, 0)]).toEqual([16, 24])
    expect(rows.at(-1)!.cipher).toBe("other")
  })
})

describe("поля движка, которых сервис раньше не читал", () => {
  const ms = (p95: number) => ({ med: 1, p95, p99: p95 })
  const grpc = (UNAVAILABLE: number) => ({
    codes: { OK: 4, UNAVAILABLE },
    bytes: { sent: 1, received: 2, received_unpacked: 3 },
    reasons: { STOCK: UNAVAILABLE },
  })
  const wire = (GET: number) => ({
    ...{ sent: 2, received: 1, bytes_out: 20, bytes_in: 10, opened: 1 },
    ...{ codes: { WRONGTYPE: 1 }, counts: { late: 2 }, commands: { GET: { med: 1, p95: GET } } },
  })
  const role = (workflow: string, outcome: "ok" | "failed") => ({
    ...{ ok: outcome === "ok", step: "seed", status: 503, workflow, outcome, duration_ms: 12.5, required: false },
    output_limit: { step: "seed", output: "rows", bytes: 70_000, limit: 65_536 },
  })
  /** `n` различает машины: счётчики 1 и 2, худшее — у второй. */
  const part = (n: 1 | 2) => ({
    region: `r${n}`,
    weight: 1,
    summary: machine([1], {
      ...{
        environment: "staging",
        seed: "s1",
        data_skew: [{ workflow: "buy", input: "user", rows: 9, top10_share: 0.8 }],
      },
      overrides: [{ host: "shop", address: "203.0.113.7" }],
      dns: [{ host: "shop", lookups: n, failures: 0, changes: [{ at_s: n, addresses: [`10.0.0.${n}`] }] }],
      generator_stop: { reason: "generator_overloaded", cause: "cpu", from_s: n, seconds: 5 },
      setups: [role("prepare", n === 1 ? "ok" : "failed")],
      teardowns: [role("clean", n === 1 ? "ok" : "failed")],
      teardown: { ok: n === 1, step: "drop", status: 500 + n },
      ...(n === 1 ? { setup_reused: true, workflows_dropped: [{ workflow: "refund", reason: "setup prepare" }] } : {}),
      failures: [
        {
          ...{ operation: "find", method: "GET", path: "/f", requests: 90, failed: 40, reasons: { http_5xx: 40 } },
          texts: ["a", "b", "c", "d", n === 1 ? "e" : "f"].map((text, i) => ({
            reason: "http_5xx",
            text,
            count: 6 - i,
          })),
          texts_other: 20,
        },
      ],
      naughty: [
        { step: "find", input: "q", string: 7, failed: n },
        { step: "find", input: "q", string: 10 + n, failed: 9 },
      ],
      server_timing: [{ step: "find", name: "db", n, med_ms: 1, p95_ms: n, p99_ms: n, hist: hist([n]) }],
      flow_nodes: [{ workflow: "buy", step: "loop", executed: n, allowed: 5, simulated: 2 * n, simulated_failed: 1 }],
      pools: [{ target: "db", size: 4, open_max: n, taken: 3, waited: 1, wait_ms: 0.5, wait_timeouts: 0 }],
      operations: [
        {
          ...{ operation: "find", method: "GET", path: "/f", requests: 1, latency_ms: ms(n), latency_hist: hist([n]) },
          ...{ outputs_max_bytes: 100 * n, grpc: grpc(n), wire: wire(n) },
        },
      ],
      stages: [
        {
          ...{ id: "s", duration_s: 60, start_rps: 1, target_rps: 1, requests: 1, business_operations: 1 },
          ...{ failed_rate: 0, latency_ms: ms(n), seconds: 59 + n, invalid_seconds: n, unreliable: n === 2 },
          steps: [{ operation: "find", requests: 1, failed: 0, latency_ms: { med: 1, p95: n }, grpc: grpc(n) }],
        },
      ],
      workflows: [
        {
          ...{ workflow: "buy", iterations: 9, duration_ms: ms(n), duration_hist: hist([n]) },
          outcomes: { completed: 3, failed: 6, refused: 0, interrupted: 0 },
          failed_at: [
            { step: "loop", count: 4 * n, code: "loop_limit" },
            { step: "pay", count: 1, code: n === 1 ? "timeout" : "condition_failed" },
          ],
          user_setup: {
            ...{ runs: n, failed: 1, users_lost: n - 1, duration_ms: ms(n), duration_hist: hist([n]) },
            ...{ renewed: 0, requests: 2, failed_requests: 1, failed_at: [{ step: "login", count: n }] },
          },
          user_teardown: { runs: n, failed: 0, missed: 1 },
        },
      ],
      timeline: [
        {
          ...{ t_s: 0, seconds: 1, sent: 1, failed: 0, rps: 1, med_ms: 1, p99_ms: 1, in_flight: 1 },
          mqtt_open: 10 * n,
        },
      ],
    }),
  })
  const strict = Schema.decodeUnknownSync(SummarySchema, { onExcessProperty: "error" })
  const parts = [part(1), part(2)]
  const sum = mergeSummaries(parts)!

  it("схема принимает их строго: ни часть, ни итог ничего не теряют", () => {
    for (const { summary } of parts) expect(strict(summary)).toEqual(summary)
    expect(strict(JSON.parse(JSON.stringify(sum)))).toEqual(JSON.parse(JSON.stringify(sum)))
  })

  it("общее у прогона берётся у первой части, уборка — у последней", () => {
    const one = parts[0]!.summary
    for (const key of ["environment", "seed", "data_skew", "overrides", "generator_stop", "setups"] as const)
      expect(sum[key]).toEqual(one[key])
    expect([sum.setup_reused, sum.workflows_dropped]).toEqual([true, one.workflows_dropped])
    expect([sum.teardowns, sum.teardown]).toEqual([parts[1]!.summary.teardowns, parts[1]!.summary.teardown])
  })

  it("остановка из-за прокси проходит схему и склейку и не выдаётся за нехватку ресурсов", () => {
    const stop = { reason: "proxy" as const, cause: "proxy_unreachable", from_s: 3, seconds: 15 }
    const summary = strict({ ...parts[0]!.summary, generator_stop: stop })
    expect(mergeSummaries([{ ...parts[0]!, summary }, parts[1]!])!.generator_stop).toEqual(stop)
    expect(generatorStopText(stop)).toContain("the proxy in front of the target failed (proxy_unreachable)")
    expect(generatorStopText({ ...stop, reason: "generator_overloaded", cause: "cpu" })).toContain("short of CPU")
  })

  it("счёт складывается, худшее остаётся", () => {
    expect(sum.dns).toMatchObject([{ lookups: 3, changes: [{ at_s: 1 }, { at_s: 2 }] }])
    expect(sum.naughty!.map((row) => [row.string, row.failed])).toEqual([
      [11, 9],
      [12, 9],
      [7, 3],
    ])
    // Шестой текст ушёл в остальные: ответы не теряются.
    expect(sum.failures).toMatchObject([
      {
        texts: [{ text: "a", count: 12 }, { text: "b" }, { text: "c" }, { text: "d" }, { text: "e" }],
        texts_other: 42,
      },
    ])
    expect(sum.server_timing).toMatchObject([{ step: "find", name: "db", n: 3 }])
    expect(sum.flow_nodes).toMatchObject([{ executed: 3, allowed: 5, simulated: 6, simulated_failed: 2 }])
    expect(sum.pools).toMatchObject([{ size: 8, open_max: 3, wait_ms: 1 }])
    const [operation] = sum.operations!
    expect(operation).toMatchObject({ outputs_max_bytes: 200, grpc: { codes: { OK: 8, UNAVAILABLE: 3 } } })
    expect(operation!.wire).toMatchObject({ sent: 4, codes: { WRONGTYPE: 2 }, commands: { GET: { p95: 2 } } })
    const [stage] = sum.stages!
    expect(stage).toMatchObject({ seconds: 61, invalid_seconds: 2, unreliable: true })
    expect(stage!.steps![0]!.grpc).toMatchObject({ codes: { UNAVAILABLE: 3 }, reasons: { STOCK: 3 } })
    expect(sum.timeline![0]!.mqtt_open).toBe(30)
  })

  it("причина провала узла остаётся, если у частей она одна, и видна в отчёте", () => {
    const [workflow] = sum.workflows!
    expect(workflow!.failed_at).toEqual([
      { step: "loop", count: 12, code: "loop_limit" },
      { step: "pay", count: 2 },
    ])
    expect(outcomeLines(sum).join("\n")).toContain("(loop 12 loop_limit, pay 2)")
    expect(workflow!.user_setup).toMatchObject({ runs: 3, users_lost: 1, failed_at: [{ step: "login", count: 3 }] })
    expect(workflow!.user_teardown).toEqual({ runs: 3, failed: 0, missed: 2 })
  })
})
