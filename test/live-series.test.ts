// Ряды транзакций и операций в ходе и в склейке сводок.
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import {
  capPoints,
  LIVE_STAGES_LIMIT,
  LIVE_STEPS_LIMIT,
  nextProgress,
  PROGRESS_POINTS_LIMIT,
  type ProgressPoint,
} from "../shared/analysis/progress"
import { Summary as SummarySchema } from "../shared/analysis/summary"
import { mergeSummaries } from "../src/merge"
import type { Summary } from "../src/schema"

type Snapshot = Record<string, unknown>
type Op = { operation: string; sent: number; failed?: number; recent_p95_ms?: number }

const snap = (
  elapsed_s: number,
  sent: number,
  series: { total?: number; tx?: Record<string, number>; ops?: ReadonlyArray<Op> } = {},
): Snapshot => ({
  schema: "capacitylab.progress/2",
  elapsed_s,
  iterations: sent,
  in_flight: 1,
  sent,
  failed: 0,
  p99_ms: 50,
  ...(series.total === undefined ? {} : { transactions_total: series.total }),
  ...(series.tx === undefined
    ? {}
    : { transactions: Object.entries(series.tx).map(([workflow, iterations]) => ({ workflow, iterations })) }),
  ...(series.ops === undefined
    ? {}
    : {
        operations: series.ops.map((op) => ({
          failed: 0,
          recent_p95_ms: 0,
          p50_ms: 1,
          p95_ms: 2,
          p99_ms: 3,
          max_ms: 4,
          ...op,
        })),
      }),
})

const run = (snapshots: ReadonlyArray<Snapshot>, from: Snapshot | null = null): Snapshot =>
  snapshots.reduce<Snapshot | null>((stored, s) => nextProgress(stored, s), from)!
const pointsOf = (stored: Snapshot) => stored.points as ProgressPoint[]

