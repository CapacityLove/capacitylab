import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { generatorMaxSeconds } from "../src/run-launch"
import { engineDrainS } from "../src/rules"
import { eq, sql } from "drizzle-orm"
import { runs } from "../src/db"
import { balanceOf, call, claim, db, type Fake, fakeLauncher, issueKey, summary } from "./helpers"

// Бюджет сессий и срок машины движка (живой прогон 0d0704fa, openspec/changes/archive/2026-12-13-own-generator «Допуск без VU»):
// сессии WebSocket — по бюджету сессий, а не по пределу in-flight; предел движка для них несёт план
// (maxInFlight), срок MAX_SECONDS покрывает удержание.
const start = (fake: Fake, key: string, idem: string, body: unknown, runEnv: typeof env = env) =>
  call(fake, "POST", "/runs", { token: key, body, headers: { "idempotency-key": idem }, env: runEnv })

/** Удержание элементами плана: один элемент — не дольше часа. */
const holdsOf = (seconds: number) =>
  (seconds <= 3600 ? [seconds] : [3600, seconds - 3600]).map((part) => ({ holdMs: part * 1000 }))

/** План: `rps` сессий/с `durationS`, каждая держится `holdS`; предел полёта — частота × (удержание + 4 с), как его ставит CLI. */
const wsPlan = (rps: number, holdS = 300, durationS = 300) => ({
  schema: "capacitylab.load-plan/1",
  compilerVersion: "test-1",
  loadPlanDigest: "digest-chat-v1",
  targets: { target: "https://shop.example.com/" },
  operations: [{ id: "op_ws", method: "GET", path: "/ws", headers: {}, websocket: true }],
  requiredSecretEnv: [],
  secrets: [],
  correlation: {
    profile: "capacitylab_target_telemetry",
    traceContext: "w3c",
    loadRunIdHeader: "x-capacitylab-load-run-id",
  },
  workflows: [
    {
      id: "chat",
      deploymentId: "target",
      operationId: "op_ws",
      program: {
        id: "chat",
        name: "Chat",
        steps: [{ stepId: "chat", operationId: "op_ws", websocket: { messages: holdsOf(holdS) } }],
      },
      role: "load",
      arrivals: { kind: "open" },
      phases: [
        {
          id: "stage_1",
          startsAfterSeconds: 0,
          durationSeconds: durationS,
          startRateMilli: rps * 1000,
          rateMilli: rps * 1000,
        },
      ],
      maxInFlight: Math.min(25_000, rps * (holdS + 4)),
      drainSeconds: 10,
    },
  ],
})
const wsBody = (rps: number, holdS?: number, durationS?: number) => ({
  spec: wsPlan(rps, holdS, durationS),
  region: "fra",
})
const keyOpts = { max_rps: 1000, credits: 100, max_duration_s: 600 }

describe("сессии WebSocket", () => {
  it("67/s × 300 s (~20 100 сессий) принимается: предел плана доходит до движка, MAX_SECONDS с удержанием", async () => {
    const fake = fakeLauncher()
    const go = env
    const { key, key_id } = await issueKey(fake, keyOpts)
    const accepted = await start(fake, key, "ws-67", wsBody(67), go)
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202)
    const started = fake.state.started[0]!
    // 300 s расписания + 300 s удержания + минута на сводку.
    expect(started.maxSeconds).toBe(660)
    const stored = await db
      .select({ drain: sql<number>`json_extract(${runs.spec}, '$.drain_s')` })
      .from(runs)
      .where(eq(runs.keyId, key_id))
      .get()
    expect(stored!.drain).toBe(300)
    const job = await claim(fake, `/runs/${accepted.body.id}/job`, { token: started.runToken, env: go })
    expect(job.status).toBe(200)
    expect(job.body.plan.workflows[0].maxInFlight).toBe(20_368)
  })

  it("сверх бюджета сессий — 422 sessions_over_limit, а не in_flight_over_limit; без списания", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, keyOpts)
    const refused = await start(fake, key, "ws-90", wsBody(90), env)
    expect([refused.status, refused.body.error.code]).toEqual([422, "sessions_over_limit"])
    expect(refused.body.error.max_sessions).toBe(25_000)
    expect(await balanceOf(key_id)).toBe(100)
    expect(fake.state.started).toHaveLength(0)
  })
})

