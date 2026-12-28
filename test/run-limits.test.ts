import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { advancePrograms } from "../src/program"
import { launchDueSchedules } from "../src/schedules"
import { eq } from "drizzle-orm"
import { runs } from "../src/db"
import {
  balanceOf,
  call,
  db,
  fakeLauncher,
  issueKey,
  OPERATOR,
  runRow,
  scheduleRow,
  spec,
  startRun,
  summary,
  type Fake,
  storeSummary,
} from "./helpers"

// Пределы прогона у ключа (shared/run-limits.ts) и большой spec в R2 (src/spec-store.ts).
const HARD = { maxRps: 1000, maxDurationS: 10800 }
const launch = (fake: Fake, now: number) => launchDueSchedules(env, fake, fake.prove, HARD, now)
const limits = (fake: Fake, keyId: string, body: Record<string, unknown>) =>
  call(fake, "POST", `/admin/keys/${keyId}/limits`, { token: OPERATOR, body })
const jobPayload = async (runId: string) => (await runRow(runId))?.jobPayload ?? null
/** Токен машины прогона: cron мог запустить и расписания других тестов этого файла. */
const tokenOf = (fake: Fake, runId: string) => fake.state.started.find((job) => job.runId === runId)!.runToken

/** Прогон с `count` сценариями: копии одного workflow под разными id, по 1 итерации/с. */
function withWorkflows(count: number) {
  const body = spec()
  const [scenario] = (body.spec as any).scenarios
  ;(body.spec as any).scenarios = Array.from({ length: count }, (_, n) => ({
    ...scenario,
    // 1 итерация/с на workflow: 40 workflow укладываются в max_rps ключа.
    startRate: 1000,
    stages: [{ duration: "30s", target: 1000 }],
    preAllocatedVUs: 1,
    maxVUs: 2,
    id: `w${n}`,
    businessOperation: { ...scenario.businessOperation, id: `w${n}`, name: `Workflow ${n}` },
  }))
  return body
}

/** Таблица данных примерно на `bytes` байт JSON. */
const rows = (bytes: number) =>
  Array.from({ length: Math.ceil(bytes / 120) }, (_, n) => ({ email: `user${n}@example.com`, note: "x".repeat(90) }))
const STOP = {
  stopConditions: { windowSeconds: 20, conditions: [{ label: "all requests", bounds: [], errorRatio: 0.05 }] },
}

describe("пределы прогона у ключа", () => {
  it("ключ по умолчанию: 32 workflow, 16 секретов, 2 MiB; /me их показывает", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const me = await call(fake, "GET", "/me", { token: key })
    expect(me.body).toMatchObject({ max_request_bytes: 2_097_152, max_workflows: 32, max_secrets: 16, max_machines: 8 })

    const many = await startRun(fake, key, "w40", withWorkflows(40))
    expect([many.status, many.body.error.code]).toEqual([422, "workflows_over_limit"])
    expect(many.body.error).toMatchObject({ max_workflows: 32 })
    expect(many.body.error.message).toContain("support@capacitylab.dev")
    expect(many.body.error.message).toContain('capacitylab-load feedback "raise max_workflows to N: why"')
    expect(await balanceOf(key_id)).toBe(10)
    expect(fake.state.started).toHaveLength(0)
    expect((await startRun(fake, key, "w32", withWorkflows(32))).status).toBe(202)
  })

  it("секреты сверх предела ключа: 422 secrets_over_limit до списания", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const slots = Array.from({ length: 17 }, (_, n) => `CAPACITYLAB_SECRET_${n}`)
    const body = spec({ requiredSecretEnv: slots, secrets: Object.fromEntries(slots.map((slot) => [slot, "v"])) })
    const refused = await startRun(fake, key, "s17", body)
    expect([refused.status, refused.body.error.code]).toEqual([422, "secrets_over_limit"])
    expect(await balanceOf(key_id)).toBe(10)
    expect((await limits(fake, key_id, { max_secrets: 20 })).body).toMatchObject({ max_secrets: 20 })
    expect((await startRun(fake, key, "s17-raised", body)).status).toBe(202)
  })

  it("оператор поднимает пределы одному ключу; выше потолка — 400, у другого ключа прежние", async () => {
    const fake = fakeLauncher()
    const raised = await issueKey(fake)
    const plain = await issueKey(fake)
    const updated = await limits(fake, raised.key_id, { max_workflows: 50, max_request_bytes: 8_388_608 })
    expect(updated.status).toBe(200)
    expect(updated.body).toMatchObject({ max_workflows: 50, max_request_bytes: 8_388_608, max_secrets: 16 })
    expect((await limits(fake, raised.key_id, { max_workflows: 51 })).status).toBe(400)
    expect((await limits(fake, raised.key_id, { max_machines: 50 })).body.max_machines).toBe(50)
    expect((await limits(fake, raised.key_id, { max_machines: 51 })).status).toBe(400)
    expect((await limits(fake, raised.key_id, { max_request_bytes: 8_388_609 })).status).toBe(400)
    expect((await call(fake, "GET", "/me", { token: raised.key })).body.max_workflows).toBe(50)

    expect((await startRun(fake, raised.key, "w40", withWorkflows(40))).status).toBe(202)
    const other = await startRun(fake, plain.key, "w40", withWorkflows(40))
    expect(other.body.error.code).toBe("workflows_over_limit")
  })

  it("тело больше предела ключа: 413 с пределом и подсказкой, ничего не списано", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const refused = await startRun(fake, key, "big", spec({ extraSpec: { data: { users: rows(3_000_000) } } }))
    expect([refused.status, refused.body.error.code]).toEqual([413, "body_too_large"])
    expect(refused.body.error).toMatchObject({ max_bytes: 2_097_152 })
    expect(refused.body.error.message).toContain("max_request_bytes")
    expect(await balanceOf(key_id)).toBe(10)
  })
})