describe("ряды хода (nextProgress)", () => {
  it("A missed snapshot loses nothing", () => {
    const earlier = run([snap(5, 50, { total: 80, tx: { buy: 80 } }), snap(9, 90, { total: 95, tx: { buy: 95 } })])
    // Секунды 12–13 потеряны: точка 11→14 несёт всё, что было между ними.
    const stored = run(
      [
        snap(10, 100, { total: 100, tx: { buy: 100 } }),
        snap(11, 110, { total: 110, tx: { buy: 110 } }),
        snap(14, 150, { total: 150, tx: { buy: 150 } }),
      ],
      earlier,
    )
    const buy = pointsOf(stored).slice(-2)
    expect(buy.map((p) => p.tx)).toEqual([[10], [40]])
    expect(buy.map((p) => p.seconds)).toEqual([1, 3])
    expect(buy.reduce((n, p) => n + p.tx![0]!, 0)).toBe(50)
    expect(buy.reduce((n, p) => n + p.tx_total!, 0)).toBe(50)
    // Сумма всех точек — накопленный счётчик последнего снимка: первый снимок считается от 0.
    expect(pointsOf(stored).reduce((n, p) => n + p.tx![0]!, 0)).toBe(150)
  })

  it("заголовок фиксирует первый снимок с рядами: операции — первые 8, имена вне заголовка не учитываются", () => {
    const ops = (k: number, extra: ReadonlyArray<Op> = []) => [
      ...Array.from({ length: 10 }, (_, i) => ({ operation: `op${i}`, sent: k * (i + 1), recent_p95_ms: 100 + i })),
      ...extra,
    ]
    const noSeries = nextProgress(null, snap(1, 10))
    expect(noSeries.series).toBeUndefined()
    expect(pointsOf(noSeries)[0]!.op_sent).toBeUndefined()
    const first = nextProgress(noSeries, snap(2, 20, { total: 3, tx: { browse: 2, buy: 1 }, ops: ops(1) }))
    expect(first.series).toEqual({
      workflows: ["browse", "buy"],
      operations: ["op0", "op1", "op2", "op3", "op4", "op5", "op6", "op7"],
    })
    // Живой таблице — все операции последнего снимка.
    expect((first.operations as unknown[]).length).toBe(10)
    const second = nextProgress(
      first,
      snap(3, 30, { total: 9, tx: { buy: 4, browse: 5, extra: 99 }, ops: ops(2, [{ operation: "late", sent: 500 }]) }),
    )
    expect(second.series).toEqual(first.series)
    const point = pointsOf(second).at(-1)!
    expect(point.tx).toEqual([3, 3])
    expect(point.op_sent).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(point.op_p95_ms).toEqual([100, 101, 102, 103, 104, 105, 106, 107])
    // Снимок той же секунды точки не даёт, а заголовок остаётся.
    expect(nextProgress(second, snap(3, 31, { ops: [] })).series).toEqual(first.series)
  })

  it("счётчик ряда назад — 0, а не отрицательная точка", () => {
    const first = nextProgress(
      null,
      snap(1, 10, { total: 50, tx: { buy: 50 }, ops: [{ operation: "search", sent: 40, failed: 4 }] }),
    )
    const second = nextProgress(
      first,
      snap(2, 20, { total: 20, tx: { buy: 20 }, ops: [{ operation: "search", sent: 45, failed: 1 }] }),
    )
    expect(pointsOf(second).at(-1)).toMatchObject({ tx_total: 0, tx: [0], op_sent: [5], op_failed: [0] })
    // Операции нет в снимке — 0.
    const third = nextProgress(second, snap(3, 30, { total: 25, tx: { buy: 25 }, ops: [] }))
    expect(pointsOf(third).at(-1)).toMatchObject({ tx_total: 5, tx: [5], op_sent: [0], op_failed: [0], op_p95_ms: [0] })
  })

  it("capPoints: две старые точки — массивы складываются, p95 — наибольший", () => {
    const point = (t_s: number, op_sent: number[], op_p95_ms: number[]): ProgressPoint => ({
      t_s,
      seconds: 1,
      sent: 10,
      failed: 0,
      p99_ms: 50,
      tx_total: 4,
      tx: [3, 1],
      op_sent,
      op_failed: [0, 1],
      op_p95_ms,
    })
    const merged = capPoints([point(0, [5, 5], [100, 400]), point(1, [7, 3], [300, 200]), point(2, [1, 1], [1, 1])], 2)
    expect(merged[0]).toEqual({
      t_s: 0,
      seconds: 2,
      sent: 20,
      failed: 0,
      p99_ms: 50,
      tx_total: 8,
      tx: [6, 2],
      op_sent: [12, 8],
      op_failed: [0, 2],
      op_p95_ms: [300, 400],
    })
    expect(merged).toHaveLength(2)
  })
})

/** Сводка части с `timeline` и рядами. */
const part = (
  timeline: ReadonlyArray<Partial<NonNullable<Summary["timeline"]>[number]>>,
  series?: Summary["timeline_series"],
  duration_s = 20,
): Summary => ({
  schema: "capacitylab.summary/2",
  precision: "exact",
  requests: 100,
  failed_rate: 0,
  unsent_dispatch: 0,
  unsent_slot: 0,
  rps_actual: 5,
  duration_s,
  latency_ms: { avg: 10, min: 1, med: 10, p90: 20, p95: 30, p99: 40, max: 50 },
  statuses: { "2xx": 100 },
  ...(series === undefined ? {} : { timeline_series: series }),
  timeline: timeline.map((p) => ({
    t_s: 0,
    seconds: 10,
    sent: 50,
    failed: 0,
    rps: 5,
    med_ms: 10,
    p99_ms: 40,
    in_flight: 1,
    ...p,
  })),
})

const decodes = (summary: Summary) => expect(Schema.decodeUnknownExit(SummarySchema)(summary)._tag).toBe("Success")

