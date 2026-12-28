// Кадры частей идут в RunCoordinator мимо базы (ТЗ, работа 5.17): токен сверяет он сам, состояние живёт в памяти.
import { describe, expect, it, vi } from "vitest"
import { env } from "cloudflare:workers"
import { evictDurableObject } from "cloudflare:test"
import { FRAME_MAX_BYTES } from "../shared/bucket"
import { handle } from "../src/app"
import { coordinatorStub } from "../src/coordinator"
import { readJournal } from "../src/journal-store"
import { call, fakeLauncher, issueKey, runRow, spec, startRun, summary } from "./helpers"

const REGIONS = { fra: 1, iad: 1, sin: 1 }

async function running(name: string) {
  const fake = fakeLauncher()
  const issued = await issueKey(fake)
  const created = Date.now() - 60_000
  const { region: _r, ...body } = spec({ duration_s: 60 })
  const run = await startRun(fake, issued.key, name, { ...body, regions: REGIONS }, created)
  expect([run.status, run.body.error?.code]).toEqual([202, undefined])
  const id = run.body.id as string
  const tokens = fake.state.started.map((job) => job.runToken)
  const post = (token: string, message: unknown, bindings: Env = env) =>
    handle(
      new Request(`https://edge.test/runs/${id}/bucket`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(message),
      }),
      bindings,
      fake,
    )
  const send = async (part: number, message: unknown, bindings?: Env): Promise<any[]> => {
    const answer = await post(tokens[part]!, message, bindings)
    expect(answer.status).toBe(200)
    return answer.json()
  }
  for (const [part, token] of tokens.entries()) {
    await call(fake, "GET", `/runs/${id}/job`, { token, now: created + 10_000 })
    for (let i = 0; i < 2; i++) await send(part, { type: "sync", client_send_ms: i })
  }
  await send(0, { type: "setup_done", ok: true, outputs: {}, summary })
  const starts = new Map<number, any>()
  await vi.waitFor(
    async () => {
      for (const part of tokens.keys())
        for (const command of await send(part, { type: "poll" }))
          if (command.type === "start") starts.set(part, command)
      expect(starts.size).toBe(tokens.length)
    },
    { timeout: 6_000, interval: 50 },
  )
  const frame = (part: number, k: number, over: object = {}) => ({
    schema: "capacitylab.bucket/1",
    part,
    seq: k + 1,
    watermark: k,
    health: { cpu_pct: 1, rss_mb: 20, sched_p99_ms: 0.1 },
    buckets: [{ k, stage_id: "main", sent: 10, failed: 0 }],
    ...over,
  })
  const stub = coordinatorStub(env, id)
  const finish = async () => {
    expect((await call(fake, "POST", `/runs/${id}/stop`, { token: issued.key })).status).toBe(200)
    for (const token of tokens)
      expect((await call(fake, "PUT", `/runs/${id}/result`, { token, body: summary })).status).toBe(200)
    const row = (await runRow(id))!
    const { journal } = await readJournal(env, row)
    return { row, events: journal.events.map(({ type, text }) => ({ type, text })) }
  }
  return { id, tokens, post, send, frame, starts, stub, finish }
}

/** База, к которой обращаться нельзя. */
const noDatabase = (): { bindings: Env; reads: () => number } => {
  let reads = 0
  const DB = new Proxy({} as D1Database, {
    get: () => {
      reads += 1
      throw new Error("a frame went to D1")
    },
  })
  return { bindings: { ...env, DB }, reads: () => reads }
}

describe("кадры мимо базы", () => {
  it("минута кадров и опросов трёх частей: ни одного обращения к D1, сводка и ход прежние", async () => {
    const { id, send, frame, stub, finish, starts } = await running("frames-no-d1")
    // Трём частям паузу не меняют: старый движок и новый опрашивают одинаково.
    expect([...starts.values()].map((command) => "poll_ms" in command)).toEqual([false, false, false])
    const { bindings, reads } = noDatabase()
    for (let k = 0; k < 60; k++)
      for (const part of [0, 1, 2]) {
        await send(part, frame(part, k), bindings)
        await send(part, { type: "poll" }, bindings)
      }
    expect(reads()).toBe(0)
    expect((await stub.getLiveState(id)).points.map(({ sent }) => sent)).toEqual(Array(60).fill(30))
    const { row, events } = await finish()
    expect(row).toMatchObject({ status: "stopped" })
    // Два чтения — первое открытие объекта; остальные — сверка будильника, не чаще раза в десять секунд.
    const said = events.find(({ type }) => type === "coordination")!.text
    expect(said).toMatch(/^frames_late 0, frames_dropped 0, d1_reads [2-4]$/)
  })

  it("объект выселен посреди прогона: токены и ход на месте, помечена одна секунда", async () => {
    const { id, send, frame, stub, finish } = await running("frames-evicted")
    for (let k = 0; k < 5; k++) for (const part of [0, 1, 2]) await send(part, frame(part, k))
    // Шестая секунда открыта: кадр первой части принят и пропадёт вместе с памятью.
    await send(0, frame(0, 5))
    await evictDurableObject(stub as unknown as DurableObjectStub)
    const { bindings, reads } = noDatabase()
    for (const part of [1, 2]) await send(part, frame(part, 5), bindings)
    for (let k = 6; k < 10; k++) for (const part of [0, 1, 2]) await send(part, frame(part, k), bindings)
    expect(reads()).toBe(0)
    const { points } = await stub.getLiveState(id)
    expect(points.map(({ sent }) => sent)).toEqual([30, 30, 30, 30, 30, 20, 30, 30, 30, 30])
    const { row, events } = await finish()
    expect(row).toMatchObject({ status: "stopped" })
    expect(events.filter(({ type }) => type === "invalid_seconds")).toEqual([
      { type: "invalid_seconds", text: "not every machine reported: second 6" },
    ])
    expect(events.find(({ type }) => type === "coordination")!.text).toContain("frames_late 0, frames_dropped 1,")
  })

  it("чужой токен — 401, слишком большой кадр — frame_too_large, и прогон идёт дальше", async () => {
    const { id, tokens, post, send, frame, stub } = await running("frames-refused")
    const refused = await post("run_someone_else", frame(0, 0))
    expect([refused.status, ((await refused.json()) as any).error.code]).toEqual([401, "invalid_token"])
    const heavy = frame(0, 0, {
      buckets: [{ k: 0, stage_id: "main", sent: 10, failed: 0, evidence: "x".repeat(FRAME_MAX_BYTES) }],
    })
    const large = await post(tokens[0]!, heavy)
    expect([large.status, ((await large.json()) as any).error.code]).toEqual([413, "frame_too_large"])
    for (const part of [0, 1, 2]) await send(part, frame(part, 0))
    expect((await stub.getLiveState(id)).points.map(({ sent }) => sent)).toEqual([30])
  })

  it("после закрытия прогона запоздалые сообщения частей получают пустой ответ без базы", async () => {
    const { send, frame, finish } = await running("frames-after")
    await finish()
    const { bindings, reads } = noDatabase()
    expect(await send(1, frame(1, 0), bindings)).toEqual([])
    expect(reads()).toBe(0)
  })
})