// Доработка движка — минуты машины: входит в цену (неотработанное возвращается) и в потолок длительности,
// дольше 600 s — отказ.
describe("цена и потолок доработки", () => {
  it("10 s расписания с удержанием 300 s стоят 310 s машины; при закрытии — фактические минуты", async () => {
    const fake = fakeLauncher()
    const go = env
    const { key, key_id } = await issueKey(fake, keyOpts)
    const t0 = 1_800_000_000_000
    const run = await call(fake, "POST", "/runs", {
      token: key,
      body: wsBody(1, 300, 10),
      headers: { "idempotency-key": "ws-short" },
      env: go,
      now: t0,
    })
    expect(run.status, JSON.stringify(run.body)).toBe(202)
    const cpus = fake.state.started[0]!.guest!.cpus
    // ceil(310 s / 60) = 6 минут машины; MAX_SECONDS — ещё минута на сводку.
    expect(run.body.price).toBe(6 * cpus)
    expect(fake.state.started[0]!.maxSeconds).toBe(370)
    const token = fake.state.started[0]!.runToken
    expect((await claim(fake, `/runs/${run.body.id}/job`, { token, env: go, now: t0 + 1_000 })).status).toBe(200)
    expect(
      (await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, env: go, now: t0 + 31_000, body: summary }))
        .status,
    ).toBeLessThan(300)
    const done = await call(fake, "GET", `/runs/${run.body.id}`, { token: key, env: go })
    // Отработана одна минута: остальное возвращено.
    expect(done.body.price - done.body.refunded).toBe(cpus)
    expect(await balanceOf(key_id)).toBe(100 - cpus)
  })

  it("удержание сверх 3 600 s — 422 drain_over_limit; доработка сверх потолка длительности — 422 duration_over_limit", async () => {
    const fake = fakeLauncher()
    const go = env
    const { key, key_id } = await issueKey(fake, { ...keyOpts, max_duration_s: 7200 })
    const long = await start(fake, key, "ws-hour", wsBody(1, 3700, 10), go)
    expect([long.status, long.body.error.code]).toEqual([422, "drain_over_limit"])
    expect(long.body.error.max_drain_s).toBe(3600)
    const tight = await issueKey(fake, { ...keyOpts, max_duration_s: 400 })
    const over = await start(fake, tight.key, "ws-tight", wsBody(1, 300, 300), go)
    expect([over.status, over.body.error.code]).toEqual([422, "duration_over_limit"])
    expect(over.body.error.message).toContain("300 s to finish iterations in flight")
    expect(await balanceOf(key_id)).toBe(100)
    expect(fake.state.started).toHaveLength(0)
  })
})

/** План одной сессии: шаг WebSocket с элементами `messages`, workflow с полями `extra`. */
const sessionPlan = (messages: unknown[], rps: number, extra: Record<string, unknown> = {}) => {
  const plan = wsPlan(rps, 1, 60)
  const workflow = {
    ...plan.workflows[0]!,
    ...extra,
    program: { id: "chat", name: "Chat", steps: [{ stepId: "chat", operationId: "op_ws", websocket: { messages } }] },
  }
  return { spec: { ...plan, workflows: [workflow] }, region: "fra" }
}

