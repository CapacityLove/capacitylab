import { describe, expect, it } from "vitest"
import {
  capPoints,
  nextProgress,
  progressSnapshotOf,
  PROGRESS_POINTS_LIMIT,
  type ProgressPoint,
} from "../shared/analysis/progress"
import { liveCurve } from "../shared/analysis/views/run"
import { liveOperationRows } from "../shared/analysis/views/series"

const snap = (elapsed_s: number, sent: number, failed = 0, p99_ms = 50) => ({
  schema: "capacitylab.progress/2",
  elapsed_s,
  iterations: sent,
  in_flight: 1,
  sent,
  failed,
  p99_ms,
})

describe("точки хода", () => {
  it("точка — разница накопленных счётчиков; окно 4 s / 40 запросов — 10 запросов/s", () => {
    const first = nextProgress(null, snap(2, 20))
    expect(first.points).toEqual([{ t_s: 0, seconds: 2, sent: 20, failed: 0, p99_ms: 50 }])
    const second = nextProgress(first, snap(6, 60, 1, 80))
    expect(second.points).toEqual([
      { t_s: 0, seconds: 2, sent: 20, failed: 0, p99_ms: 50 },
      { t_s: 2, seconds: 4, sent: 40, failed: 1, p99_ms: 80 },
    ])
    expect(liveCurve(second.points as ProgressPoint[]).fact.at(-1)).toEqual({ t: 6, v: 10 })
    // Та же секунда или счётчики назад — точки нет, снимок последний.
    expect((nextProgress(second, snap(6, 61)).points as ProgressPoint[]).length).toBe(2)
    expect((nextProgress(second, snap(7, 5)).points as ProgressPoint[]).length).toBe(2)
  })

  it("не больше 300: две самые старые сливаются, sent сохраняется, p99 — больший", () => {
    let stored: Record<string, unknown> = {
      schema: "capacitylab.progress/2",
      elapsed_s: 0,
      sent: 0,
      failed: 0,
      points: [],
    }
    for (let s = 1; s <= PROGRESS_POINTS_LIMIT; s++)
      stored = nextProgress(stored, snap(s, s * 10, 0, s === 1 ? 900 : 50))
    expect((stored.points as ProgressPoint[]).length).toBe(PROGRESS_POINTS_LIMIT)
    const next = nextProgress(stored, snap(PROGRESS_POINTS_LIMIT + 1, (PROGRESS_POINTS_LIMIT + 1) * 10))
    const points = next.points as ProgressPoint[]
    expect(points.length).toBe(PROGRESS_POINTS_LIMIT)
    expect(points.reduce((sum, p) => sum + p.sent, 0)).toBe((PROGRESS_POINTS_LIMIT + 1) * 10)
    expect(points[0]).toEqual({ t_s: 0, seconds: 2, sent: 20, failed: 0, p99_ms: 900 })
    expect(capPoints([], 300)).toEqual([])
  })

  it("посекундные счёты 5↔8 сглаживаются окном 5 s", () => {
    const points = [5, 8, 5, 8, 5, 8, 5, 8].map((sent, t_s) => ({ t_s, seconds: 1, sent, failed: 0, p99_ms: 10 }))
    const fact = liveCurve(points).fact
    expect(fact.slice(4).map((p) => p.v)).toEqual([6.2, 6.8, 6.2, 6.8])
  })
})

describe("терпимый снимок (ProgressSnapshot)", () => {
  it("испорченные точка, строка и поле снимка выпадают, остальной ход остаётся", () => {
    const previous = {
      elapsed_s: 2,
      sent: 20,
      failed: 0,
      // Испорченная точка и не точка — выпадают, целая остаётся.
      points: [
        { t_s: 0, seconds: 1, sent: "x", failed: 0, p99_ms: 1 },
        null,
        { t_s: 1, seconds: 1, sent: 10, failed: 0, p99_ms: 5 },
      ],
    }
    const next = nextProgress(previous, {
      elapsed_s: 3,
      sent: 30,
      failed: 1,
      p99_ms: 7,
      transactions_total: "many",
      operations: [
        7,
        { operation: "a", sent: "bad", failed: 1 },
        { operation: "b", sent: 4, failed: 0, recent_p95_ms: 2 },
      ],
      game: "not a game",
    })
    // Не строка (7) выпадает; у строки «a» — только испорченный `sent`; у снимка — `transactions_total` и `game`.
    expect(next.series).toEqual({ workflows: [], operations: ["a", "b"] })
    expect(next.points).toEqual([
      { t_s: 1, seconds: 1, sent: 10, failed: 0, p99_ms: 5 },
      {
        t_s: 2,
        seconds: 1,
        sent: 10,
        failed: 1,
        p99_ms: 7,
        tx: [],
        op_sent: [0, 4],
        op_failed: [1, 0],
        op_p95_ms: [0, 2],
      },
    ])
    expect(liveCurve(next.points as ProgressPoint[]).fact.every((p) => Number.isFinite(p.v))).toBe(true)
  })

  it("сохранённый ход читает та же схема: испорченный заголовок рядов выпадает, точки и таблица остаются", () => {
    const stored = progressSnapshotOf({
      elapsed_s: 4,
      in_flight: -1,
      series: { workflows: "buy", operations: [] },
      points: [
        { t_s: 0, seconds: 4, sent: 40, failed: 0, p99_ms: 9 },
        { t_s: 4, seconds: 1, sent: 1, failed: 0, p99_ms: 9, op_sent: [1, "x"] },
      ],
      operations: [{ operation: "login", sent: 40, failed: "?", p95_ms: 12 }, { sent: 1 }, "junk"],
      media_failed: { token: 2, bad: "x", zero: 0 },
    })
    expect(stored).toEqual({
      elapsed_s: 4,
      points: [
        { t_s: 0, seconds: 4, sent: 40, failed: 0, p99_ms: 9 },
        { t_s: 4, seconds: 1, sent: 1, failed: 0, p99_ms: 9 },
      ],
      operations: [{ operation: "login", sent: 40, p95_ms: 12 }],
      media_failed: { token: 2 },
    })
    expect(liveOperationRows(stored)).toEqual([
      { operation: "login", requests: 40, rps: 10, failedRate: 0, p50: 0, p95: 12, p99: 0, max: 0 },
    ])
    expect(progressSnapshotOf("snapshot")).toEqual({})
  })
})
