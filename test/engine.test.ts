import { env } from "cloudflare:workers"
import { afterEach, describe, expect, it } from "vitest"
import { agentLauncher, agentTokenFor, routedLauncher } from "../src/agent"
import { engineCpus } from "../src/rules"
import { engineCpusOrNone } from "../shared/generator-size"
import { launchDueSchedules } from "../src/schedules"
import { eq, inArray, sql } from "drizzle-orm"
import { agentJobs, runs, scheduledRuns } from "../src/db"
import { balanceOf, call, db, fakeLauncher, issueKey, spec, type Fake } from "./helpers"

// Допуск движка: размер машины и лимиты по частоте и сессиям, без VU.
const start = (fake: Fake, key: string, idem: string, body: unknown, runEnv: typeof env = env) =>
  call(fake, "POST", "/runs", { token: key, body, headers: { "idempotency-key": idem }, env: runEnv })

/** План capacitylab.load-plan/1 с одним workflow: `rps` итераций в секунду 30 s. */
const plan = (rps = 20, connections?: "shared" | "per-iteration") => ({
  schema: "capacitylab.load-plan/1",
  compilerVersion: "test-1",
  loadPlanDigest: "digest-cart-v1",
  targets: { target: "https://shop.example.com/" },
  operations: [{ id: "op_cart", method: "GET", path: "/api/cart", headers: {} }],
  requiredSecretEnv: [],
  secrets: [],
  correlation: {
    profile: "capacitylab_target_telemetry",
    traceContext: "w3c",
    loadRunIdHeader: "x-capacitylab-load-run-id",
  },
  workflows: [
    {
      id: "browse",
      deploymentId: "target",
      operationId: "op_cart",
      program: { id: "browse", name: "Browse cart", steps: [{ stepId: "step1", operationId: "op_cart" }] },
      role: "load",
      arrivals: { kind: "open" },
      phases: [
        {
          id: "stage_1",
          startsAfterSeconds: 0,
          durationSeconds: 30,
          startRateMilli: rps * 1000,
          rateMilli: rps * 1000,
        },
      ],
      maxInFlight: 40,
      drainSeconds: 10,
      ...(connections === undefined ? {} : { connections }),
    },
  ],
})
const planBody = (rps?: number) => ({ spec: plan(rps), region: "fra" })
/** Запрос с планом; `connections` — режим соединений workflow. */
const withConnections = (connections: "shared" | "per-iteration", opts: { rps?: number } = {}) => ({
  spec: plan(opts.rps, connections),
  region: "fra",
})

describe("model.arrivals: poisson", () => {
  const poisson = () => {
    const body = { spec: plan(), region: "fra" }
    body.spec.workflows[0]!.arrivals = { kind: "open", intervals: "poisson" } as never
    return body
  }
  it("принят", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const accepted = await start(fake, key, "poisson", poisson())
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202)
    expect(fake.state.started).toHaveLength(1)
  })
})

