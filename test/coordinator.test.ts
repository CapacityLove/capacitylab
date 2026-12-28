import { describe, expect, it, vi } from "vitest"
import { env } from "cloudflare:workers"
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test"
import { eq } from "drizzle-orm"
import { dbOf, feedback, runParts, runs } from "../src/db"
import { releaseMachines } from "../src/runs"
import { balanceOf, call, fakeLauncher, issueKey, runRow, spec, startRun, summary } from "./helpers"
import type { CreditsPort } from "../src/credits"
import { coordinatorPorts, coordinatorStub } from "../src/coordinator"
import { presentListedRun } from "../src/runs"
import { handle } from "../src/app"

const t0 = Date.now() - 60_000

describe("RunCoordinator DO", () => {
  it("setup упал: setup бесплатный — причитается вся цена, без подтверждения Fly она придержана", async () => {
    const fake = fakeLauncher()
    const issued = await issueKey(fake)
    const { region: _r, ...body } = spec({ duration_s: 60 })
    const run = await startRun(fake, issued.key, "coord-setup-failed", { ...body, regions: { fra: 1, iad: 1 } }, t0)
    const id = run.body.id as string
    const tokens = fake.state.started.map((j) => j.runToken)
    for (const token of tokens) await call(fake, "GET", `/runs/${id}/job`, { token, now: t0 + 10_000 })
    const bucket = (token: string, body: unknown) =>
      call(fake, "POST", `/runs/${id}/bucket`, { token, body, now: t0 + 20_000 })
    for (const token of tokens)
      for (let i = 0; i < 2; i++) await bucket(token, { type: "sync", client_send_ms: t0 + i })
    let cmds: any[] = []
    for (let i = 0; i < 5 && !cmds.some((c) => c.type === "run_setup"); i++) {
      const r = await bucket(tokens[0]!, { type: "poll" })
      cmds = Array.isArray(r.body) ? r.body : []
    }
    const logs: string[] = []
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => void logs.push(String(line)))
    fake.state.destroyFails = true
    try {
      expect((await bucket(tokens[0]!, { type: "setup_done", ok: false, summary })).status).toBe(200)
    } finally {
      fake.state.destroyFails = false
      spy.mockRestore()
    }
    const closed = await call(fake, "GET", `/runs/${id}`, { token: issued.key })
    expect(closed.body.status).toBe("done")
    // Setup бесплатный: прогону причитается вся цена. Fly не отвечает — возврат придержан (refunded = 0), его доводит
    // cron.
    const events = logs.map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    expect(events.some((e) => e?.event === "destroy_failed" && e.run_id === id)).toBe(true)
    expect(closed.body.refunded).toBe(0)
    const db = dbOf(env.DB)
    const messages = await db.select({ message: feedback.message }).from(feedback).where(eq(feedback.runId, id))
    expect(messages).toEqual([])
    await dbOf(env.DB).update(runs).set({ releaseTriedAt: 0 }).where(eq(runs.id, id))
    expect(await releaseMachines(env, fake.launcher, fake.credits, Date.now())).toBe(1)
    expect((await call(fake, "GET", `/runs/${id}`, { token: issued.key })).body.refunded).toBe(closed.body.price)
    const parts = await db
      .select({ status: runParts.status })
      .from(runParts)
      .where(eq(runParts.runId, id))
      .orderBy(runParts.part)
    expect(parts.map((row) => row.status)).toEqual(["lost", "lost"])
  })

  it("модель не дала старт: барьер не открывается, будильник срока закрывает прогон с полным возвратом", async () => {
    const fake = fakeLauncher()
    coordinatorPorts.credits = () => ({ ...fake.credits, startRun: async () => ({ _tag: "NotReady" }) })
    const issued = await issueKey(fake)
    const { region: _r, ...body } = spec({ duration_s: 60 })
    // Прогон заявлен раньше срока барьера: будильник, поставленный после отказа, срабатывает сразу.
    const created = Date.now() - 200_000
    const run = await startRun(fake, issued.key, "coord-no-start", { ...body, regions: { fra: 1, iad: 1 } }, created)
    const id = run.body.id as string
    const tokens = fake.state.started.map((j) => j.runToken)
    for (const token of tokens) await call(fake, "GET", `/runs/${id}/job`, { token, now: created + 10_000 })
    const bucket = (token: string, body: unknown) =>
      call(fake, "POST", `/runs/${id}/bucket`, { token, body, now: created + 20_000 })
    for (const token of tokens)
      for (let i = 0; i < 2; i++) await bucket(token, { type: "sync", client_send_ms: created + i })
    for (let i = 0; i < 5; i++) await bucket(tokens[0]!, { type: "poll" })
    await bucket(tokens[0]!, { type: "setup_done", ok: true, outputs: {}, summary })
    const closed = await vi.waitFor(
      async () => {
        const body = (await call(fake, "GET", `/runs/${id}`, { token: issued.key })).body
        expect(body.refunded).toBeGreaterThan(0)
        return body
      },
      { timeout: 4_000, interval: 100 },
    )
    // Нагрузки не было: возвращается вся цена.
    expect(closed).toMatchObject({
      status: "failed",
      error: "generator_did_not_start: start not confirmed",
      refunded: closed.price,
    })
    expect(await balanceOf(issued.key_id)).toBe(10)
  })

  it("барьер T0, live-состояние, stop/drain и финализация без lost", async () => {
    const fake = fakeLauncher()
    const issued = await issueKey(fake)
    const { region: _r, ...body } = spec({ duration_s: 60 })
    const run = await startRun(fake, issued.key, "coord-1", { ...body, regions: { fra: 1, iad: 1 } }, t0)
    expect([run.status, run.body.error?.code]).toEqual([202, undefined])
    const id = run.body.id as string
    const tokens = fake.state.started.map((j) => j.runToken)
    for (const token of tokens)
      expect((await call(fake, "GET", `/runs/${id}/job`, { token, now: t0 + 10_000 })).status).toBe(200)
    const bucket = (token: string, body: unknown, now: number) =>
      call(fake, "POST", `/runs/${id}/bucket`, { token, body, now })
    // 2 sync раунда от обеих частей
    for (const token of tokens) {
      for (let i = 0; i < 2; i++) {
        const r = await bucket(token, { type: "sync", client_send_ms: t0 + i }, t0 + 20_000)
        expect(r.status, JSON.stringify(r.body)).toBe(200)
      }
    }
    // лидеру приходит run_setup
    const leader = 0
    let cmds: any[] = []
    for (let i = 0; i < 5 && !cmds.some((c) => c.type === "run_setup"); i++) {
      const r = await bucket(tokens[leader]!, { type: "poll" }, t0 + 20_000)
      cmds = Array.isArray(r.body) ? r.body : []
    }
    expect(cmds.some((c) => c.type === "run_setup")).toBe(true)
    const setupRes = await bucket(tokens[leader]!, { type: "setup_done", ok: true, outputs: {}, summary }, t0 + 20_000)
    expect(setupRes.status).toBe(200)
    const setupCmds = Array.isArray(setupRes.body) ? setupRes.body : []
    // обе части получают start
    // Старт открывается, когда модель ответила на StartRun (вне запроса части, waitUntil): части опрашивают до него.
    let start0: any = setupCmds.find((c: any) => c.type === "start")
    let start1: any
    await vi.waitFor(
      async () => {
        const a = await bucket(tokens[0]!, { type: "poll" }, t0 + 20_000)
        const b = await bucket(tokens[1]!, { type: "poll" }, t0 + 20_000)
        start0 = (Array.isArray(a.body) ? a.body : []).find((c: any) => c.type === "start") ?? start0
        start1 = (Array.isArray(b.body) ? b.body : []).find((c: any) => c.type === "start") ?? start1
        expect(start0 && start1).toBeTruthy()
      },
      { timeout: 4_000, interval: 50 },
    )
    expect(start0?.t0_ms).toBe(start1?.t0_ms)
    expect(start0?.t0_ms).toBeGreaterThan(t0)
    expect(await runRow(id)).toMatchObject({ status: "running", claimedAt: start0.t0_ms })
    // бакеты за секунду 0
    const frame = (part: number, seq: number) => ({
      schema: "capacitylab.bucket/1",
      part,
      seq,
      watermark: 0,
      health: { cpu_pct: 1, rss_mb: 20, sched_p99_ms: 0.1 },
      buckets: [
        {
          k: 0,
          stage_id: "s1",
          sent: 10,
          failed: 0,
          latency_hist: { scale: 4, offset: 100, counts: [10] },
        },
      ],
    })
    expect((await bucket(tokens[0]!, frame(0, 1), t0 + 30_000)).status).toBe(200)
    expect((await bucket(tokens[1]!, frame(1, 1), t0 + 30_000)).status).toBe(200)
    // Битый кадр (нет buckets) и раздутый (операций больше, чем допускает план) не принимаются: без ack, без 500.
    const { buckets: _b, ...noBuckets } = frame(0, 99)
    const broken = await bucket(tokens[0]!, noBuckets, t0 + 30_000)
    expect([broken.status, broken.body]).toEqual([200, []])
    const ops = Array.from({ length: 300 }, (_, i) => ({ i, operation: `op${i}`, sent: 1, failed: 0 }))
    const bloated = frame(0, 98)
    const oversized = await bucket(tokens[0]!, { ...bloated, buckets: [{ ...bloated.buckets[0]!, ops }] }, t0 + 30_000)
    expect([oversized.status, oversized.body]).toEqual([200, []])
    const live = await call(fake, "GET", `/runs/${id}`, { token: issued.key, now: t0 + 31_000 })
    expect(live.body.status).toBe("running")
    expect(live.body.stages?.length ?? 0).toBeGreaterThanOrEqual(0)
    // stop → drain → drained → teardown → submit_result → results
    const stopped = await call(fake, "POST", `/runs/${id}/stop`, { token: issued.key, now: t0 + 32_000 })
    expect(stopped.body.status).toBe("stopping")
    let drains: any[] = []
    for (let i = 0; i < 5 && drains.length < 2; i++) {
      const a = await bucket(tokens[0]!, { type: "poll" }, t0 + 32_000)
      const b = await bucket(tokens[1]!, { type: "poll" }, t0 + 32_000)
      drains.push(...(Array.isArray(a.body) ? a.body : []), ...(Array.isArray(b.body) ? b.body : []))
      drains = drains.filter((c: any) => c.type === "drain")
    }
    expect(drains.length).toBe(2)
    for (const token of tokens) await bucket(token, { type: "drained", part: token === tokens[0] ? 0 : 1 }, t0 + 32_000)
    let teardown: any
    for (let i = 0; i < 5 && !teardown; i++) {
      const a = await bucket(tokens[0]!, { type: "poll" }, t0 + 32_000)
      teardown = (Array.isArray(a.body) ? a.body : []).find((c: any) => c.type === "run_teardown")
    }
    expect(teardown).toBeDefined()
    const teardownRes = await bucket(
      tokens[0]!,
      { type: "teardown_done", summary: { ...summary, teardown: { ok: true } } },
      t0 + 32_000,
    )
    let submits = (Array.isArray(teardownRes.body) ? teardownRes.body : []).filter(
      (c: any) => c.type === "submit_result",
    ).length
    for (let i = 0; i < 5 && submits < 2; i++) {
      const a = await bucket(tokens[0]!, { type: "poll" }, t0 + 32_000)
      const b = await bucket(tokens[1]!, { type: "poll" }, t0 + 32_000)
      submits += [...(Array.isArray(a.body) ? a.body : []), ...(Array.isArray(b.body) ? b.body : [])].filter(
        (c: any) => c.type === "submit_result",
      ).length
    }
    expect(submits).toBe(2)
    const submit = (part: number) =>
      call(fake, "PUT", `/runs/${id}/result`, { token: tokens[part]!, body: summary, now: t0 + 35_000 })
    expect((await submit(0)).status).toBe(200)
    // R2 не принял сводку второй части: часть не считается сданной, прогон не закрыт без неё, повтор закрывает его целиком.
    await runInDurableObject(coordinatorStub(env, id) as unknown as DurableObjectStub, (instance) => {
      const holder = instance as unknown as { env: Env }
      const real = holder.env
      const put = () => {
        holder.env = real
        return Promise.reject(new Error("R2 is down once"))
      }
      holder.env = { ...real, REPORTS: { put } as unknown as R2Bucket }
    })
    expect((await submit(1)).status).toBeGreaterThanOrEqual(500)
    expect((await runRow(id))!.status).toBe("running")
    expect((await submit(1)).status).toBe(200)
    const done = await call(fake, "GET", `/runs/${id}`, { token: issued.key, now: t0 + 36_000 })
    expect(done.body.status).toBe("stopped")
    expect(done.body.summary?.regions?.map((r: any) => r.region)).toEqual(["fra", "iad"])
  })

  it("часть остановила себя по SLO: остальные получают drain сразу, сводка называет регион; медленная секунда сама не останавливает", async () => {
    const fake = fakeLauncher()
    const issued = await issueKey(fake)
    const { region: _r, ...body } = spec({ duration_s: 60 })
    const stopConditions = {
      windowSeconds: 5,
      conditions: [
        { label: "checkout", bounds: [{ metric: "latency", percentile: 95, maxMs: 1 }], operations: ["checkout"] },
      ],
    }
    const run = await startRun(
      fake,
      issued.key,
      "coord-slo",
      { ...body, spec: { ...body.spec, stopConditions }, regions: { fra: 1, iad: 1 } },
      t0,
    )
    expect([run.status, run.body.error?.code]).toEqual([202, undefined])
    const id = run.body.id as string
    const tokens = fake.state.started.map((j) => j.runToken)
    const send = async (part: number, message: unknown, now = t0 + 20_000): Promise<any[]> => {
      const r = await call(fake, "POST", `/runs/${id}/bucket`, { token: tokens[part]!, body: message, now })
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      return Array.isArray(r.body) ? r.body : []
    }
    for (const [part, token] of tokens.entries()) {
      await call(fake, "GET", `/runs/${id}/job`, { token, now: t0 + 10_000 })
      for (let i = 0; i < 2; i++) await send(part, { type: "sync", client_send_ms: t0 + i })
    }
    await send(0, { type: "setup_done", ok: true, outputs: {}, summary })
    const started = new Set<number>()
    await vi.waitFor(
      async () => {
        for (const part of [0, 1])
          if ((await send(part, { type: "poll" })).some((c) => c.type === "start")) started.add(part)
        expect(started.size).toBe(2)
      },
      { timeout: 4_000, interval: 50 },
    )
    // Весь трафик медленнее порога, но условие — про шаг checkout: судят его части, а не координатор.
    const seen: any[] = []
    for (let k = 0; k <= 8; k++)
      for (const part of [0, 1])
        seen.push(
          ...(await send(part, {
            schema: "capacitylab.bucket/1",
            part,
            seq: k + 1,
            watermark: k,
            health: { cpu_pct: 1, rss_mb: 20, sched_p99_ms: 0.1 },
            buckets: [
              {
                k,
                stage_id: "s1",
                sent: 50,
                failed: 0,
                latency_hist: { scale: 4, offset: 400, counts: [50] },
              },
            ],
          })),
        )
    expect(seen.filter((c) => c.type === "drain")).toEqual([])
    // Регион iad нарушил SLO по своим окнам и остановился.
    const own = await send(1, { type: "drained", part: 1, self_stop: true })
    expect(own.filter((c) => c.type === "drain")).toEqual([])
    expect((await send(0, { type: "poll" })).find((c) => c.type === "drain")).toMatchObject({ reason: "self_stop" })
    await send(0, { type: "drained", part: 0 })
    await send(0, { type: "teardown_done", summary: { ...summary, teardown: { ok: true } } })
    const slo_stop = { stage_id: "s1", breached: ["checkout: p95 900 ms > 1 ms"] }
    const put = (part: number, body: unknown, headers: Record<string, string> = {}) =>
      call(fake, "PUT", `/runs/${id}/result`, { token: tokens[part]!, body, headers, now: t0 + 35_000 })
    expect((await put(1, { ...summary, slo_stop }, { "x-capacitylab-exit-code": "99" })).status).toBe(200)
    expect((await put(0, summary)).status).toBe(200)
    const done = await call(fake, "GET", `/runs/${id}`, { token: issued.key, now: t0 + 36_000 })
    expect(done.body.status).toBe("done")
    expect(done.body.summary?.slo_stop).toEqual({ stage_id: "s1", breached: ["iad: checkout: p95 900 ms > 1 ms"] })
    expect(done.body.summary.generator_abort).toBeUndefined()
  })

  const tokensOf = new Map<string, { token: string; fake: ReturnType<typeof fakeLauncher> }>()

  /** Прогон на двух машинах, обе на связи: координатор поставил лидеру `run_setup`, но тот его ещё не забрал. */
  async function synced(name: string) {
    const fake = fakeLauncher()
    const issued = await issueKey(fake)
    const { region: _r, ...body } = spec({ duration_s: 60 })
    const run = await startRun(fake, issued.key, name, { ...body, regions: { fra: 1, iad: 1 } }, t0)
    const id = run.body.id as string
    const tokens = fake.state.started.map((j) => j.runToken)
    const bucket = (token: string, body: unknown) =>
      call(fake, "POST", `/runs/${id}/bucket`, { token, body, now: t0 + 20_000 })
    for (const token of tokens) {
      await call(fake, "GET", `/runs/${id}/job`, { token, now: t0 + 10_000 })
      for (let i = 0; i < 2; i++) await bucket(token, { type: "sync", client_send_ms: t0 + i })
    }
    tokensOf.set(id, { token: tokens[0]!, fake })
    return id
  }

  it.each([
    ["пустая сводка движка", true],
    ["R2 не принял сводку", false],
  ])("setup упал, %s: прогон закрыт как сбой setup", async (_, stored) => {
    const id = await synced(`coord-setup-${stored}`)
    const coordinator = coordinatorStub(env, id)
    if (!stored)
      await runInDurableObject(coordinator as unknown as DurableObjectStub, (instance) => {
        const holder = instance as unknown as { env: Env }
        const put = () => Promise.reject(new Error("R2 is down"))
        holder.env = { ...holder.env, REPORTS: { put } as unknown as R2Bucket }
      })
    const { token, fake } = tokensOf.get(id)!
    const answer = await call(fake, "POST", `/runs/${id}/bucket`, {
      token,
      body: { type: "setup_done", ok: false, summary: {} },
      now: t0 + 20_000,
    })
    expect(answer.status).toBe(200)
    const row = (await runRow(id))!
    expect(row).toMatchObject({ status: "done", runFlaw: "setup_failed" })
    expect(row.summaryKey !== null).toBe(stored)
    expect(presentListedRun(row, { api: "https://edge.test", app: "https://edge.test" }).result).toEqual(
      stored ? { p95_ms: 0, failed_rate: 0 } : null,
    )
  })

  /** Прогон с пройденным setup: лидер — часть 0; `answer` подменяет ответ модели на старт. */
  async function started(name: string, answer?: (real: CreditsPort["startRun"]) => CreditsPort["startRun"]) {
    const fake = fakeLauncher()
    if (answer !== undefined)
      coordinatorPorts.credits = () => ({ ...fake.credits, startRun: answer(fake.credits.startRun) })
    const issued = await issueKey(fake)
    const t0 = Date.now() - 60_000 // срок старта (createdAt + 120 с) у каждого теста свой
    const { region: _r, ...body } = spec({ duration_s: 60 })
    const run = await startRun(fake, issued.key, name, { ...body, regions: { fra: 1, iad: 1 } }, t0)
    const id = run.body.id as string
    const tokens = fake.state.started.map((j) => j.runToken)
    const send = async (part: number, message: unknown): Promise<any[]> => {
      const r = await call(fake, "POST", `/runs/${id}/bucket`, {
        token: tokens[part]!,
        body: message,
        now: t0 + 20_000,
      })
      return Array.isArray(r.body) ? r.body : []
    }
    for (const [part, token] of tokens.entries()) {
      await call(fake, "GET", `/runs/${id}/job`, { token, now: t0 + 10_000 })
      for (let i = 0; i < 2; i++) await send(part, { type: "sync", client_send_ms: t0 + i })
    }
    await send(0, { type: "setup_done", ok: true, outputs: {}, summary })
    const opened = () =>
      vi.waitFor(async () => expect((await send(1, { type: "poll" })).map((c) => c.type)).toContain("start"), {
        timeout: 6_000,
        interval: 50,
      })
    return { fake, issued, id, tokens, send, opened, price: run.body.price }
  }

  it("часть закончила план раньше: остальные дорабатывают без drain, teardown — когда закончили все", async () => {
    const { send, opened } = await started("coord-uneven")
    await opened()
    await send(0, { type: "poll" })
    expect(await send(0, { type: "drained", part: 0 })).toEqual([])
    expect(await send(1, { type: "poll" })).toEqual([])
    expect(await send(0, { type: "poll" })).toEqual([])
    await send(1, { type: "drained", part: 1 })
    expect((await send(0, { type: "poll" })).map((c) => c.type)).toEqual(["run_teardown"])
    await send(0, { type: "teardown_done", summary: { ...summary, teardown: { ok: true } } })
    expect((await send(1, { type: "poll" })).map((c) => c.type)).toEqual(["submit_result"])
  })

  it("часть закончила план, а другая после этого остановила себя: первой drain не нужен, остановка не теряется", async () => {
    const { send, opened, id } = await started("coord-uneven-stop")
    await opened()
    await send(0, { type: "poll" })
    await send(0, { type: "drained", part: 0 })
    await send(1, { type: "drained", part: 1, self_stop: true })
    expect((await send(0, { type: "poll" })).map((c) => c.type)).toEqual(["run_teardown"])
    await runInDurableObject(coordinatorStub(env, id) as unknown as DurableObjectStub, (_, state) => {
      expect(state.storage.kv.get<{ drainReason: string }>("meta")?.drainReason).toBe("self_stop")
    })
  })

  it("не лидер закончил план первым: сдаёт сводку сразу и не платит за ожидание; teardown у лидера один", async () => {
    const { fake, id, send, opened, tokens } = await started("coord-uneven-follower")
    await opened()
    await send(0, { type: "poll" })
    expect((await send(1, { type: "drained", part: 1 })).map((c) => c.type)).toEqual(["submit_result"])
    const submit = () => call(fake, "PUT", `/runs/${id}/result`, { token: tokens[1]!, body: summary, now: t0 + 35_000 })
    expect((await submit()).status).toBe(200)
    expect(await send(0, { type: "poll" })).toEqual([])
    expect((await send(0, { type: "drained", part: 0 })).map((c) => c.type)).toEqual(["run_teardown"])
    // Повтор drained после обрыва связи второго teardown не даёт.
    expect(await send(0, { type: "drained", part: 0 })).toEqual([])
  })

  // #696
  it("обмен оборвался: poll.again отдаёт команды, которые часть ещё не выполнила, на каждом шаге прогона", async () => {
    const { send, opened, id } = await started("coord-again")
    const again = async (part: number) =>
      (await send(part, { type: "poll", again: true })).map((c) => [c.type, c.t0_ms ?? c.deadline_ms ?? c.budget_ms])
    await opened()
    const [[kind, t0Ms]] = (await again(0)) as [[string, number]]
    expect([kind, t0Ms > 0]).toEqual(["start", true])
    // Ответ со стартом потерян: просьба повторить отдаёт тот же старт, а обычный опрос — ничего.
    expect(await send(0, { type: "poll" })).toEqual([])
    expect(await again(0)).toEqual([["start", t0Ms]])
    const health = { cpu_pct: 1, rss_mb: 20, sched_p99_ms: 0.1 }
    await send(0, { schema: "capacitylab.bucket/1", part: 0, seq: 1, watermark: 0, health, buckets: [] })
    expect(await again(0)).toEqual([])
    await coordinatorStub(env, id).stop(id)
    expect((await again(0)).map(([type]) => type)).toEqual(["drain"])
    expect((await again(1)).map(([type]) => type)).toEqual(["start", "drain"])
    await send(1, { type: "drained", part: 1 })
    await send(0, { type: "drained", part: 0 })
    expect((await again(0)).map(([type]) => type)).toEqual(["run_teardown"])
    expect(await again(1)).toEqual([])
    await send(0, { type: "teardown_done", summary })
    expect((await again(0)).map(([type]) => type)).toEqual(["submit_result"])
    expect((await again(1)).map(([type]) => type)).toEqual(["submit_result"])
  })

  // #696
  it("повтор кадра с тем же seq принимается, но секунду второй раз не считает", async () => {
    const { send, opened, id } = await started("coord-frame-twice")
    await opened()
    const health = { cpu_pct: 1, rss_mb: 20, sched_p99_ms: 0.1 }
    const frame = (part: number, seq: number, k: number) => ({
      schema: "capacitylab.bucket/1",
      part,
      seq,
      watermark: k,
      health,
      buckets: [{ k, stage_id: "main", sent: 10, failed: 0 }],
    })
    await send(0, frame(0, 1, 0))
    // Секунда ещё открыта, её повтор после потерянного ответа не должен подменить уже принятое.
    const twice = { ...frame(0, 1, 0), watermark: 5, buckets: [{ ...frame(0, 1, 0).buckets[0]!, sent: 99 }] }
    await send(0, twice)
    await send(1, frame(1, 1, 0))
    const live = await coordinatorStub(env, id).getLiveState(id)
    expect(live.points.map((point) => point.sent)).toEqual([20])
  })

  // #754
  it("причины провалов прогона из двух машин видны и на странице прогона, и в API", async () => {
    const { fake, issued, send, opened, id } = await started("coord-failures-page")
    await opened()
    const health = { cpu_pct: 1, rss_mb: 20, sched_p99_ms: 0.1 }
    const frame = (part: number) => ({
      schema: "capacitylab.bucket/1",
      part,
      seq: 1,
      watermark: 0,
      health,
      buckets: [
        {
          k: 0,
          stage_id: "main",
          sent: 10,
          failed: 2,
          ops: [{ i: 0, operation: "op_cart", sent: 10, failed: 2, reasons: { "503": 2 } }],
        },
      ],
    })
    for (const part of [0, 1]) await send(part, frame(part))
    const run = await call(fake, "GET", `/runs/${id}`, { token: issued.key })
    expect(run.body.failures).toEqual({ operations: [{ operation: "op_cart", failed: 4, reasons: { "503": 4 } }] })
    // Таблица терминала: шаги сложены по частям, p95 шага у нескольких машин нет.
    expect(run.body.live).toMatchObject({
      elapsed_s: 1,
      sent: 20,
      failed: 4,
      operations: [{ operation: "op_cart", sent: 20, failed: 4, reasons: { "503": 4 } }],
    })
    expect(run.body.live.operations[0]).not.toHaveProperty("p95_ms")
    const { body: share } = await call(fake, "POST", `/runs/${id}/share`, { token: issued.key, body: {} })
    const page = await handle(new Request(share.url), env, fake)
    expect(await page.text()).toContain("op_cart: 4 failed — 503 ×4")
  })

  it("потерянный submit_result: повтор teardown_done возвращает его", async () => {
    const { send, opened } = await started("coord-submit-lost")
    await opened()
    await send(1, { type: "drained", part: 1 })
    await send(0, { type: "poll" })
    await send(0, { type: "drained", part: 0 })
    const done = { type: "teardown_done", summary }
    expect((await send(0, done)).map((c) => c.type)).toEqual(["submit_result"])
    expect((await send(0, done)).map((c) => c.type)).toEqual(["submit_result"])
  })

  it("лидер сдал сводку без teardown_done: остальные не ждут срока teardown", async () => {
    const { fake, id, send, opened, tokens } = await started("coord-leader-gave-up")
    await opened()
    await send(0, { type: "poll" })
    await send(0, { type: "drained", part: 0 })
    await send(1, { type: "drained", part: 1 })
    expect((await send(0, { type: "poll" })).map((c) => c.type)).toEqual(["run_teardown"])
    const submit = await call(fake, "PUT", `/runs/${id}/result`, { token: tokens[0]!, body: summary })
    expect(submit.status).toBe(200)
    expect((await send(1, { type: "poll" })).map((c) => c.type)).toEqual(["submit_result"])
  })

  it("остановка раньше намеченного конца снимает его: будильник остаётся на сроке остановки", async () => {
    const { send, opened, id } = await started("coord-uneven-drain")
    await opened()
    await send(1, { type: "drained", part: 1 })
    const stub = coordinatorStub(env, id)
    await runInDurableObject(stub as unknown as DurableObjectStub, (_, state) => {
      const meta = state.storage.kv.get<Record<string, unknown>>("meta")!
      state.storage.kv.put("meta", { ...meta, pendingDrain: { at: Date.now() + 1_000, reason: "end_of_plan" } })
    })
    await evictDurableObject(stub as unknown as DurableObjectStub) // состояние живёт в памяти: взять правку из хранилища
    await stub.stop(id)
    const health = { cpu_pct: 1, rss_mb: 20, sched_p99_ms: 0.1 }
    await send(0, { schema: "capacitylab.bucket/1", part: 0, seq: 1, watermark: 0, health, buckets: [] })
    await runInDurableObject(stub as unknown as DurableObjectStub, async (_, state) => {
      const meta = state.storage.kv.get<{ drainDeadline: number; pendingDrain?: unknown }>("meta")!
      expect(meta.pendingDrain).toBeUndefined()
      expect(await state.storage.getAlarm()).toBe(meta.drainDeadline)
    })
  })

  // #695
  it("будильник сработал раньше срока teardown: новый срок не теряется", async () => {
    const { send, opened, id } = await started("coord-early-alarm")
    await opened()
    await send(0, { type: "poll" })
    const stub = coordinatorStub(env, id) as unknown as DurableObjectStub
    await coordinatorStub(env, id).stop(id)
    await send(0, { type: "drained", part: 0 })
    await send(1, { type: "drained", part: 1 })
    const deadline = await runInDurableObject(stub, async (_, state) => {
      const meta = state.storage.kv.get<{ drainDeadline: number; teardownDeadline: number }>("meta")!
      state.storage.kv.put("meta", { ...meta, drainDeadline: Date.now() - 1, teardownDeadline: Date.now() + 60_000 })
      await state.storage.setAlarm(Date.now() + 50_000)
      return state.storage.kv.get<{ teardownDeadline: number }>("meta")!.teardownDeadline
    })
    await evictDurableObject(stub)
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBe(deadline)
  })

  it("закрытие упало, повторить некому: будильник доводит его, а лишней сводки в R2 не остаётся", async () => {
    let down = true
    const { fake, id, opened, tokens } = await started("coord-close-retry")
    await opened()
    coordinatorPorts.credits = () => ({
      ...fake.credits,
      closeRun: (input) => (down ? Promise.reject(new Error("the model is down")) : fake.credits.closeRun(input)),
    })
    const submit = (part: number) =>
      call(fake, "PUT", `/runs/${id}/result`, { token: tokens[part]!, body: summary, now: t0 + 35_000 })
    // Ни одна часть не успела прислать drained: координатор всё ещё в `running`.
    expect((await submit(0)).status).toBe(200)
    expect((await submit(1)).status).toBeGreaterThanOrEqual(500)
    const stub = coordinatorStub(env, id) as unknown as DurableObjectStub
    const due = () =>
      runInDurableObject(stub, async (_, state) => {
        const meta = state.storage.kv.get<{ closing: { at: number } }>("meta")!
        expect(await state.storage.getAlarm()).not.toBeNull()
        state.storage.kv.put("meta", { ...meta, closing: { ...meta.closing, at: Date.now() - 1 } })
      })
    await due()
    await evictDurableObject(stub)
    await runDurableObjectAlarm(stub).catch(() => undefined)
    expect((await runRow(id))!.status).toBe("running")
    down = false
    await due()
    await evictDurableObject(stub)
    await runDurableObjectAlarm(stub)
    const row = (await runRow(id))!
    expect(row.status).toBe("done")
    const kept = await env.REPORTS.list({ prefix: `summaries/${row.keyId}/${id}/` })
    expect(kept.objects.map((object) => object.key)).toEqual([row.summaryKey])
  })

  it("сообщение части после закрытия прогона: команд нет, состояние и будильник не возвращаются", async () => {
    const id = await synced("coord-late-message")
    const { token, fake } = tokensOf.get(id)!
    const body = { type: "setup_done", ok: false, summary: {} }
    await call(fake, "POST", `/runs/${id}/bucket`, { token, body, now: t0 + 20_000 })
    expect((await runRow(id))!.status).toBe("done")
    const stub = coordinatorStub(env, id)
    const late = await stub.fetch(
      new Request(`https://do/runs/${id}/bucket`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ type: "poll" }),
      }),
    )
    expect([late.status, await late.json()]).toEqual([200, []])
    await runInDurableObject(stub as unknown as DurableObjectStub, async (_, state) => {
      expect([state.storage.kv.get("meta"), await state.storage.getAlarm()]).toEqual([undefined, null])
    })
  })

  it("остановка, пока ответ модели на старт потерян: нагрузки не было — stopped и полный возврат", async () => {
    const { fake, issued, id, price } = await started("coord-stop-unstarted", (real) => async (input) => {
      await real(input)
      await scheduler.wait(3_000)
      throw new Error("answer lost")
    })
    await vi.waitFor(async () => expect((await runRow(id))!.status).toBe("running"), { timeout: 4_000, interval: 20 })
    await call(fake, "POST", `/runs/${id}/stop`, { token: issued.key })
    const closed = (await call(fake, "GET", `/runs/${id}`, { token: issued.key })).body
    expect(closed).toMatchObject({ status: "stopped", refunded: price })
    expect(await balanceOf(issued.key_id)).toBe(10)
  })

  it("старт не дали, а Fly молчит: возврат ждёт, машину и деньги доводит cron", async () => {
    const { fake, issued, id, price } = await started("coord-unstarted-fly-down", () => async () => {
      await scheduler.wait(500)
      return { _tag: "NotReady" as const }
    })
    fake.state.destroyFails = true
    await vi.waitFor(async () => expect((await runRow(id))!.status).toBe("failed"), { timeout: 4_000, interval: 20 })
    expect(await runRow(id)).toMatchObject({ refunded: 0, machinesGoneAt: null })
    expect(await balanceOf(issued.key_id)).toBe(10 - price)
    fake.state.destroyFails = false
    await dbOf(env.DB).update(runs).set({ releaseTriedAt: 0 }).where(eq(runs.id, id))
    expect(await releaseMachines(env, fake.launcher, fake.credits, Date.now())).toBe(1)
    expect(fake.state.destroyed).toContain(id)
    expect(await balanceOf(issued.key_id)).toBe(10)
  })

  it("первый stop не дошёл до координатора: повторный stop раздаёт drain, срок остановки прежний", async () => {
    const { fake, issued, id, send, opened } = await started("coord-stop-again")
    await opened()
    await send(0, { type: "poll" })
    const now = Date.now()
    const stop = (at: number, runEnv: typeof env) =>
      call(fake, "POST", `/runs/${id}/stop`, { token: issued.key, now: at, env: runEnv })
    const first = await stop(now, { ...env, RUN_COORDINATOR: {} } as unknown as typeof env)
    expect(first.status).toBeGreaterThanOrEqual(500)
    expect((await runRow(id))!.stopRequestedAt).toBe(now)
    expect((await stop(now + 1_000, env)).body.status).toBe("stopping")
    expect((await send(0, { type: "poll" })).map((c) => c.type)).toEqual(["drain"])
    const stoppedAt = () =>
      runInDurableObject(
        coordinatorStub(env, id) as unknown as DurableObjectStub,
        (_, state) => state.storage.kv.get<{ stoppedAt: number }>("meta")?.stoppedAt,
      )
    const kept = await stoppedAt()
    expect((await stop(now + 2_000, env)).body.status).toBe("stopping")
    expect(await stoppedAt()).toBe(kept)
  })

  it("запрос старта не дошёл до модели: повтор с тем же t0 открывает прогон", async () => {
    let lost = 0
    const { opened, id } = await started("coord-start-retry", (real) => async (input) => {
      if (lost++ === 0) throw new Error("request lost")
      return real(input)
    })
    await opened()
    expect(lost).toBe(2)
    expect((await runRow(id))!.status).toBe("running")
  })

  it("ответ модели на старт потерян, но старт виден в D1: прогон открывается", async () => {
    const { opened, id } = await started("coord-start-in-d1", (real) => async (input) => {
      await real(input)
      throw new Error("answer lost")
    })
    await opened()
    expect((await runRow(id))!.status).toBe("running")
  })

  it("модель прогон начала, но ответа так и нет: нагрузки не было, прогон закрыт с полным возвратом", async () => {
    const { fake, issued, id, price } = await started("coord-start-lost", (real) => async (input) => {
      await real(input)
      await scheduler.wait(20_000)
      throw new Error("answer lost")
    })
    await vi.waitFor(async () => expect((await runRow(id))!.machinesGoneAt).not.toBeNull(), {
      timeout: 18_000,
      interval: 100,
    })
    const closed = (await call(fake, "GET", `/runs/${id}`, { token: issued.key })).body
    expect(closed).toMatchObject({ error: "generator_did_not_start: start not confirmed", refunded: price })
    expect(await balanceOf(issued.key_id)).toBe(10)
  }, 22_000)

  it("после закрытия прогона тот же объект отвечает, а не падает на стёртом хранилище", async () => {
    const id = await synced("coord-after-close")
    const coordinator = coordinatorStub(env, id)
    await runInDurableObject(coordinator as unknown as DurableObjectStub, (_, state) => state.storage.deleteAll())
    expect((await coordinator.getLiveState(id)).points).toEqual([])
  })
})
