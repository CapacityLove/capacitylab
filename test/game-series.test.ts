import { describe, expect, it } from "vitest"
import { capPoints, nextProgress, type ProgressPoint, type StoredProgress } from "../shared/analysis/progress"
import { seriesChecked } from "../shared/analysis/summary"
import { gameLoad, gameReplyLines, liveGame, stageReplies, summaryGame } from "../shared/analysis/views/series"
import { mergeSummaries } from "../src/merge"

const snap = (elapsed: number, game?: Record<string, unknown>) => ({
  schema: "capacitylab.progress/2",
  elapsed_s: elapsed,
  sent: elapsed * 10,
  failed: 0,
  p99_ms: 50,
  operations: [{ operation: "login", sent: elapsed * 10, failed: 0, recent_p95_ms: 40 }],
  ...(game === undefined ? {} : { game }),
})

describe("game-series", () => {
  it("Live points carry rooms, move and message deltas, reply p95 by move; new move names extend the header", () => {
    let stored: StoredProgress | null = null
    stored = nextProgress(
      stored,
      snap(1, { rooms: 2, players: 20, moves_sent: 10, messages: 100, reply_p95_ms: 120.04 }),
    )
    stored = nextProgress(
      stored,
      snap(2, {
        rooms: 3,
        players: 30,
        moves_sent: 25,
        messages: 260,
        reply_p95_ms: 130,
        moves: [{ name: "kill", sent: 5, reply_p95_ms: 900 }],
      }),
    )
    stored = nextProgress(
      stored,
      snap(3, {
        rooms: 3,
        players: 30,
        moves_sent: 40,
        messages: 400,
        reply_p95_ms: 0,
        moves: [
          { name: "kill", sent: 8, reply_p95_ms: 950 },
          { name: "vote", sent: 2, reply_p95_ms: 300 },
        ],
      }),
    )
    expect((stored.series as { moves?: string[] }).moves).toEqual(["kill", "vote"])
    const points = stored.points as ProgressPoint[]
    expect(points.map((p) => [p.rooms, p.players, p.moves_sent, p.messages, p.reply_p95_ms])).toEqual([
      [2, 20, 10, 100, 120],
      [3, 30, 15, 160, 130],
      [3, 30, 15, 140, 0],
    ])
    expect(points.map((p) => p.move_p95_ms)).toEqual([undefined, [900], [950, 300]])
    // Укрупнение: комнаты — наибольшие, ходы и сообщения складываются, p95 — наибольший.
    const [joined] = capPoints(points, 1)
    expect([joined!.rooms, joined!.moves_sent, joined!.messages, joined!.reply_p95_ms, joined!.move_p95_ms]).toEqual([
      3,
      40,
      400,
      130,
      [950, 300],
    ])
    const game = liveGame({ series: stored.series, points: stored.points as never })!
    expect(game.moves).toEqual(["kill", "vote"])
    expect(game.points.map((p) => p.reply)).toEqual([120, 130, null])
  })

  it("A snapshot without game keeps the old points", () => {
    const stored = nextProgress(nextProgress(null, snap(1)), snap(2))
    expect((stored.points as ProgressPoint[])[0]!.rooms).toBeUndefined()
    expect(liveGame({ series: stored.series, points: stored.points as never })).toBeUndefined()
  })

  it("Summary timeline game series: step line of rooms, rates, reply lines; old summaries draw nothing new", () => {
    const summary = {
      timeline: [0, 10].map((t_s, i) => ({
        t_s,
        seconds: 10,
        sent: 1,
        failed: 0,
        rps: 0.1,
        med_ms: 1,
        p99_ms: 1,
        in_flight: 1,
        rooms: 4 + i,
        players: 40,
        moves_sent: 50,
        messages: 500,
        reply_p95_ms: 100 + i,
        move_p95_ms: [i === 0 ? 0 : 900],
      })),
      timeline_series: { workflows: [], operations: [], moves: ["kill"] },
    } as never
    const game = summaryGame(summary)!
    const load = gameLoad(game)
    expect(load.rooms).toEqual([
      { t: 0, v: 4 },
      { t: 10, v: 4 },
      { t: 10, v: 5 },
      { t: 20, v: 5 },
    ])
    expect(load.moves.map((p) => p.v)).toEqual([5, 5])
    const lines = gameReplyLines(game)
    expect(lines.map((l) => l.name)).toEqual(["reply", "kill"])
    expect(lines[1]!.values.map((p) => p.v)).toEqual([null, 900])
    expect(
      summaryGame({
        timeline: [{ t_s: 0, seconds: 1, sent: 1, failed: 0, rps: 1, med_ms: 1, p99_ms: 1, in_flight: 0 }],
      } as never),
    ).toBeUndefined()
    expect(summaryGame(null)).toBeUndefined()
  })

  it("Stages of a room search are labelled by level and carry move replies", () => {
    const ws = (p95: number) => ({
      reply_ms: { med: 1, p95, p99: p95 },
      moves: { kill: { step: "play", sent: 1, replies: 1, unanswered: 0, reply_ms: { med: 1, p95: p95 * 2, p99: 1 } } },
    })
    const summary = {
      stages: [
        { id: "s1", duration_s: 10, websocket: ws(100) },
        { id: "s2", duration_s: 10 },
      ],
      search: {
        unit: "rooms",
        unit_names: { one: "game", many: "games" },
        decisions: [
          { stage: "s1", start_s: 0, level: 16, outcome: "pass" },
          { stage: "s2", start_s: 10, level: 32, outcome: "fail" },
        ],
      },
    } as never
    expect(stageReplies(summary)).toEqual({
      labels: ["16 games", "32 games"],
      series: [
        { name: "reply", values: [100, null] },
        { name: "kill", values: [200, null] },
      ],
    })
    expect(stageReplies({ stages: [{ id: "s1", duration_s: 1 }] } as never).series).toEqual([])
  })

  it("seriesChecked keeps valid game fields, drops broken move arrays, accepts game without timeline_series", () => {
    const point = {
      t_s: 0,
      seconds: 1,
      sent: 1,
      failed: 0,
      rps: 1,
      med_ms: 1,
      p99_ms: 1,
      in_flight: 0,
      rooms: 2,
      players: 20,
      moves_sent: 3,
      messages: 9,
      reply_p95_ms: 10,
    }
    const good = {
      timeline: [{ ...point, move_p95_ms: [5] }],
      timeline_series: { workflows: [], operations: [], moves: ["kill"] },
    }
    expect(seriesChecked(good)).toBe(good)
    const noHeader = { timeline: [point] }
    expect(seriesChecked(noHeader)).toBe(noHeader)
    const broken = seriesChecked({
      timeline: [{ ...point, move_p95_ms: [5, 6] }],
      timeline_series: { workflows: [], operations: [], moves: ["kill"] },
    }) as { timeline: Record<string, unknown>[]; timeline_series?: unknown }
    expect(broken.timeline_series).toBeUndefined()
    expect(broken.timeline[0]!.move_p95_ms).toBeUndefined()
    expect(broken.timeline[0]!.rooms).toBeUndefined()
  })

  it("Parts of one run: rooms in one cell add up, moves remap by name", () => {
    const summary = (moves: string[], move: number[]) => ({
      schema: "capacitylab.summary/2",
      precision: "exact",
      requests: 10,
      failed_rate: 0,
      rps_actual: 1,
      duration_s: 10,
      latency_ms: { avg: 1, min: 1, med: 1, p90: 1, p95: 1, p99: 1, max: 1 },
      statuses: { "2xx": 10 },
      unsent_dispatch: 0,
      unsent_slot: 0,
      timeline: [
        {
          t_s: 0,
          seconds: 10,
          sent: 10,
          failed: 0,
          rps: 1,
          med_ms: 1,
          p99_ms: 1,
          in_flight: 1,
          rooms: 3,
          players: 30,
          moves_sent: 5,
          messages: 50,
          reply_p95_ms: 100,
          move_p95_ms: move,
        },
      ],
      timeline_series: { workflows: [], operations: [], moves },
    })
    const merged = mergeSummaries([
      { region: "fra", weight: 1, summary: summary(["kill"], [900]) },
      { region: "ams", weight: 1, summary: summary(["vote", "kill"], [300, 950]) },
    ] as never)!
    const p = merged.timeline![0]!
    expect(merged.timeline_series?.moves).toEqual(["kill", "vote"])
    expect([p.rooms, p.players, p.moves_sent, p.messages, p.move_p95_ms]).toEqual([6, 60, 10, 100, [950, 300]])
  })
})