describe("load-websocket и generator-engine: оценка сессий и доработка", () => {
  // #699: у расписания те же окно и цена, что у запуска.
  it("расписание считает доработку сессий: окно, которое прогон с ней не вмещает, — отказ при постановке", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, keyOpts)
    const night = Date.parse("2026-12-05T00:00:00Z")
    const windows = (to: string) =>
      call(fake, "PUT", "/me/windows/shop.example.com", {
        token: key,
        body: { tz: "UTC", windows: [{ days: "daily", from: "01:00", to }] },
        now: night,
      })
    const queue = (idem: string) =>
      call(fake, "POST", "/runs", {
        token: key,
        body: { ...wsBody(1), start_at: "2026-12-05T01:00:00Z" },
        headers: { "idempotency-key": idem },
        now: night,
      })
    // 5 мин расписания + 5 мин удержания + 3 мин запаса — 13 минут.
    await windows("01:12")
    const refused = await queue("ws-window-short")
    expect([refused.status, refused.body.error?.code]).toEqual([403, "outside_test_window"])
    await windows("01:13")
    expect((await queue("ws-window")).status).toBe(202)
  })

  it("расписание в нескольких регионах стоит, как запуск: каждая машина — своя минута", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { ...keyOpts, credits: 15 })
    const body = { spec: wsPlan(2), regions: { fra: 1, iad: 1 } }
    const queue = (idem: string) => start(fake, key, idem, { ...body, start_at: new Date(Date.now() + 600_000) })
    const refused = await queue("ws-regions")
    expect([refused.status, refused.body.error?.code]).toEqual([402, "insufficient_credit"])
    expect(refused.body.error.price).toBe(20)
    expect((await start(fake, key, "ws-regions-now", body)).body.error).toMatchObject({ price: 20 })
  })

  it("A chat keeps its estimate: шесть reply по 10 s и hold 30 s — 30 s на сессию", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, keyOpts)
    const replies = Array.from({ length: 6 }, () => ({ reply: { contains: "ok" }, timeoutMs: 10_000 }))
    // 800/s × (30 s + 1) ≈ 24 800 сессий — в бюджете 25 000; с reply в оценке было бы 72 800.
    const accepted = await start(fake, key, "chat-6", sessionPlan([...replies, { holdMs: 30_000 }], 800), env)
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202)
  })

  it("A long session without rooms: ожидание 20 мин — доработка 1 200 s, а не drain_over_limit", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { ...keyOpts, max_duration_s: 3600 })
    const accepted = await start(
      fake,
      key,
      "long-20m",
      sessionPlan([{ expect: { pointer: "/game_end", present: true }, timeoutMs: 1_200_000 }], 1),
      env,
    )
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202)
    const stored = await db
      .select({ drain: sql<number>`json_extract(${runs.spec}, '$.drain_s')` })
      .from(runs)
      .where(eq(runs.keyId, key_id))
      .get()
    expect(stored!.drain).toBe(1200)
  })

  it("Too many members for one generator: 1 комната из 64 в секунду, ожидание до 10 мин — sessions_over_limit", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { ...keyOpts, max_duration_s: 3600 })
    const refused = await start(
      fake,
      key,
      "room-64",
      sessionPlan([{ expect: { pointer: "/game_end", present: true }, timeoutMs: 600_000 }], 1, { room: { size: 64 } }),
      env,
    )
    expect([refused.status, refused.body.error.code]).toEqual([422, "sessions_over_limit"])
    expect(refused.body.error.message).toContain("38400")
    expect(await balanceOf(key_id)).toBe(100)
  })

  it("комнаты из нескольких регионов: у каждой части своя доля плана, комната остаётся целой", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, keyOpts)
    const messages = [{ reply: { contains: "ok" }, timeoutMs: 10_000 }]
    const { spec } = sessionPlan(messages, 1, { room: { size: 4 } })
    const run = await start(fake, key, "rooms-regions", { spec, regions: { fra: 1, iad: 1 } })
    expect(run.status, JSON.stringify(run.body)).toBe(202)
    const jobs = await Promise.all(
      fake.state.started.map(({ runToken }) => call(fake, "GET", `/runs/${run.body.id}/job`, { token: runToken })),
    )
    expect(jobs.map(({ body }) => [body.plan.executionSegment, body.plan.workflows[0].room])).toEqual([
      ["0:1/2", { size: 4 }],
      ["1/2:1", { size: 4 }],
    ])
  })

  it("доработка — сумма по маршруту самого долгого места: место 0 ждёт ещё и барьер", () => {
    const messages = [
      { reply: { contains: "joined" }, timeoutMs: 10_000 },
      { barrier: "seated", timeoutMs: 60_000 },
      { reply: { contains: "started" }, timeoutMs: 5_000, seats: [0] },
      { expect: { pointer: "/game_end", present: true }, timeoutMs: 1_200_000 },
    ]
    const plan = sessionPlan(messages, 1, { room: { size: 10 } }).spec as unknown as Parameters<typeof engineDrainS>[0]
    expect(engineDrainS(plan)).toBe(1275)
  })
})

describe("срок машины MAX_SECONDS", () => {
  const scenario = (program: unknown, extra: Record<string, unknown> = {}) => ({
    id: "w",
    program,
    role: "load",
    arrivals: { kind: "open" },
    drainSeconds: 0,
    ...extra,
  })
  const spec = (workflows: unknown[], extra: Record<string, unknown> = {}) =>
    ({ operations: [{ id: "op" }], workflows, ...extra }) as unknown as Parameters<typeof engineDrainS>[0]

  it("длительность + setup/teardown + доработка + минута", () => {
    expect(generatorMaxSeconds({ durationS: 300 })).toBe(360)
    expect(generatorMaxSeconds({ durationS: 300, overheadS: 120, drainS: 300 })).toBe(780)
  })

  it("доработка — самое долгое из удержания с паузами, сроков шагов и drainSeconds закрытой модели", () => {
    // Без сессий и сроков — ничего сверх длительности.
    expect(engineDrainS(spec([scenario({ steps: [{ operationId: "op" }] })]))).toBe(0)
    // Удержание сессий итерации и её паузы складываются; фон удержаний не держит.
    expect(
      engineDrainS(spec([scenario({ steps: [{ websocket: { messages: [{ holdMs: 300_000 }] }, afterSeconds: 20 }] })])),
    ).toBe(320)
    expect(
      engineDrainS(
        spec([scenario({ steps: [{ websocket: { messages: [{ holdMs: 300_000 }] } }] }, { role: "background" })]),
      ),
    ).toBe(0)
    // Срок ответа сообщения WebSocket или шага длиннее удержания.
    expect(
      engineDrainS(
        spec([scenario({ steps: [{ websocket: { messages: [{ holdMs: 10_000 }, { timeoutMs: 90_000 }] } }] })]),
      ),
    ).toBe(90)
    // Поток SSE без своего срока — до 60 s.
    expect(engineDrainS(spec([scenario({ steps: [{ stream: "sse" }] })]))).toBe(60)
    // Закрытая модель ждёт итерации в полёте свой drainSeconds.
    expect(
      engineDrainS(
        spec([scenario({ steps: [{ operationId: "op" }] }, { arrivals: { kind: "closed" }, drainSeconds: 120 })]),
      ),
    ).toBe(120)
    expect(engineDrainS(spec([scenario({ steps: [{ operationId: "op" }] }, { drainSeconds: 120 })]))).toBe(0)
  })
})
