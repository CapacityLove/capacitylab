import { describe, expect, it } from "vitest"
import { capPoints, type ProgressPoint } from "../shared/analysis/progress"
import { liveStageMarks, replyLines, summaryStageMarks } from "../shared/analysis/views/series"
import { LATENCY_GAP_S, latencySegments } from "../src/ui/chart-option"

const pt = (t_s: number, seconds = 1): ProgressPoint => ({ t_s, seconds, sent: 1, failed: 0, p99_ms: 10 })

describe("charts-rooms: график времени ответа", () => {
  it("Short gaps join, long pauses break the line", () => {
    // Комнаты раз в 10 s: пачка логинов, 8 пустых секунд, снова пачка — одна линия; пауза 120 s игры — разрыв.
    const values = [
      { t: 1, v: 300 },
      { t: 2, v: 310 },
      ...Array.from({ length: 8 }, (_, k) => ({ t: 3 + k, v: null })),
      { t: 11, v: 320 },
      { t: 11 + LATENCY_GAP_S + 100, v: 330 },
    ]
    const runs = latencySegments(values)
    expect(runs.map((r) => r.map((p) => p.t))).toEqual([[1, 2, 11], [141]])
    // Разрыв ступени — null в тот же момент, что и значение: горизонтали ступеней не склеиваются наклоном.
    expect(
      latencySegments([
        { t: 0, v: 50 },
        { t: 10, v: 50 },
        { t: 10, v: null },
        { t: 10, v: 90 },
        { t: 20, v: 90 },
      ]).length,
    ).toBe(2)
  })

  it("Old live points coarsen 2 → 4 → 8 s instead of the first point eating the start", () => {
    let points = Array.from({ length: 16 }, (_, k) => pt(k))
    points = capPoints(points, 8)
    expect(points.map((p) => p.seconds)).toEqual([2, 2, 2, 2, 2, 2, 2, 2])
    points = capPoints([...points, pt(16), pt(17)], 8)
    // Самые короткие пары — новые секунды, затем старые склеиваются по две: начало хода на оси, t_s первой — 0.
    expect(points[0]!.t_s).toBe(0)
    expect(points.reduce((s, p) => s + p.seconds, 0)).toBe(18)
    expect(Math.max(...points.map((p) => p.seconds))).toBeLessThanOrEqual(4)
  })

  it("Search stage marks name the level in the scenario's units", () => {
    const summary = {
      search: {
        from: 16,
        to: 48,
        precision: 0.1,
        end: "holds_to",
        unit: "rooms",
        unit_names: { one: "game", many: "games" },
        decisions: [
          { stage: "s1", start_s: 0, level: 16, outcome: "pass" },
          { stage: "s2", start_s: 290, level: 32, outcome: "pass" },
        ],
      },
    } as never
    expect(summaryStageMarks(summary)).toEqual([
      { t: 0, label: "16 games" },
      { t: 290, label: "32 games" },
    ])
    const live = [
      {
        id: "s1",
        start_s: 0,
        duration_s: 290,
        rps: 16,
        requests: 0,
        failed: 0,
        p95_ms: 0,
        end: "pass",
        decision: { stage: "s1", start_s: 0, level: 16, outcome: "pass" },
        units: { one: "game", many: "games" },
      },
    ]
    expect(liveStageMarks(live as never)).toEqual([{ t: 0, label: "16 games" }])
  })

  it("Move replies are drawn per stage, per named move", () => {
    const ws = (p95: number, kill: number) => ({
      reply_ms: { med: 50, p95, p99: p95 },
      moves: {
        play_card: { step: "play", sent: 3, replies: 3, unanswered: 0, reply_ms: { med: kill, p95: kill, p99: kill } },
      },
    })
    const summary = {
      stages: [
        { id: "s1", duration_s: 290, websocket: ws(110, 900) },
        { id: "s2", duration_s: 300, websocket: ws(140, 1200) },
      ],
      search: {
        decisions: [
          { stage: "s1", start_s: 0 },
          { stage: "s2", start_s: 300 },
        ],
      },
      websocket: { moves: { play_card: { step: "play" } } },
    } as never
    const lines = replyLines(summary)
    expect(lines.map((l) => l.name)).toEqual(["play › reply", "play › play_card"])
    expect(lines[1]!.values.filter((v) => v.v !== null)).toEqual([
      { t: 0, v: 900 },
      { t: 290, v: 900 },
      { t: 300, v: 1200 },
      { t: 600, v: 1200 },
    ])
    expect(replyLines({ stages: [{ id: "s1", duration_s: 10 }] } as never)).toEqual([])
  })
})

describe("charts-rooms: coarse live points", () => {
  it("points coarsened to 32 s still join into one line", async () => {
    const { latencySegments } = await import("../src/ui/chart-option")
    const values = [0, 1, 2, 3].map((k) => ({ t: 32 * (k + 1), s: 32, v: 100 + k }))
    expect(latencySegments(values)).toHaveLength(1)
    expect(
      latencySegments([
        { t: 32, s: 32, v: 1 },
        { t: 132, s: 32, v: 2 },
      ]),
    ).toHaveLength(2)
  })
})
