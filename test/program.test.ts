import { histogramOf } from "../shared/analysis/histogram"
import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { advanceOne, advancePrograms, checkProgram, scaleSpec } from "../src/program"
import { cancelInModel, launchDueSchedules } from "../src/schedules"
import { eq } from "drizzle-orm"
import { runs, scheduledRuns } from "../src/db"
import {
  call,
  db,
  fakeLauncher,
  issueKey,
  planOfFixture,
  scheduleRow,
  spec,
  startRun,
  summary,
  type Fake,
  storeSummary,
} from "./helpers"

// ЧЕРНОВИК программы: поиск → подтверждение на 70 % предела → soak на той же частоте.
const HARD = { maxRps: 1000, maxDurationS: 10800 }
const launch = (fake: Fake, now: number) => launchDueSchedules(env, fake, fake.prove, HARD, now)
const row = scheduleRow
const finishRun = async (runId: string | null, result: Record<string, unknown>) =>
  db
    .update(runs)
    .set({ status: "done", ...(await storeSummary(runId!, result)), finishedAt: Date.now() })
    .where(eq(runs.id, runId!))

const STOP = {
  stopConditions: { windowSeconds: 20, conditions: [{ label: "all requests", bounds: [], errorRatio: 0.05 }] },
}
const stepped = (stop = true) => {
  const body = spec({ rps: 30, duration_s: 90, ...(stop ? { extraSpec: STOP } : {}) })
  const scenario = (body.spec as any).scenarios[0]
  scenario.startRate = 10000
  scenario.stages = [
    { duration: "30s", target: 10000 },
    { duration: "30s", target: 20000 },
    { duration: "30s", target: 30000 },
  ]
  return body
}
const template = (duration_s: number) => spec({ rps: 10, duration_s, extraSpec: STOP }).spec
// Поиск 10 → 20 → 30: ступень 30 нарушила SLO (slo_stop), предел — 20. allHeld: выдержаны все три, остановки нет.
const stage = (id: string, from: number, to: number, failed = 0) => ({
  id,
  duration_s: 30,
  start_rps: from,
  target_rps: to,
  requests: ((from + to) / 2) * 30,
  business_operations: ((from + to) / 2) * 30,
  failed_rate: failed,
  latency_ms: { med: 50, p95: 80, p99: 90 },
})
const held = (top: number, allHeld = false) => ({
  ...summary,
  failed_rate: 0,
  duration_s: 90,
  stages: [stage("stage_1", 10, 10), stage("stage_2", 10, top), stage("stage_3", top, 30, allHeld ? 0 : 0.2)],
  ...(allHeld ? {} : { slo_stop: { stage_id: "stage_3", breached: ["all requests: errors 20% >= 5%"] } }),
})