describe("connections: per-iteration", () => {
  it("размер машины по частоте per-iteration (замер 5a), VU-потолка нет", async () => {
    const fake = fakeLauncher()
    const go = env
    for (const rps of [40, 100, 250]) {
      const { key, key_id } = await issueKey(fake, { max_rps: 1000, credits: 100 })
      const accepted = await start(fake, key, `pi-${rps}`, withConnections("per-iteration", { rps }), go)
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(202)
      // Цена за минуту — vCPU выбранной машины.
      const run = await db
        .select({ rate: sql<number>`json_extract(${runs.spec}, '$.credits_per_minute')` })
        .from(runs)
        .where(eq(runs.keyId, key_id))
        .get()
      expect(run!.rate).toBe(fake.state.started.at(-1)!.guest!.cpus)
    }
    expect(fake.state.started.map((job) => job.guest?.cpus)).toEqual([1, 2, 4])
  })

  it("сверх машины, сверх портов и сверх static egress — отказ до списания", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { max_rps: 1000 })
    const go = env

    const overMachine = await start(fake, key, "pi-400", withConnections("per-iteration", { rps: 400 }), go)
    expect([overMachine.status, overMachine.body.error.code]).toEqual([422, "engine_rate_over_limit"])
    // 1 100 it/s × 60 s TIME_WAIT > 64 512 портов — до потолка частоты ключа.
    const overPorts = await start(fake, key, "pi-1100", withConnections("per-iteration", { rps: 1100 }), go)
    expect([overPorts.status, overPorts.body.error.code]).toEqual([422, "ports_over_limit"])
    expect(await balanceOf(key_id)).toBe(10)

    const egress = await issueKey(fake, { max_rps: 1000, static_egress: true })
    const overEgress = await start(fake, egress.key, "pi-egress", withConnections("per-iteration", { rps: 20 }), go)
    expect([overEgress.status, overEgress.body.error.code]).toEqual([422, "static_egress_capacity"])
    expect(await balanceOf(egress.key_id)).toBe(10)
    expect(fake.state.started).toHaveLength(0)
  })

  it("размер машины движка: сессии по памяти, общие соединения дёшевы", () => {
    expect(engineCpus({ perIterationRate: 0, requestRate: 700, sessions: 0 })).toBe(1)
    expect(engineCpus({ perIterationRate: 300, requestRate: 300, sessions: 0 })).toBe(4)
    // Итерация per-iteration из одного запроса: 300 it/s — ровно предел 4x, а не 272 (запрос не считается дважды).
    expect(engineCpusOrNone({ perIterationRate: 300, requestRate: 300, sessions: 0 })).toBe(4)
    expect(engineCpusOrNone({ perIterationRate: 301, requestRate: 301, sessions: 0 })).toBeUndefined()
    // Остальные запросы итерации идут по уже открытому соединению — доля общих.
    expect(engineCpusOrNone({ perIterationRate: 150, requestRate: 150 + 1500, sessions: 0 })).toBe(4)
    expect(engineCpus({ perIterationRate: 0, requestRate: 10, sessions: 20_000 })).toBe(2)
  })
})

describe("задание машины по движку", () => {
  it("машина забирает { run_id, plan, secrets } с проверенными origin", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await start(fake, key, "plan", planBody())
    expect(run.status).toBe(202)
    const job = await call(fake, "GET", `/runs/${run.body.id}/job`, { token: fake.state.started[0]!.runToken })
    expect(job.status).toBe(200)
    expect(job.body.run_id).toBe(run.body.id)
    expect(job.body.spec).toBeUndefined()
    expect(job.body.plan.schema).toBe("capacitylab.load-plan/1")
    // Генератор получает проверенный origin, а не исходную строку клиента.
    expect(job.body.plan.targets).toEqual({ target: "https://shop.example.com" })
  })

  it("регион агента: задание с планом (задача 14a)", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const runEnv = env
    const run = await start(fake, key, "agent", { ...planBody(), region: "mow" }, runEnv)
    expect(run.status, JSON.stringify(run.body)).toBe(202)
    const job = await call(fake, "GET", `/runs/${run.body.id}/job`, {
      token: fake.state.started[0]!.runToken,
      env: runEnv,
    })
    expect(job.body.spec).toBeUndefined()
    expect(job.body.plan.schema).toBe("capacitylab.load-plan/1")
    await db.update(runs).set({ status: "stopped" }).where(eq(runs.id, run.body.id))
  })

  it("прежний формат задания старого CLI не принимается: 426 cli_outdated по версии CLI, без заголовка — 400 (задача 13b)", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const runEnv = env
    const old = await call(fake, "POST", "/runs", {
      token: key,
      body: spec(),
      rawBody: true,
      headers: { "idempotency-key": "old", "x-capacitylab-cli": "0.36.0" },
      env: runEnv,
    })
    expect([old.status, old.body.error.code]).toEqual([426, "cli_outdated"])
    const bare = await call(fake, "POST", "/runs", {
      token: key,
      body: spec(),
      rawBody: true,
      headers: { "idempotency-key": "bare" },
      env: runEnv,
    })
    expect([bare.status, bare.body.error.code]).toEqual([400, "invalid_request"])
    expect(fake.state.started).toHaveLength(0)
  })

  it("отложенный прогон хранит план и машина получает его", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const runEnv = env
    const now = Date.now()
    const startAt = new Date(now + 5 * 60_000).toISOString()
    const queued = await call(fake, "POST", "/runs", {
      token: key,
      body: { ...planBody(), start_at: startAt },
      headers: { "idempotency-key": "later" },
      env: runEnv,
      now,
    })
    expect(queued.status, JSON.stringify(queued.body)).toBe(202)
    const stored = await db
      .select({ request: scheduledRuns.request })
      .from(scheduledRuns)
      .where(eq(scheduledRuns.id, queued.body.schedule.id))
      .get()
    expect(JSON.parse(stored!.request!).spec.schema).toBe("capacitylab.load-plan/1")
    expect(
      await launchDueSchedules(runEnv, fake, fake.prove, { maxRps: 1000, maxDurationS: 10800 }, now + 6 * 60_000),
    ).toBe(1)
    const job = await call(fake, "GET", `/runs/${fake.state.started[0]!.runId}/job`, {
      token: fake.state.started[0]!.runToken,
      env: runEnv,
      now: now + 6 * 60_000 + 1000,
    })
    expect(job.body.plan.schema).toBe("capacitylab.load-plan/1")
  })
})

