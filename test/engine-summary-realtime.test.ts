// Сводка движка на Go с блоками задачи 14 (generator/engine/internal/summary, TestRealtimeFixture): поток SSE,
// сессии WebSocket по прогону и ступени, ответы из кеша, фон, четверти soak, setup и teardown проходят настоящую
// схему summary/2 и предел размера.
import { Schema } from "effect"
import { expect, it } from "vitest"
import { Summary, SUMMARY_MAX_BYTES } from "../shared/analysis/summary"
import sample from "../generator/engine/internal/summary/testdata/summary2-realtime.json"

it("сводка движка с потоками, сессиями, кешем, фоном и soak проходит схему summary/2", () => {
  expect(new TextEncoder().encode(JSON.stringify(sample)).length).toBeLessThanOrEqual(SUMMARY_MAX_BYTES)
  const summary = Schema.decodeUnknownSync(Summary)(sample)
  expect(summary.stream?.requests).toBe(1200)
  expect(summary.websocket?.dropped).toBe(12)
  expect(summary.stages?.[0]?.websocket?.sessions).toBe(1200)
  expect(summary.cache_hits?.[0]?.sources).toEqual({ cloudflare: 400 })
  expect(summary.background?.[0]?.workflow).toBe("poller")
  expect(summary.background_iterations).toBe(120)
  expect(summary.soak_quarters?.map((quarter) => quarter.quarter)).toEqual(["q1", "q2", "q3", "q4"])
  expect(summary.setup).toEqual({ ok: true })
  expect(summary.teardown).toEqual({ ok: true })
  expect(summary.failures?.[0]?.reasons).toEqual({ closed_early: 12 })
})

// Имена полей и причин — из TestOversizeOutputIsNamed и streamFailure движка.
it("output больше предела проходит схему у шага, setup и потока", () => {
  const output_limit = { step: "categories", output: "list", bytes: 73_728, limit: 4096 }
  const summary = Schema.decodeUnknownSync(Summary)({
    ...sample,
    setup: { ok: false, step: "categories", status: 200, output_limit },
    failures: [{ ...sample.failures[0], reasons: { stream_output_limit: 12 }, output_limit }],
  })
  expect(summary.setup?.output_limit).toEqual(output_limit)
  expect(summary.failures?.[0]).toMatchObject({ reasons: { stream_output_limit: 12 }, output_limit })
})

// ws-named-moves, «Moves are measured by name»: ход vote из сводки движка — строка «ws › vote» под шагом ws.
it("ход с именем из сводки движка проходит схему и становится строкой под своим шагом", async () => {
  const { nestMoveRows, operationRows } = await import("../shared/analysis/views/run-detail")
  const summary = Schema.decodeUnknownSync(Summary)(sample)
  expect(summary.websocket?.moves?.vote).toMatchObject({ step: "ws", sent: 2400, replies: 1200, unanswered: 600 })
  expect(summary.stages?.[0]?.websocket?.moves?.vote?.reply_hist).toBeUndefined()
  const rows = nestMoveRows(
    operationRows(summary).map((row) => ({
      ...row,
      name: row.move === undefined ? row.operation : `${row.move.step} › ${row.move.name}`,
    })),
  )
  const at = rows.findIndex((row) => row.move?.name === "vote")
  expect(rows[at]).toMatchObject({ method: "WS", requests: 2400, failedRate: 0.25, p95: 60 })
  expect(rows[at - 1]?.operation).toBe("ws")
})