describe("программа испытаний (черновик)", () => {
  it("поиск движка и ступень нужной длины в программе и её шагах — 400 program_unsupported", () => {
    const key = { allowedHosts: ["shop.example.com"], maxRps: 1000, maxDurationS: 10800 }
    const plan = planOfFixture(stepped().spec)
    const check =
      ([first, ...rest]: ReadonlyArray<{ search?: unknown; adaptiveHold?: unknown }>) =>
      () =>
        checkProgram({
          env,
          key,
          hard: HARD,
          search: { ...stepped(), spec: { ...plan, ...first } } as any,
          steps: rest.map((over) => ({
            kind: "confirm",
            ratio: 1,
            mix: { browse: 1 },
            spec: { ...plan, ...over },
          })) as any,
        })
    expect(
      check([{ search: { fromMilli: 1000, toMilli: 8000, precision: 0.1 }, adaptiveHold: { minSeconds: 20 } }]),
    ).toThrow(expect.objectContaining({ status: 400, code: "program_unsupported" }))
    expect(check([{}, { adaptiveHold: { minSeconds: 20 } }])).toThrow(
      expect.objectContaining({ status: 400, code: "program_unsupported" }),
    )
  })

  it("масштабирует шаблон: частоты, границы и in-flight пропорциональны, доли workflow сохраняются", () => {
    const scaled = scaleSpec({ spec: planOfFixture(template(60)) as any, mix: { browse: 1 } }, 14) as any
    expect(scaled.workflows[0].phases[0].startRateMilli).toBe(14000)
    expect(scaled.workflows[0].phases[0].rateMilli).toBe(14000)
    expect(scaled.workflows[0].maxInFlight).toBe(Math.ceil(40 * 1.4))
  })

  it("поиск находит предел → подтверждение на 70 % → soak на той же частоте; потом программа закончена", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const now = Date.now()
    const queued = await startRun(
      fake,
      key,
      "prog-1",
      {
        ...stepped(),
        program: {
          steps: [
            { kind: "confirm", ratio: 0.7, mix: { browse: 1 }, spec: template(120) },
            { kind: "soak", ratio: 1, mix: { browse: 1 }, spec: template(300) },
          ],
        },
      },
      now,
    )
    expect(queued.status).toBe(202)
    expect(queued.body.schedule.step).toBe("search")

    await launch(fake, now + 1_000)
    const search = await row(queued.body.schedule.id)
    await finishRun(search.runId, held(20))
    expect(await advancePrograms(env, fake.credits, now + 2_000)).toBe(1)
    const confirmId = (await row(queued.body.schedule.id)).nextId!
    const confirm = await row(confirmId)
    expect(confirm.step).toBe("confirm")
    // Шаг хранит план (задача 13b): его исполнит и движок Go.
    expect(JSON.parse(confirm.request!).spec.schema).toBe("capacitylab.load-plan/1")
    expect(JSON.parse(confirm.request!).spec.workflows[0].phases[0].startRateMilli).toBe(14000)

    await launch(fake, now + 3_000)
    await finishRun((await row(confirmId)).runId, { ...summary, failed_rate: 0 })
    expect(await advancePrograms(env, fake.credits, now + 4_000)).toBe(1)
    const soak = await row((await row(confirmId)).nextId!)
    expect(soak.step).toBe("soak")
    expect(JSON.parse(soak.request!).spec.workflows[0].phases[0].startRateMilli).toBe(14000)
    expect(soak.program).toBeNull()
    const shown = await call(fake, "GET", `/schedules/${confirmId}`, { token: key })
    expect(shown.body).toMatchObject({ step: "confirm", next_schedule_id: soak.id })
  })

  it("отмена идущего шага снимает оставшиеся: прогон останавливают отдельно, следующий шаг не ставится", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const now = Date.now()
    const queued = await startRun(
      fake,
      key,
      "prog-stop",
      {
        ...stepped(),
        program: { steps: [{ kind: "confirm", ratio: 0.7, mix: { browse: 1 }, spec: template(120) }] },
      },
      now,
    )
    await launch(fake, now + 1_000)
    const id = queued.body.schedule.id
    const cancelled = await call(fake, "POST", `/schedules/${id}/cancel`, { token: key, now: now + 1_500 })
    expect([cancelled.status, cancelled.body.error.code]).toEqual([409, "schedule_started"])
    const search = await row(id)
    expect([search.program, search.errorCode]).toEqual([null, "program_stopped"])
    // Поиск успел найти предел, но программа уже остановлена.
    await finishRun(search.runId, held(20))
    expect(await advancePrograms(env, fake.credits, now + 2_000)).toBe(0)
    expect((await row(id)).nextId).toBeNull()
  })

  it("#197: отмена между чтением шага cron и постановкой следующего снимает следующий шаг", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const now = Date.now()
    const queued = await startRun(
      fake,
      key,
      "prog-race",
      {
        ...stepped(),
        program: { steps: [{ kind: "confirm", ratio: 0.7, mix: { browse: 1 }, spec: template(120) }] },
      },
      now,
    )
    await launch(fake, now + 1_000)
    const id = queued.body.schedule.id
    await finishRun((await row(id)).runId, held(20))
    // cron прочитал строку шага (с программой), и тут пришла отмена.
    const stale = await row(id)
    expect(stale.program).not.toBeNull()
    expect((await call(fake, "POST", `/schedules/${id}/cancel`, { token: key, now: now + 1_500 })).status).toBe(409)
    expect(await advanceOne(env, fake.credits, stale, now + 2_000)).toBe(false)
    expect(
      await db
        .select({ id: scheduledRuns.id })
        .from(scheduledRuns)
        .where(eq(scheduledRuns.idempotencyKey, `program:${id}`)),
    ).toEqual([])
    expect([(await row(id)).nextId, (await row(id)).errorCode]).toEqual([null, "program_stopped"])
  })

  /** Программа, чей поиск закончился: пора ставить подтверждение. */
  async function searched(fake: Fake, key: string, name: string, now: number) {
    const queued = await startRun(
      fake,
      key,
      name,
      {
        ...stepped(),
        program: { steps: [{ kind: "confirm", ratio: 0.7, mix: { browse: 1 }, spec: template(120) }] },
      },
      now,
    )
    await launch(fake, now + 1_000)
    const id: string = queued.body.schedule.id
    await finishRun((await row(id)).runId, held(20))
    return id
  }
  const stepsOf = (id: string) =>
    db
      .select()
      .from(scheduledRuns)
      .where(eq(scheduledRuns.idempotencyKey, `program:${id}`))
  /** Модель поставила шаг, а Worker умер до записи строки. */
  const answerLost = (fake: Fake): Fake["credits"] => ({
    ...fake.credits,
    schedules: {
      ...fake.credits.schedules,
      planStep: async (input) => {
        await fake.credits.schedules.planStep(input)
        throw new Error("the answer was lost")
      },
    },
  })

  it("ответ модели о шаге потерян: следующий cron дописывает тот же шаг, один раз", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const now = Date.now()
    const id = await searched(fake, key, "prog-lost", now)
    expect(await advancePrograms(env, answerLost(fake), now + 2_000)).toBe(0)
    expect(await stepsOf(id)).toEqual([])
    expect(await advancePrograms(env, fake.credits, now + 62_000)).toBe(1)
    expect(await advancePrograms(env, fake.credits, now + 122_000)).toBe(0)
    const steps = await stepsOf(id)
    expect(steps.map((step) => step.status)).toEqual(["scheduled"])
    expect((await row(id)).nextId).toBe(steps[0]!.id)
    await launch(fake, now + 122_000)
    expect((await stepsOf(id))[0]!.status).toBe("started")
  })

  it("ответ модели о шаге потерян, и тут пришла отмена: шага нет, шаблоны стёрты", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const now = Date.now()
    const id = await searched(fake, key, "prog-lost-cancel", now)
    const stale = await row(id)
    await advancePrograms(env, answerLost(fake), now + 2_000)
    expect((await call(fake, "POST", `/schedules/${id}/cancel`, { token: key, now: now + 3_000 })).status).toBe(409)
    expect(await row(id)).toMatchObject({ program: null, nextId: null, errorCode: "program_stopped" })
    expect(await advanceOne(env, fake.credits, stale, now + 4_000)).toBe(false)
    expect(await stepsOf(id)).toEqual([])
  })

  it("шаг записан после того, как отзыв ключа прочитал строку: отменяется и он", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const now = Date.now()
    const id = await searched(fake, key, "prog-raced", now)
    const stale = await row(id)
    expect(await advancePrograms(env, fake.credits, now + 2_000)).toBe(1)
    await cancelInModel(db, fake.credits, stale, "key", now + 3_000)
    expect(await stepsOf(id)).toMatchObject([{ status: "cancelled", request: null, errorCode: "key_revoked" }])
    await launch(fake, now + 62_000)
    expect((await stepsOf(id))[0]!.runId).toBeNull()
  })

  it("строка удалена с аккаунтом, пока ставился шаг: новой строки нет", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const now = Date.now()
    const id = await searched(fake, key, "prog-deleted", now)
    const stale = await row(id)
    await db.delete(scheduledRuns).where(eq(scheduledRuns.id, id))
    expect(await advanceOne(env, fake.credits, stale, now + 2_000)).toBe(false)
    expect(await stepsOf(id)).toEqual([])
  })

  it("программа, о которой модель не знает (начал прежний Worker), закрывается и не держит cron", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const now = Date.now()
    const id = await searched(fake, key, "prog-old", now)
    const old = "sch_from_the_old_worker"
    await db.update(scheduledRuns).set({ id: old }).where(eq(scheduledRuns.id, id))
    expect(await advancePrograms(env, fake.credits, now + 2_000)).toBe(0)
    expect(await row(old)).toMatchObject({ program: null, errorCode: "program_stopped" })
  })

  it("подтверждение не выдержало (остановка по SLO) — soak не ставится, причина в расписании; без ступеней — 400", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const now = Date.now()
    const flat = await startRun(
      fake,
      key,
      "prog-flat",
      {
        ...spec({ extraSpec: STOP }),
        program: { steps: [{ kind: "confirm", ratio: 0.7, mix: { browse: 1 }, spec: template(60) }] },
      },
      now,
    )
    expect(flat.body.error.code).toBe("program_needs_search")
    const noStop = await startRun(
      fake,
      key,
      "prog-nostop",
      {
        ...stepped(false),
        program: { steps: [{ kind: "confirm", ratio: 0.7, mix: { browse: 1 }, spec: template(60) }] },
      },
      now,
    )
    expect(noStop.body.error.code).toBe("program_needs_stop_conditions")
    const queued = await startRun(
      fake,
      key,
      "prog-2",
      {
        ...stepped(),
        program: {
          steps: [
            { kind: "confirm", ratio: 0.7, mix: { browse: 1 }, spec: template(120) },
            { kind: "soak", ratio: 1, mix: { browse: 1 }, spec: template(300) },
          ],
        },
      },
      now,
    )
    await launch(fake, now + 1_000)
    await finishRun((await row(queued.body.schedule.id)).runId, held(20))
    await advancePrograms(env, fake.credits, now + 2_000)
    const confirmId = (await row(queued.body.schedule.id)).nextId!
    await launch(fake, now + 3_000)
    await finishRun((await row(confirmId)).runId, {
      ...summary,
      failed_rate: 0,
      slo_stop: { stage_id: "stage_1", breached: ["p95"] },
    })
    expect(await advancePrograms(env, fake.credits, now + 4_000)).toBe(0)
    expect(await row(confirmId)).toMatchObject({ nextId: null, program: null, errorCode: "program_stopped" })
  })

  it("поиск выдержал все ступени — предел не найден: подтверждение не ставится, причина в расписании", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const now = Date.now()
    const queued = await startRun(
      fake,
      key,
      "prog-top",
      { ...stepped(), program: { steps: [{ kind: "confirm", ratio: 0.7, mix: { browse: 1 }, spec: template(120) }] } },
      now,
    )
    await launch(fake, now + 1_000)
    await finishRun((await row(queued.body.schedule.id)).runId, held(20, true))
    expect(await advancePrograms(env, fake.credits, now + 2_000)).toBe(0)
    const search = await row(queued.body.schedule.id)
    expect(search).toMatchObject({ nextId: null, program: null, errorCode: "program_stopped" })
    expect(search.errorMessage).toContain("no limit found")
  })

  it("ступень провалила SLO без остановки прогона — предел перед ней: подтверждение от выдержанной частоты", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const now = Date.now()
    const body = stepped(false)
    ;(body.spec as any).stopConditions = {
      windowSeconds: 20,
      conditions: [{ label: "p95 < 800 ms", bounds: [{ metric: "latency", percentile: 95, maxMs: 800 }] }],
    }
    const program = { steps: [{ kind: "confirm", ratio: 0.7, mix: { browse: 1 }, spec: template(120) }] }
    const queued = await startRun(fake, key, "prog-slo", { ...body, program }, now)
    expect(queued.status).toBe(202)
    await launch(fake, now + 1_000)
    // 10 → 20 it/s за 80 мс, на 30 it/s все ответы по 900 мс: ошибок нет, итерации доставлены, SLO провален.
    const answered = (row: ReturnType<typeof stage>, ms: number) => ({
      ...row,
      latency_ms: { med: ms, p95: ms, p99: ms },
      latency_hist: histogramOf([[ms * 1000, row.requests]], 7),
    })
    await finishRun((await row(queued.body.schedule.id)).runId, {
      ...held(20, true),
      stages: [
        answered(stage("stage_1", 10, 10), 80),
        answered(stage("stage_2", 20, 20), 80),
        answered(stage("stage_3", 30, 30), 900),
      ],
    })
    expect(await advancePrograms(env, fake.credits, now + 2_000)).toBe(1)
    const confirm = await row((await row(queued.body.schedule.id)).nextId!)
    expect(JSON.parse(confirm.request!).spec.workflows[0].phases[0].startRateMilli).toBe(14000)
  })

  it("при постановке: кредиты на все шаги, лимит региона агента, программа целиком в одном окне", async () => {
    const fake = fakeLauncher()
    const now = Date.parse("2026-12-05T12:00:00Z")
    const steps = [
      { kind: "confirm", ratio: 0.7, mix: { browse: 1 }, spec: template(120) },
      { kind: "soak", ratio: 1, mix: { browse: 1 }, spec: template(2400) },
    ]
    const poor = await issueKey(fake, { label: "poor", credits: 3, max_duration_s: 3600 })
    expect(
      (await startRun(fake, poor.key, "prog-poor", { ...stepped(), program: { steps } }, now)).body.error.code,
    ).toBe("insufficient_credit")
    const { key } = await issueKey(fake, { credits: 500, max_duration_s: 3600 })
    // В mow длительность не ограничена (soak на 40 минут ставится), а нагрузка — в пределах машины агента (2 vCPU):
    // 160 итераций/с с новым соединением на каждую в неё не помещаются.
    expect(
      (await startRun(fake, key, "prog-mow", { ...stepped(), region: "mow", program: { steps } }, now)).status,
    ).toBe(202)
    const fast = stepped()
    ;(fast.spec as any).scenarios[0].connections = "per-iteration"
    ;(fast.spec as any).scenarios[0].stages[2].target = 160000
    const perIteration = (seconds: number) => {
      const step = template(seconds) as any
      step.scenarios[0].connections = "per-iteration"
      return step
    }
    const fastSteps = [{ kind: "soak", ratio: 1, mix: { browse: 1 }, spec: perIteration(600) }]
    const busyKey = await issueKey(fake, { label: "fast", credits: 500, max_rps: 1000, max_duration_s: 3600 })
    const refused = await startRun(
      fake,
      busyKey.key,
      "prog-mow-fast",
      { ...fast, region: "mow", program: { steps: fastSteps } },
      now,
    )
    expect(refused.body.error?.code, JSON.stringify(refused.body)).toBe("region_capacity")
    // Окно 01:00–01:30, а программа (поиск + подтверждение + soak на 40 минут) дольше.
    await call(fake, "PUT", "/me/windows/shop.example.com", {
      token: key,
      body: { tz: "UTC", windows: [{ days: "daily", from: "01:00", to: "01:30" }] },
      now,
    })
    const tooLong = await startRun(
      fake,
      key,
      "prog-window",
      { ...stepped(), program: { steps }, start_when_window_opens: true },
      now,
    )
    expect(tooLong.body.error.code).toBe("outside_test_window")
  })
})