describe("ряды в склейке сводок (src/merge.ts)", () => {
  it("Two regions with different operations", () => {
    const names = ["home", "search", "cart", "pay", "login", "profile", "logout"]
    const reversed = [...names].reverse()
    // Регион A: запросы по операции i — 10 + i, p95 — 100 + i; регион B — те же операции в обратном порядке.
    const a = part(
      [0, 10].map((t_s) => ({
        t_s,
        tx_total: 5,
        tx: [5],
        op_sent: names.map((_, i) => 10 + i),
        op_failed: names.map(() => 0),
        op_p95_ms: names.map((_, i) => 100 + i),
      })),
      { workflows: ["buy"], operations: names },
    )
    const b = part(
      [0, 10].map((t_s) => ({
        t_s,
        tx_total: 2,
        tx: [2],
        op_sent: reversed.map((name) => 1000 + names.indexOf(name)),
        op_failed: reversed.map(() => 1),
        op_p95_ms: reversed.map((name) => (name === "home" ? 900 : 50)),
      })),
      { workflows: ["buy"], operations: reversed },
    )
    const merged = mergeSummaries([
      { region: "fra", weight: 1, summary: a },
      { region: "iad", weight: 1, summary: b },
    ])!
    expect(merged.timeline_series).toEqual({ workflows: ["buy"], operations: names })
    expect(merged.timeline).toHaveLength(2)
    for (const point of merged.timeline!) {
      expect(point.op_sent).toEqual(names.map((_, i) => 1010 + 2 * i))
      expect(point.op_failed).toEqual(names.map(() => 1))
      expect(point.op_p95_ms).toEqual(names.map((name, i) => (name === "home" ? 900 : 100 + i)))
      expect(point.tx).toEqual([7])
      expect(point.tx_total).toBe(7)
    }
    decodes(merged)
  })

  it("заголовок склейки — имена первой части, затем новые; имени нет у части — 0", () => {
    const a = part([{ t_s: 0, op_sent: [1, 2], op_failed: [0, 0], op_p95_ms: [10, 20], tx: [1] }], {
      workflows: ["buy"],
      operations: ["home", "search"],
    })
    const b = part([{ t_s: 0, op_sent: [3, 4], op_failed: [0, 1], op_p95_ms: [30, 5], tx: [2] }], {
      workflows: ["browse"],
      operations: ["cart", "home"],
    })
    const merged = mergeSummaries([
      { region: "fra", weight: 1, summary: a },
      { region: "iad", weight: 1, summary: b },
    ])!
    expect(merged.timeline_series).toEqual({ workflows: ["buy", "browse"], operations: ["home", "search", "cart"] })
    expect(merged.timeline![0]).toMatchObject({
      tx: [1, 2],
      op_sent: [5, 2, 3],
      op_failed: [1, 0, 0],
      op_p95_ms: [10, 20, 30],
    })
  })

  it("A part without series", () => {
    const a = part([{ t_s: 0, tx_total: 5, tx: [5], op_sent: [10], op_failed: [0], op_p95_ms: [100] }], {
      workflows: ["buy"],
      operations: ["home"],
    })
    const b = part([{ t_s: 0 }])
    const merged = mergeSummaries([
      { region: "fra", weight: 1, summary: a },
      { region: "iad", weight: 1, summary: b },
    ])!
    expect(merged.timeline_series).toBeUndefined()
    expect(merged.timeline).toHaveLength(1)
    expect(merged.timeline![0]).not.toHaveProperty("op_sent")
    expect(merged.timeline![0]).not.toHaveProperty("tx_total")
    expect(merged.timeline![0]!.sent).toBe(100)
    // Часть без timeline рядов не отменяет.
    const empty = { ...part([]), timeline: undefined }
    const kept = mergeSummaries([
      { region: "fra", weight: 1, summary: a },
      { region: "iad", weight: 1, summary: empty },
    ])!
    expect(kept.timeline_series).toEqual({ workflows: ["buy"], operations: ["home"] })
  })

  it("сетка разной частоты: rebucket складывает соседние точки части, p95 — наибольший", () => {
    const coarse = part([{ t_s: 0, seconds: 2, op_sent: [10], op_failed: [0], op_p95_ms: [50] }], {
      workflows: [],
      operations: ["home"],
    })
    const fine = part(
      [
        { t_s: 0, seconds: 1, op_sent: [3], op_failed: [1], op_p95_ms: [70] },
        { t_s: 1, seconds: 1, op_sent: [4], op_failed: [0], op_p95_ms: [20] },
      ],
      { workflows: [], operations: ["home"] },
    )
    const merged = mergeSummaries([
      { region: "fra", weight: 1, summary: coarse },
      { region: "iad", weight: 1, summary: fine },
    ])!
    expect(merged.timeline).toHaveLength(1)
    expect(merged.timeline![0]).toMatchObject({ op_sent: [17], op_failed: [1], op_p95_ms: [70] })
  })

  it("ряды частей — по имени; сжатие до 300 точек складывает счёты, p95 — наибольший", () => {
    const seconds = (operations: string[], p95: number) =>
      part(
        Array.from({ length: 400 }, (_, i) => ({
          t_s: i,
          seconds: 1,
          tx_total: 1,
          tx: [1],
          op_sent: operations.map(() => 2),
          op_failed: operations.map(() => 0),
          op_p95_ms: operations.map(() => p95),
        })),
        { workflows: ["buy"], operations },
        400,
      )
    const merged = mergeSummaries([
      { region: "fra", weight: 1, summary: seconds(["home", "search"], 10) },
      { region: "iad", weight: 1, summary: seconds(["search", "cart"], 90) },
    ])!
    expect(merged.timeline_series).toEqual({ workflows: ["buy"], operations: ["home", "search", "cart"] })
    expect(merged.timeline).toHaveLength(200)
    const total = (index: number) => merged.timeline!.reduce((n, p) => n + p.op_sent![index]!, 0)
    expect([total(0), total(1), total(2)]).toEqual([800, 1600, 800])
    expect(merged.timeline!.reduce((n, p) => n + p.tx_total!, 0)).toBe(800)
    expect(merged.timeline![99]).toMatchObject({ t_s: 198, seconds: 2, op_sent: [4, 8, 4], op_p95_ms: [10, 90, 90] })
    decodes(merged)
  })
})