// Регион агента (mow): задание агента несёт план, лимит — частота и сессии машины агента (2 vCPU) (задача 14a).
const AGENT = await agentTokenFor("test-agent-token", "mow")
describe("регион агента на движке", () => {
  const withAgent = (): Fake => {
    const fake = fakeLauncher()
    return { ...fake, launcher: routedLauncher(fake.launcher, agentLauncher(env.DB), ["mow"]) }
  }
  const poll = (fake: Fake, runEnv: typeof env) =>
    call(fake, "POST", "/agent/poll", {
      token: AGENT,
      body: { agent_id: "mow-1", region: "mow", free: 1 },
      env: runEnv,
    })
  // Одна машина на регион: прогон, оставленный идущим, занял бы mow для следующего теста.
  afterEach(async () => {
    await db.batch([
      db
        .update(agentJobs)
        .set({ status: "finished", runToken: null })
        .where(inArray(agentJobs.status, ["queued", "running"])),
      db
        .update(runs)
        .set({ status: "stopped" })
        .where(inArray(runs.status, ["starting", "running"])),
    ])
  })

  it("задание агента несёт план", async () => {
    const fake = withAgent()
    const { key } = await issueKey(fake)
    const runEnv = env
    const run = await start(fake, key, "mow-plan", { ...planBody(), region: "mow" }, runEnv)
    expect(run.status, JSON.stringify(run.body)).toBe(202)
    expect(fake.state.started).toHaveLength(0)
    const [job] = (await poll(fake, runEnv)).body.start
    expect(job.env.CAPACITYLAB_ENGINE).toBeUndefined()
    const granted = await call(fake, "GET", `/runs/${run.body.id}/job`, { token: job.env.RUN_TOKEN, env: runEnv })
    expect(granted.body.plan.schema).toBe("capacitylab.load-plan/1")
  })

  it("лимит машины агента — частота: 300 rps по общим соединениям идёт, 200 it/s per-iteration — 422 без списания", async () => {
    const fake = withAgent()
    const go = env
    const { key, key_id } = await issueKey(fake, { max_rps: 1000, credits: 100 })

    // 300 rps в пределах 2 vCPU движка (1 500 rps); минута в mow — 1 кредит.
    const shared = await start(fake, key, "mow-300", { ...withConnections("shared", { rps: 300 }), region: "mow" }, go)
    expect(shared.status, JSON.stringify(shared.body)).toBe(202)
    expect(shared.body.price).toBe(1)
    expect((await poll(fake, go)).body.start).toHaveLength(1)
    await db.update(runs).set({ status: "stopped" }).where(eq(runs.id, shared.body.id))
    const before = await balanceOf(key_id)

    // 200 it/s с новым соединением на итерацию — машина 4x (на 2 vCPU — до 150): в mow не помещается.
    const perIteration = await start(
      fake,
      key,
      "mow-pi-200",
      { ...withConnections("per-iteration", { rps: 200 }), region: "mow" },
      go,
    )
    expect([perIteration.status, perIteration.body.error.code]).toEqual([422, "region_capacity"])
    expect(perIteration.body.error.message).toContain("200 it/s with per-iteration connections")
    expect(await balanceOf(key_id)).toBe(before)
    // Тот же прогон из Fly идёт на машине 4x.
    expect((await start(fake, key, "fra-pi-200", withConnections("per-iteration", { rps: 200 }), go)).status).toBe(202)
    expect(fake.state.started.at(-1)!.guest!.cpus).toBe(4)
  })
})