describe("большой spec в R2", () => {
  it("spec на 3 МБ: в D1 ссылка, генератор получает данные один раз", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    await limits(fake, key_id, { max_request_bytes: 8_388_608 })
    const users = rows(3_000_000)
    const t0 = Date.now()
    const run = await startRun(fake, key, "big", spec({ extraSpec: { data: { users } } }), t0)
    expect(run.status).toBe(202)
    const stored = await jobPayload(run.body.id)
    expect(stored!.length).toBeLessThan(10_000)
    const ref = JSON.parse(stored!).plan.$r2 as string
    expect(ref).toMatch(/^specs\/[0-9a-f]{64}\.json$/)
    expect(await env.REPORTS.head(ref)).not.toBeNull()

    const token = fake.state.started[0]!.runToken
    const job = await call(fake, "GET", `/runs/${run.body.id}/job`, { token, now: t0 + 1_000 })
    expect(job.status).toBe(200)
    expect(job.body.plan.data.users).toHaveLength(users.length)
    expect(job.body.plan.targets).toEqual({ target: "https://shop.example.com" })
    expect(await jobPayload(run.body.id)).toBeNull()
    expect((await call(fake, "GET", `/runs/${run.body.id}/job`, { token, now: t0 + 2_000 })).status).toBe(410)
  })

  it("малый spec остаётся в D1, как прежде", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "small", spec({ extraSpec: { data: { users: rows(10_000) } } }))
    expect(JSON.parse((await jobPayload(run.body.id))!).plan.data.users.length).toBeGreaterThan(0)
  })

  it("нет объекта в R2: 503, прогон ждёт в starting, задание не потеряно", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    await limits(fake, key_id, { max_request_bytes: 8_388_608 })
    const t0 = Date.now()
    const run = await startRun(fake, key, "lost", spec({ extraSpec: { data: { users: rows(1_500_000) } } }), t0)
    const ref = JSON.parse((await jobPayload(run.body.id))!).plan.$r2 as string
    const object = await env.REPORTS.get(ref)
    const text = await object!.text()
    await env.REPORTS.delete(ref)
    const token = fake.state.started[0]!.runToken
    const missing = await call(fake, "GET", `/runs/${run.body.id}/job`, { token, now: t0 + 1_000 })
    expect([missing.status, missing.body.error.code]).toEqual([503, "spec_unavailable"])
    expect((await call(fake, "GET", `/runs/${run.body.id}`, { token: key })).body.status).toBe("starting")
    await env.REPORTS.put(ref, text)
    expect((await call(fake, "GET", `/runs/${run.body.id}/job`, { token, now: t0 + 2_000 })).status).toBe(200)
  })

  it("программа из трёх spec меньше 1 МБ: строка расписания всё равно держит их в R2", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    await limits(fake, key_id, { max_request_bytes: 8_388_608 })
    const data = { users: rows(700_000) }
    const search = spec({ rps: 30, duration_s: 90, extraSpec: { ...STOP, data } })
    const scenario = (search.spec as any).scenarios[0]
    scenario.startRate = 10000
    scenario.stages = [
      { duration: "30s", target: 10000 },
      { duration: "30s", target: 20000 },
      { duration: "30s", target: 30000 },
    ]
    const template = (seconds: number) => spec({ rps: 10, duration_s: seconds, extraSpec: { ...STOP, data } }).spec
    const queued = await startRun(fake, key, "prog-mid", {
      ...search,
      program: {
        steps: [
          { kind: "confirm", ratio: 0.7, mix: { browse: 1 }, spec: template(120) },
          { kind: "soak", ratio: 1, mix: { browse: 1 }, spec: template(300) },
        ],
      },
    })
    expect(queued.status).toBe(202)
    const row = await scheduleRow(queued.body.schedule.id)
    expect(row.request!.length + row.program!.length).toBeLessThan(10_000)
  })

  it("отложенный прогон и шаги программы хранят большой spec в R2 и запускаются с ним", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    await limits(fake, key_id, { max_request_bytes: 8_388_608 })
    const data = { users: rows(1_500_000) }
    const search = spec({ rps: 30, duration_s: 90, extraSpec: { ...STOP, data } })
    const scenario = (search.spec as any).scenarios[0]
    scenario.startRate = 10000
    scenario.stages = [
      { duration: "30s", target: 10000 },
      { duration: "30s", target: 20000 },
      { duration: "30s", target: 30000 },
    ]
    const template = spec({ rps: 10, duration_s: 120, extraSpec: { ...STOP, data } }).spec
    const now = Date.now()
    const queued = await startRun(
      fake,
      key,
      "prog-big",
      {
        ...search,
        program: { steps: [{ kind: "confirm", ratio: 0.7, mix: { browse: 1 }, spec: template }] },
      },
      now,
    )
    expect(queued.status).toBe(202)
    const first = await scheduleRow(queued.body.schedule.id)
    expect(JSON.parse(first.request!).spec.$r2).toMatch(/^specs\//)
    expect(JSON.parse(first.program!).steps[0].spec.$r2).toMatch(/^specs\//)

    await launch(fake, now + 1_000)
    const searchRunId = (await scheduleRow(queued.body.schedule.id)).runId!
    expect(searchRunId).toBeTruthy()
    const searchJob = await call(fake, "GET", `/runs/${searchRunId}/job`, {
      token: tokenOf(fake, searchRunId),
      now: now + 1_500,
    })
    expect(searchJob.body.plan.data.users).toHaveLength(data.users.length)

    const stage = (id: string, from: number, to: number, failed = 0) => ({
      id,
      duration_s: 30,
      start_rps: from,
      target_rps: to,
      requests: 900,
      business_operations: 900,
      failed_rate: failed,
      latency_ms: { med: 50, p95: 80, p99: 90 },
    })
    await db
      .update(runs)
      .set({
        status: "done",
        ...(await storeSummary(searchRunId, {
          ...summary,
          failed_rate: 0,
          duration_s: 90,
          stages: [stage("stage_1", 10, 10), stage("stage_2", 10, 20), stage("stage_3", 20, 30, 0.2)],
          slo_stop: { stage_id: "stage_3", breached: ["all requests: errors 20% >= 5%"] },
        })),
        finishedAt: Date.now(),
      })
      .where(eq(runs.id, searchRunId))
    expect(await advancePrograms(env, fake.credits, now + 2_000)).toBe(1)
    const confirm = await scheduleRow((await scheduleRow(queued.body.schedule.id)).nextId!)
    expect(JSON.parse(confirm.request!).spec.$r2).toMatch(/^specs\//)
    await launch(fake, now + 3_000)
    const confirmRunId = (await scheduleRow(confirm.id)).runId!
    const confirmJob = await call(fake, "GET", `/runs/${confirmRunId}/job`, {
      token: tokenOf(fake, confirmRunId),
      now: now + 3_500,
    })
    expect(confirmJob.body.plan.data.users).toHaveLength(data.users.length)
    expect(confirmJob.body.plan.workflows[0].phases[0].startRateMilli).toBe(14000)
  })
})
