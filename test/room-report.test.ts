import { describe, expect, it } from "vitest"
import { histogramOf } from "../shared/analysis/histogram"
import { renderRoomStages, replyBands } from "../shared/analysis/report"
import { gameReplyLines } from "../shared/analysis/views/series"
import { describeSearch } from "../cli/search"

const hist = histogramOf(
  [
    [90_000, 80],
    [150_000, 15],
    [4_000_000, 5],
  ],
  7,
)
const search = {
  from: 16,
  to: 48,
  precision: 0.1,
  end: "converged",
  unit: "rooms",
  unit_names: { one: "game", many: "games" },
  last_pass: 36,
  first_fail: 37,
  decisions: [
    {
      stage: "s1",
      start_s: 0,
      level: 16,
      outcome: "pass",
      next_level: 32,
      judged: {
        reply_hist: hist,
        unanswered: 2,
        requests: 160,
        failed: 0,
        rooms_played: 16,
        rooms_failed: 0,
        seated_s: 70,
      },
    },
    { stage: "s2", start_s: 277, level: 48, outcome: "fail" },
  ],
} as never

describe("room-report", () => {
  it("The full report lists search stages in games with reply percentiles and a histogram", () => {
    const html = renderRoomStages(search)
    expect(html).toContain("<th>Games</th>")
    expect(html).toContain("<th>Games failed</th>")
    expect(html).toMatch(/<td>s1<\/td><td>16<\/td><td>pass<\/td><td>70 s<\/td><td>100<\/td>/)
    expect(html).toContain("<th>≤100 ms</th>")
    expect(html).toContain("<th>&#62;2 s</th>")
    expect(html).toMatch(/<td>s2<\/td><td>48<\/td><td>fail<\/td><td colspan="\d+">not judged<\/td>/)
  })

  it("Reply bands split a stage's replies by time", () => {
    expect(replyBands(hist)).toEqual([80, 15, 0, 0, 0, 5])
    expect(replyBands(undefined)).toEqual([])
  })

  it("A room search is described in the scenario's units", () => {
    const spec = {
      fromRps: 16,
      toRps: 48,
      precision: 0.1,
      holdMinSeconds: 120,
      holdMaxSeconds: 180,
      unit: "rooms" as const,
    }
    expect(describeSearch(spec, { many: "games" })).toBe(
      "16..48 games in play at once, hold 120s..180s after they are seated (up to 180s)",
    )
    expect(describeSearch({ ...spec, unit: undefined } as never)).toContain("it/s, precision 10%")
  })

  it("The overall reply line is not drawn where one named move answered", () => {
    const point = (byMove: Array<number | null>, reply: number) => ({
      end: 1,
      seconds: 1,
      rooms: 4,
      players: 40,
      moves: 3,
      messages: 9,
      reply,
      byMove,
    })
    const lines = gameReplyLines({
      moves: ["skip_speech", "play_card"],
      points: [point([100, null], 100), { ...point([100, 300], 280), end: 2 }],
    } as never)
    expect(lines[0]!.name).toBe("reply")
    expect(lines[0]!.values.map((v) => v.v)).toEqual([null, 280])
    const unnamed = gameReplyLines({ moves: [], points: [point([], 120)] } as never)
    expect(unnamed[0]!.values[0]!.v).toBe(120)
  })
})