// Расписание и программа (src/schedules.ts, checkProgram) проверяют лимиты машины, как createRun при запуске.
describe("расписание и программа в регионе агента", () => {
  afterEach(async () => {
    await db
      .update(runs)
      .set({ status: "stopped" })
      .where(inArray(runs.status, ["starting", "running"]))
  })
  const STOP = {
    stopConditions: { windowSeconds: 20, conditions: [{ label: "all requests", bounds: [], errorRatio: 0.05 }] },
  }
  /** Ночная программа в mow: поиск по ступеням до `top` it/s и подтверждение на 100 % предела, per-iteration. */
  const nightProgram = (top: number) => {
    const body = spec({ rps: 10, duration_s: 90, extraSpec: STOP })
    const scenario = (body.spec as any).scenarios[0]
    scenario.connections = "per-iteration"
    scenario.startRate = 10000
    scenario.stages = [
      { duration: "30s", target: 10000 },
      { duration: "30s", target: 20000 },
      { duration: "30s", target: top * 1000 },
    ]
    const step = spec({ rps: 10, duration_s: 120, extraSpec: STOP }).spec as any
    step.scenarios[0].connections = "per-iteration"
    return {
      ...body,
      region: "mow",
      start_at: new Date(Date.now() + 5 * 60_000).toISOString(),
      program: { steps: [{ kind: "confirm", ratio: 1, mix: { browse: 1 }, spec: step }] },
    }
  }
  const streaming = () => {
    const body = spec()
    const scenario = body.spec.scenarios[0]!
    scenario.businessOperation.steps = [{ ...scenario.businessOperation.steps[0]!, stream: "sse" } as never]
    return { ...body, region: "mow" }
  }

  it("ночная программа на 160 it/s per-iteration в mow: 422 region_capacity при постановке, 120 it/s — ставится", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { max_rps: 1000, credits: 500, max_duration_s: 600 })
    const go = env
    const refused = await start(fake, key, "night-160", nightProgram(160), go)
    expect([refused.status, refused.body.error?.code], JSON.stringify(refused.body)).toEqual([422, "region_capacity"])
    expect(refused.body.error.message).toContain("160 it/s with per-iteration connections")
    expect(await balanceOf(key_id)).toBe(500)
    // 120 it/s per-iteration (и 120 запросов/с) машина 2 vCPU держит: программа ставится.
    const fits = await start(fake, key, "night-go-120", nightProgram(120), go)
    expect(fits.status, JSON.stringify(fits.body)).toBe(202)
    expect(fits.body.schedule.step).toBe("search")
  })

  it("стриминговый план в mow принимается (сразу и в расписание)", async () => {
    const fake = fakeLauncher()
    // Поток без своего срока дорабатывает до 60 s (как его считает компилятор): потолок длительности с запасом.
    const { key } = await issueKey(fake, { credits: 100, max_duration_s: 120 })
    const go = env
    const later = await start(
      fake,
      key,
      "sse-later",
      { ...streaming(), start_at: new Date(Date.now() + 5 * 60_000).toISOString() },
      go,
    )
    expect(later.status, JSON.stringify(later.body)).toBe(202)
    expect(later.body.schedule).toBeDefined()
    const now = await start(fake, key, "sse-now", streaming(), go)
    expect(now.status, JSON.stringify(now.body)).toBe(202)
  })
})
