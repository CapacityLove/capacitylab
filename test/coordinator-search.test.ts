import { describe, expect, it, vi } from "vitest"
import { call, fakeLauncher, issueKey, spec, startRun, summary } from "./helpers"

const t0 = Date.now() - 60_000

describe("RunCoordinator multi-region search orchestration", () => {
  it("судит ведущая часть: получает замеры всех, а её решение уходит всем частям", async () => {
    const fake = fakeLauncher()
    const issued = await issueKey(fake, { max_duration_s: 400, max_rps: 100 })
    const { region: _r, ...body } = spec({
      rps: 10,
      duration_s: 20,
      extraSpec: { search: { fromMilli: 10000, toMilli: 20000, precision: 0.5 }, adaptiveHold: { minSeconds: 20 } },
    })
    const run = await startRun(fake, issued.key, "coord-search-1", { ...body, regions: { fra: 1, iad: 1 } }, t0)
    expect([run.status, run.body.error?.code]).toEqual([202, undefined])
    const id = run.body.id as string
    const tokens = fake.state.started.map((j) => j.runToken)
    for (const token of tokens)
      expect((await call(fake, "GET", `/runs/${id}/job`, { token, now: t0 + 10_000 })).status).toBe(200)
    const bucket = (token: string, body: unknown, now: number) =>
      call(fake, "POST", `/runs/${id}/bucket`, { token, body, now })
    for (const token of tokens) {
      for (let i = 0; i < 2; i++)
        expect((await bucket(token, { type: "sync", client_send_ms: t0 + i }, t0 + 20_000)).status).toBe(200)
    }
    // лидеру приходит run_setup, отвечаем setup_done ok
    let setupCmds: any[] = []
    for (let i = 0; i < 6 && !setupCmds.some((c) => c.type === "run_setup"); i++) {
      const r = await bucket(tokens[0]!, { type: "poll" }, t0 + 20_000)
      setupCmds = Array.isArray(r.body) ? r.body : []
    }
    expect(setupCmds.some((c) => c.type === "run_setup")).toBe(true)
    const setupRes = await bucket(tokens[0]!, { type: "setup_done", ok: true, outputs: {}, summary }, t0 + 20_000)
    expect(setupRes.status).toBe(200)
    // без setup start и stage s1 приходят на poll
    let cmds0: any[] = Array.isArray(setupRes.body) ? setupRes.body : []
    let cmds1: any[] = []
    // Старт открывается, когда модель ответила на StartRun (вне запроса части, waitUntil): части опрашивают до него.
    await vi.waitFor(
      async () => {
        const a = await bucket(tokens[0]!, { type: "poll" }, t0 + 20_000)
        const b = await bucket(tokens[1]!, { type: "poll" }, t0 + 20_000)
        cmds0.push(...(Array.isArray(a.body) ? a.body : []))
        cmds1.push(...(Array.isArray(b.body) ? b.body : []))
        expect(cmds0.some((c) => c.type === "start") && cmds1.some((c) => c.type === "start")).toBe(true)
      },
      { timeout: 4_000, interval: 50 },
    )
    // Ступени судит часть, выполнявшая setup; первую ступень каждая начинает сама.
    expect([...cmds0, ...cmds1].map((c) => [c.type, c.leads])).toEqual([
      ["start", true],
      ["start", false],
    ])
    const frame = (part: number, seq: number, over: object = {}) => ({
      schema: "capacitylab.bucket/1",
      part,
      seq,
      watermark: 0,
      health: { cpu_pct: 5, rss_mb: 100, sched_p99_ms: 0.1 },
      buckets: [{ k: 0, stage_id: "s1", sent: 50, failed: 0, in_flight_avg: 1, evidence: { k: 0, busy: part + 1 } }],
      ...over,
    })
    expect((await bucket(tokens[1]!, frame(1, 1), t0 + 21_000)).body).toEqual([])
    expect((await bucket(tokens[0]!, frame(0, 1), t0 + 21_000)).body).toEqual([
      { type: "evidence", k: 0, parts: [{ k: 0, busy: 3 }] }, // сумма, а не строка на часть
    ])
    const order = { cut: "s1", end: "pass", next: { index: 1, rate_milli: 20_000 } }
    const first = (await bucket(tokens[0]!, frame(0, 2, { buckets: [], judged: 0, order }), t0 + 50_000)).body as any[]
    expect(first.map((c) => [c.type, c.stage_id ?? c.index])).toEqual([
      ["cut_stage", "s1"],
      ["stage", 1],
    ])
    expect((await bucket(tokens[1]!, { type: "poll" }, t0 + 50_000)).body).toEqual(first)
    // #696: ответ с решением потерян — часть просит повторить и получает те же команды ступеней.
    expect((await bucket(tokens[0]!, { type: "poll", again: true }, t0 + 51_000)).body).toEqual(first)
    // Ведущая замолчала, а части шлют замеры по сотне КБ: каждая секунда лежит под своим ключом (значение — до 2 МБ).
    const heavy = "x".repeat(200_000)
    for (let k = 1; k <= 7; k++) {
      const buckets = [{ k, stage_id: "s1", sent: 50, failed: 0, in_flight_avg: 1, evidence: { heavy, k } }]
      const sent = await bucket(tokens[1]!, frame(1, k + 1, { watermark: k, buckets }), t0 + 51_000)
      expect(sent.status).toBe(200)
    }
    const caught = [1, 2, 3, 4, 5, 6, 7].map((k) => ({ k, stage_id: "s1", sent: 50, failed: 0, evidence: { k } }))
    const late = await bucket(tokens[0]!, frame(0, 3, { watermark: 7, buckets: caught, judged: 0 }), t0 + 51_000)
    expect((late.body as any[]).map(({ type, k, parts }) => [type, k, parts.length])).toEqual(
      caught.map(({ k }) => ["evidence", k, 1]),
    )
    // Решения поиска итоговая сводка берёт у ведущей.
    const search = {
      from: 10,
      to: 20,
      precision: 0.5,
      last_pass: 10,
      end: "stopped",
      decisions: [{ stage: "s1", start_s: 0, rps: 10, outcome: "pass", next_rps: 20 }],
    }
    const stopped = await call(fake, "POST", `/runs/${id}/stop`, { token: issued.key, now: t0 + 55_000 })
    expect(stopped.body.status).toBe("stopping")
    for (const [part, token] of tokens.entries()) {
      const body = part === 0 ? { ...summary, search } : summary
      expect((await call(fake, "PUT", `/runs/${id}/result`, { token, body, now: t0 + 58_000 })).status).toBe(200)
    }
    const done = await call(fake, "GET", `/runs/${id}`, { token: issued.key, now: t0 + 60_000 })
    expect(done.body.status).toBe("stopped")
    expect(done.body.summary?.search).toEqual(search)
  })
})