describe("объём хранимого хода", () => {
  it("ход на 300 точках × 8 операций × 8 транзакций и 64 ступени × 16 операций", () => {
    const id = (prefix: string, i: number) => `${prefix}-${i}-${"x".repeat(24)}`
    const workflows = Array.from({ length: 8 }, (_, i) => id("workflow", i))
    const operations = Array.from({ length: 16 }, (_, i) => id("GET /api/v1/operation", i))
    let stored: Snapshot | null = null
    for (let s = 1; s <= PROGRESS_POINTS_LIMIT + 1; s++) {
      stored = nextProgress(stored, {
        ...snap(s, s * 1234, {
          total: s * 987,
          ops: operations.map((operation, i) => ({
            operation,
            sent: s * (150 + i * 7),
            failed: Math.floor(s / 50),
            recent_p95_ms: Math.round((123.456 + i) * 1000) / 1000,
          })),
        }),
        transactions: workflows.map((workflow, i) => ({ workflow, iterations: s * (120 + i) })),
      })
    }
    expect(pointsOf(stored!)).toHaveLength(PROGRESS_POINTS_LIMIT)
    expect(pointsOf(stored!).at(-1)!.op_sent).toHaveLength(8)
    const progressBytes = new TextEncoder().encode(JSON.stringify(stored)).length
    const stages = Array.from({ length: LIVE_STAGES_LIMIT }, (_, i) => ({
      id: `s${i + 1}`,
      start_s: i * 60,
      duration_s: 60,
      rps: 100 + i * 10,
      requests: 6000 + i * 600,
      failed: i,
      p95_ms: 123.456,
      verdict: "pass",
      end: "held",
      steps: Array.from({ length: LIVE_STEPS_LIMIT }, (_, k) => [600 + k * 37, k, 98.765 + k]),
      decision: { stage: `s${i + 1}`, start_s: i * 60, rps: 100 + i * 10, outcome: "grow", next_rps: 110 + i * 10 },
    }))
    const stagesBytes = new TextEncoder().encode(JSON.stringify(stages)).length
    console.log(`progress: ${progressBytes} B; stages: ${stagesBytes} B`)
    expect(progressBytes).toBeLessThan(100_000)
    expect(stagesBytes).toBeLessThan(40_000)
  })
})
