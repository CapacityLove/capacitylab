import { eq } from "drizzle-orm"
import { describe, expect, it } from "vitest"
import { runs } from "../src/db"
import { newPart, type Stored } from "../src/coordinator/state"
import { step } from "../src/coordinator/step"
import { takeCommands } from "../src/coordinator/stages"
import { call, db, fakeLauncher, issueKey, spec, startRun } from "./helpers"

// Управление нагрузкой на ходу.
const t0 = 1_800_000_000_000
const snapshot = (elapsed_s: number, control?: string) => ({
  schema: "capacitylab.progress/2",
  elapsed_s,
  in_flight: 2,
  sent: elapsed_s * 10,
  failed: 0,
  p99_ms: 20,
  ...(control === undefined ? {} : { control }),
})

describe("прогон на одной машине", () => {
  it("команда уходит в ответе на снимок по одной; повтор command_id ничего не меняет; выше пика — 400", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const id = (await startRun(fake, key, "control-1", spec(), t0)).body.id as string
    const { runToken: token } = fake.state.started[0]!
    const say = (now: number, body: unknown) =>
      call(fake, "POST", `/runs/${id}/control`, {
        token: key,
        now,
        body,
        headers: { "content-type": "application/json" },
      })
    const progress = async (now: number, body: unknown) =>
      (await call(fake, "PUT", `/runs/${id}/progress`, { token, now, body })).body
    await call(fake, "GET", `/runs/${id}/job`, { token, now: t0 })
    // Движок облака команд ещё не понимает.
    expect(await say(t0, { command: "pause", command_id: "p" })).toMatchObject({
      status: 409,
      body: { error: { code: "control_unavailable" } },
    })
    const row = await db.select().from(runs).where(eq(runs.id, id)).get()
    const able = JSON.stringify({ ...JSON.parse(row!.spec), control: { peak: 50 } })
    await db.update(runs).set({ spec: able }).where(eq(runs.id, id))
    expect((await say(t0, { command: "pause", command_id: "p" })).body).toMatchObject({
      error: { code: "run_not_loading" },
    })
    expect(await progress(t0 + 2_000, snapshot(2))).toEqual({})
    expect(await say(t0 + 2_500, { command: "rate", rate: 51, command_id: "a" })).toMatchObject({
      status: 400,
      body: { error: { code: "rate_above_peak" } },
    })
    expect((await say(t0 + 2_500, { command: "pause", rate: 5, command_id: "a" })).status).toBe(400)
    const first = await say(t0 + 2_500, { command: "rate", rate: 50, over: 30, command_id: "a" })
    expect(first).toMatchObject({ status: 200, body: { applies_at: new Date(t0 + 6_000).toISOString() } })
    expect(await say(t0 + 4_000, { command: "rate", rate: 50, over: 30, command_id: "a" })).toEqual(first)
    expect((await say(t0 + 2_600, { command: "pause", command_id: "b" })).body).toEqual({
      applies_at: new Date(t0 + 7_000).toISOString(),
    })
    const rate = { command: { id: "a", do: "rate", rate: 50, over: 30, at: 6 } }
    expect(await progress(t0 + 3_000, snapshot(3))).toEqual(rate)
    // Ответ потерялся: пока снимок команду не назвал, она приходит снова.
    expect(await progress(t0 + 4_000, snapshot(4))).toEqual(rate)
    expect(await progress(t0 + 5_000, snapshot(5, "a"))).toEqual({ command: { id: "b", do: "pause", at: 7 } })
    expect(await progress(t0 + 6_000, snapshot(6, "b"))).toEqual({})
  })
})

describe("прогон на нескольких машинах", () => {
  const part = () => newPart({ label: "fra", weight: 1, status: "running", lastSeen: t0 })
  const stored = (): Stored => ({
    meta: { runId: "r", status: "running", createdAt: t0, sealedK: -1, stages: [], t0Ms: t0, leaderPart: 0 },
    parts: { "0": part(), "1": part() },
    open: {},
    timeline: [],
    evidence: [],
  })

  it("все машины получают команду с одним моментом: через 3 с на целой секунде; повтор — одна запись", () => {
    const command = { id: "a", do: "rate" as const, rate: 50, over: 30 }
    const { state } = step(stored(), { type: "control", command }, t0 + 10_200)
    const sent = [{ type: "control", ...command, effective_at_ms: t0 + 14_000 }]
    const again = step(state, { type: "control", command }, t0 + 12_000).state
    expect(again.meta.controls).toEqual([{ id: "a", at: t0 + 14_000 }])
    expect([takeCommands(again, 0), takeCommands(again, 1)]).toEqual([sent, sent])
    // Связь части рвалась: на повторный опрос команда приходит снова.
    const missed = step(again, { type: "part", part: 1, message: { type: "poll", again: true } }, t0 + 13_000).state
    expect(takeCommands(missed, 1)).toContainEqual(sent[0])
    // Вторая команда той же секунды — следующей.
    const next = step(again, { type: "control", command: { id: "b", do: "pause" } }, t0 + 10_900).state
    expect(next.meta.controls?.[1]).toEqual({ id: "b", at: t0 + 15_000 })
  })

  it("до старта и при остановке команд не берут", () => {
    const early = stored()
    early.meta.status = "draining"
    expect(step(early, { type: "control", command: { id: "a", do: "hold" } }, t0).state.meta.controls).toBeUndefined()
  })
})
