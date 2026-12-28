import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test"
import { eq } from "drizzle-orm"
import { describe, expect, it } from "vitest"
import { coordinatorStub, RunCoordinator } from "../src/coordinator"
import { runs } from "../src/db"
import { STOP_RESULT_MS } from "../src/runs"
import { call, db, fakeLauncher, issueKey, spec, startRun, summary } from "./helpers"

// Ход прогона на одной машине хранит RunCoordinator.
const t0 = 1_800_000_000_000
const snapshot = (elapsed_s: number) => ({
  schema: "capacitylab.progress/2",
  elapsed_s,
  in_flight: 2,
  sent: elapsed_s * 10,
  failed: 1,
  p99_ms: 20,
  operations: [{ operation: "op_cart", sent: elapsed_s * 10, failed: 1, reasons: { "503": 1 } }],
  queue_buildup: { stage_id: "stage_1" },
})
const object = (id: string) =>
  env.RUN_COORDINATOR.get(env.RUN_COORDINATOR.idFromName(id)) as unknown as DurableObjectStub<RunCoordinator>
const live = (id: string) => coordinatorStub(env, id).getLiveState(id)

const down = {
  ...env,
  RUN_COORDINATOR: {
    idFromName: String,
    get: () => ({
      getLiveState: () => Promise.reject(new Error("down")),
      keepSnapshot: () => Promise.reject(new Error("down")),
    }),
  },
} as unknown as typeof env

async function running(name: string) {
  const fake = fakeLauncher()
  const { key } = await issueKey(fake)
  const run = await startRun(fake, key, name, spec(), t0)
  const id = run.body.id as string
  const { runToken: token } = fake.state.started[0]!
  const send = (path: string, now: number, body?: unknown) =>
    call(fake, body === undefined ? "GET" : "PUT", `/runs/${id}/${path}`, { token, now, body })
  const get = async (now: number) => (await call(fake, "GET", `/runs/${id}`, { token: key, now })).body
  return { fake, key, id, send, get }
}

describe("ход прогона на одной машине", () => {
  it("снимок виден в GET /runs/:id; после сводки ход стирается", async () => {
    const { id, send, get } = await running("solo-1")
    expect((await send("job", t0)).body.coordinator).toBeUndefined()
    // До первого снимка координатор ничего не ведёт: барьера и будильника у такого прогона нет.
    expect(await live(id)).toEqual({ points: [], snapshot: {}, stages: [] })
    expect(await runInDurableObject(object(id), (_, state) => state.storage.getAlarm())).toBeNull()
    expect((await send("progress", t0 + 2_000, snapshot(2))).body).toEqual({})
    expect(await get(t0 + 2_500)).toMatchObject({
      status: "running",
      failures: { operations: [{ operation: "op_cart", failed: 1, reasons: { "503": 1 } }] },
      signals: { queue_buildup: { stage_id: "stage_1" } },
      live: { elapsed_s: 2, sent: 20, operations: [{ operation: "op_cart", failed: 1, reasons: { "503": 1 } }] },
    })
    await runDurableObjectAlarm(object(id))
    expect((await live(id)).points).toHaveLength(1)

    expect((await send("result", t0 + 31_000, summary)).status).toBe(200)
    await runDurableObjectAlarm(object(id))
    expect((await live(id)).points).toEqual([])
    expect(await runInDurableObject(object(id), (_, state) => state.storage.getAlarm())).toBeNull()
  })

  it("прогон остался без сводки — его ход ещё виден", async () => {
    const { fake, key, id, send } = await running("solo-2")
    await send("job", t0)
    await send("progress", t0 + 2_000, snapshot(2))
    await call(fake, "POST", `/runs/${id}/stop`, { token: key, now: t0 + 5_000 })
    const stopped = await call(fake, "POST", `/runs/${id}/stop`, { token: key, now: t0 + 5_000 + STOP_RESULT_MS })
    expect(stopped.body).toMatchObject({ status: "stopped", summary: null })
    await runDurableObjectAlarm(object(id))
    expect((await live(id)).points).toMatchObject([{ sent: 20 }])
  })

  it("координатор не ответил — прогон показан без хода", async () => {
    const { fake, key, id, send } = await running("solo-3")
    await send("job", t0)
    await send("progress", t0 + 2_000, snapshot(2))
    const shown = await call(fake, "GET", `/runs/${id}`, { token: key, now: t0 + 3_000, env: down })
    expect(shown.body).toMatchObject({ status: "running" })
    expect(shown.body.signals).toBeUndefined()
  })

  it("координатор не ответил на снимок — остановка всё равно доходит, и сводка принимается", async () => {
    const { fake, key, id, send } = await running("solo-4")
    await send("job", t0)
    await send("progress", t0 + 2_000, snapshot(2))
    await call(fake, "POST", `/runs/${id}/stop`, { token: key, now: t0 + 3_000 })
    const token = fake.state.started[0]!.runToken
    const put = (path: string, body: unknown) =>
      call(fake, "PUT", `/runs/${id}/${path}`, { token, now: t0 + 4_000, body, env: down })
    expect(await put("progress", snapshot(4))).toMatchObject({ status: 200, body: { command: "stop" } })
    expect((await put("result", summary)).status).toBe(200)
  })

  it("опоздавший снимок старше принятого отбрасывается", async () => {
    const { id, send } = await running("solo-5")
    await send("job", t0)
    for (const s of [4, 5, 4, 6]) await send("progress", t0 + 6_000, snapshot(s))
    const { points, snapshot: last } = await live(id)
    expect(points.map((p) => [p.t_s, p.sent])).toEqual([
      [0, 40],
      [4, 10],
      [5, 10],
    ])
    expect(last).toMatchObject({ elapsed_s: 6 })
  })

  it("ход прогона без сводки стирается через 30 дней", async () => {
    const { id, send } = await running("solo-6")
    await send("job", t0)
    await send("progress", t0 + 2_000, snapshot(2))
    const ended = (days: number) =>
      db
        .update(runs)
        .set({ status: "stopped", finishedAt: Date.now() - days * 86_400_000 })
        .where(eq(runs.id, id))
    await ended(29)
    await runDurableObjectAlarm(object(id))
    expect((await live(id)).points).toHaveLength(1)
    await ended(31)
    await runDurableObjectAlarm(object(id))
    expect((await live(id)).points).toEqual([])
  })
})
