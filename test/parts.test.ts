import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { CLAIM_CLOSE_MS, FINISH_GRACE_MS, reconcile, START_DELAY_MS } from "../src/runs"
import { and, asc, eq } from "drizzle-orm"
import { finalizeParts } from "../src/parts"
import { dbOf, runParts, runs } from "../src/db"
import {
  balanceOf,
  call,
  type Fake,
  fakeLauncher,
  issueKey,
  OPERATOR,
  spec,
  startRun,
  summary,
  storeRawSummary,
} from "./helpers"
import { RunId } from "../shared/credits"

// Прогон из нескольких генераторов: доли плана, результат по частям, деньги. Протокол RunCoordinator (sync, барьер,
// бакеты) проверяет coordinator.test.ts; здесь его команды модели повторяют coordStart и coordResult, а закрытие —
// тот же finalizeParts, что зовёт координатор.
const t0 = 1_800_000_000_000
const startAt = t0 + START_DELAY_MS

const multi = (regions: Record<string, number>, opts: Parameters<typeof spec>[0] = {}) => {
  const { region: _region, ...body } = spec(opts)
  return { ...body, regions }
}

async function begin(
  fake: Fake,
  regions: Record<string, number>,
  opts: Parameters<typeof spec>[0] = {},
  keyOverrides = {},
) {
  const issued = await issueKey(fake, keyOverrides)
  const run = await startRun(fake, issued.key, `multi-${Math.random()}`, multi(regions, opts), t0)
  if (run.status !== 201 && run.status !== 202) throw new Error(JSON.stringify(run.body))
  return { ...issued, id: run.body.id as string, run, jobs: fake.state.started }
}

/** Ставка части из её строки: конец части модель принимает по ней, как от координатора. */
const rateOf = async (id: string, part: number) =>
  (await dbOf(env.DB)
    .select({ rate: runParts.creditsPerMinute })
    .from(runParts)
    .where(and(eq(runParts.runId, id), eq(runParts.part, part)))
    .get())!.rate
const job = (fake: Fake, id: string, token: string, now: number) => call(fake, "GET", `/runs/${id}/job`, { token, now })
/** Барьер координатора открыт в `at`: старт даёт модель (`StartRun`), прогон и части в D1 пишет её проекция (как RunCoordinator.maybeStart). */
const coordStart = async (fake: Fake, id: string, at: number) => {
  expect((await fake.credits.startRun({ runId: RunId.make(id), t0: at }))._tag).toBe("Started")
}
/**
 * Часть прислала сводку координатору: сводка — в строку части, конец — в модели (`EndPart`); когда прислали все живые
 * части, он закрывает прогон (submitResult → finalize).
 */
const coordResult = async (
  fake: Fake,
  id: string,
  part: number,
  now: number,
  body: unknown = summary,
  exitCode = 0,
) => {
  await dbOf(env.DB)
    .update(runParts)
    .set({ ...(await storeRawSummary(id, JSON.stringify(body))), exitCode })
    .where(and(eq(runParts.runId, id), eq(runParts.part, part), eq(runParts.status, "running")))
    .run()
  const ended = await fake.credits.endPart({
    runId: RunId.make(id),
    part,
    rate: await rateOf(id, part),
    outcome: "done",
    at: now,
  })
  if (ended._tag === "Ended" && ended.remaining === 0) await finalizeParts(env, fake.launcher, fake.credits, id, now)
}
const partsOf = async (id: string) =>
  dbOf(env.DB)
    .select({ region: runParts.region, status: runParts.status, segment: runParts.segment, price: runParts.price })
    .from(runParts)
    .where(eq(runParts.runId, id))
    .orderBy(asc(runParts.part))

describe("прогон из нескольких регионов", () => {
  it("две машины получают свои доли, прогон закрывается склеенной сводкой", async () => {
    const fake = fakeLauncher()
    const { key, key_id, id, run, jobs } = await begin(fake, { fra: 3, iad: 2 })
    expect(jobs.map((j) => j.region)).toEqual(["fra", "iad"])
    expect(new Set(jobs.map((j) => j.runToken)).size).toBe(2)
    expect(run.body).toMatchObject({
      price: 2,
      target: { region: "fra:3,iad:2", start_at: new Date(startAt).toISOString() },
    })
    expect(await balanceOf(key_id)).toBe(8)

    const first = await job(fake, id, jobs[0]!.runToken, t0 + 10_000)
    expect(first.body).toMatchObject({
      coordinator: true,
      part: 0,
      plan: { executionSegment: "0:3/5", executionSegmentSequence: "0,3/5,1" },
    })
    const second = await job(fake, id, jobs[1]!.runToken, t0 + 15_000)
    expect(second.body.plan).toMatchObject({ executionSegment: "3/5:1", executionSegmentSequence: "0,3/5,1" })
    // Задание части выдаётся один раз.
    expect((await job(fake, id, jobs[1]!.runToken, t0 + 16_000)).status).toBe(410)
    // Путь /go удалён.
    expect((await call(fake, "GET", `/runs/${id}/go`, { token: jobs[0]!.runToken, now: startAt })).status).toBe(404)

    await coordStart(fake, id, startAt)
    await coordResult(fake, id, 0, startAt + 31_000)
    expect((await call(fake, "GET", `/runs/${id}`, { token: key })).body.status).toBe("running")
    await coordResult(fake, id, 1, startAt + 32_000)

    const done = await call(fake, "GET", `/runs/${id}`, { token: key })
    expect(done.body).toMatchObject({ status: "done", summary: { requests: 1200 }, refunded: 0 })
    expect(done.body.summary.regions.map((r: any) => r.region)).toEqual(["fra", "iad"])
    expect(fake.state.destroyed).toContain(id)
    expect(fake.state.destroyedOptions.find((entry) => entry.runId === id)?.options?.machineIds?.toSorted()).toEqual([
      "m-1",
      "m-2",
    ])
    expect(await balanceOf(key_id)).toBe(8)
    const report = await call(fake, "GET", `/reports/${id}`, { token: key })
    expect(report.status).toBe(200)
    expect(report.body).toContain("<h2>Regions</h2>")
    expect(report.body).toContain("in 2 regions with a shared start")
  })

  it("опоздавшая к приёму машина в прогон не входит; без старта сверка возвращает всё", async () => {
    const fake = fakeLauncher()
    const { key, key_id, id, jobs } = await begin(fake, { fra: 1, iad: 1 })
    await job(fake, id, jobs[0]!.runToken, t0 + 10_000)
    expect((await job(fake, id, jobs[1]!.runToken, startAt - CLAIM_CLOSE_MS + 1)).status).toBe(410)
    await reconcile(env, fake.launcher, fake.credits, t0 + 121_000)
    const closed = await call(fake, "GET", `/runs/${id}`, { token: key })
    expect(closed.body).toMatchObject({ status: "failed", error: "generator_did_not_start", refunded: 2 })
    expect(await balanceOf(key_id)).toBe(10)
    expect(fake.state.destroyedOptions.find((entry) => entry.runId === id)?.options?.machineIds?.toSorted()).toEqual([
      "m-1",
      "m-2",
    ])
  })

  it("остановка клиентом платит минуты каждой части до остановки", async () => {
    const fake = fakeLauncher()
    const { key, key_id, id, jobs } = await begin(
      fake,
      { fra: 1, iad: 1 },
      { duration_s: 150 },
      { max_duration_s: 180 },
    )
    for (const j of jobs) await job(fake, id, j.runToken, t0 + 10_000)
    await coordStart(fake, id, startAt)
    // Первый stop просит части остановиться с результатом; сводок нет — повторный через 25 с останавливает сразу.
    expect((await call(fake, "POST", `/runs/${id}/stop`, { token: key, now: startAt + 45_000 })).body.status).toBe(
      "stopping",
    )
    const stopped = await call(fake, "POST", `/runs/${id}/stop`, { token: key, now: startAt + 70_000 })
    expect(stopped.body).toMatchObject({ status: "stopped", refunded: 2 })
    expect(await balanceOf(key_id)).toBe(6)
    // Части закрываются вместе с прогоном тем же моментом.
    expect(await partsOf(id)).toMatchObject([{ status: "lost" }, { status: "lost" }])
  })

  it("часть не прислала результат — сверка закрывает прогон остальными, оператор получает обращение", async () => {
    const fake = fakeLauncher()
    const { key, key_id, id, jobs } = await begin(fake, { fra: 1, iad: 1 })
    for (const j of jobs) await job(fake, id, j.runToken, t0 + 10_000)
    await coordStart(fake, id, startAt)
    await coordResult(fake, id, 0, startAt + 31_000)
    await reconcile(env, fake.launcher, fake.credits, startAt + 30_000 + FINISH_GRACE_MS)
    const done = await call(fake, "GET", `/runs/${id}`, { token: key })
    expect(done.body).toMatchObject({ status: "done", summary: { requests: 600 } })
    expect(await partsOf(id)).toMatchObject([{ status: "done" }, { status: "lost" }])
    const inbox = await call(fake, "GET", "/admin/feedback", { token: OPERATOR })
    const mine = inbox.body.feedback.filter((f: any) => f.run_id === id)
    expect(mine).toHaveLength(1)
    expect(mine[0].message).toContain("iad")
    // Потерянная часть оплачена до закрытия прогона: обе по минуте… и ещё минуты ожидания у потерянной.
    expect(done.body.price - done.body.refunded).toBe(2)
    expect(await balanceOf(key_id)).toBe(8)
  })

  it("потерянная часть платит до потери, остальные — до своей сводки", async () => {
    const fake = fakeLauncher()
    const { key, id, jobs } = await begin(fake, { fra: 1, iad: 1 }, { duration_s: 150 }, { max_duration_s: 180 })
    for (const j of jobs) await job(fake, id, j.runToken, t0 + 10_000)
    await coordStart(fake, id, startAt)
    // Координатор не слышит iad: часть потеряна через 30 с от старта (heartbeat), fra идёт до конца.
    await fake.credits.endPart({
      runId: RunId.make(id),
      part: 1,
      rate: await rateOf(id, 1),
      outcome: "lost",
      at: startAt + 30_000,
    })
    await coordResult(fake, id, 0, startAt + 150_000)
    const done = await call(fake, "GET", `/runs/${id}`, { token: key })
    expect(done.body.status).toBe("done")
    // fra — три минуты, iad — одна до потери.
    expect([done.body.price, done.body.price - done.body.refunded]).toEqual([6, 4])
    expect(await partsOf(id)).toMatchObject([{ status: "done" }, { status: "lost" }])
  })

  it("сдавшая часть платит до своего конца, остальные — до своих", async () => {
    const fake = fakeLauncher()
    const { key, key_id, id, jobs } = await begin(
      fake,
      { fra: 1, iad: 1 },
      { duration_s: 150 },
      { max_duration_s: 180 },
    )
    for (const j of jobs) await job(fake, id, j.runToken, t0 + 10_000)
    await coordStart(fake, id, startAt)
    // fra сдала сводку через 30 с от старта и больше не платит; iad идёт до конца плана.
    await coordResult(fake, id, 0, startAt + 30_000)
    expect((await call(fake, "GET", `/runs/${id}`, { token: key })).body.status).toBe("running")
    await coordResult(fake, id, 1, startAt + 150_000)
    const done = await call(fake, "GET", `/runs/${id}`, { token: key })
    expect(done.body.status).toBe("done")
    // fra — одна минута, iad — три.
    expect([done.body.price, done.body.price - done.body.refunded]).toEqual([6, 4])
    expect(await balanceOf(key_id)).toBe(6)
    expect(await partsOf(id)).toMatchObject([{ status: "done" }, { status: "done" }])
  })

  it("ни одной сводки — сверка списывает с каждой части по её ставке", async () => {
    const fake = fakeLauncher()
    const { key, key_id, id, jobs } = await begin(
      fake,
      { fra: 1, iad: 1 },
      { duration_s: 150 },
      { max_duration_s: 180 },
    )
    for (const j of jobs) await job(fake, id, j.runToken, t0 + 10_000)
    await coordStart(fake, id, startAt)
    await reconcile(env, fake.launcher, fake.credits, startAt + 150_000 + FINISH_GRACE_MS)
    expect((await call(fake, "GET", `/runs/${id}`, { token: key })).body).toMatchObject({
      status: "failed",
      error: "no_result",
      refunded: 0,
    })
    expect(await balanceOf(key_id)).toBe(4)
  })

  it("остановка до общего старта возвращает всё; после неё машинам отказ", async () => {
    const fake = fakeLauncher()
    const { key, key_id, id, jobs } = await begin(fake, { fra: 1, iad: 1 })
    await job(fake, id, jobs[0]!.runToken, t0 + 10_000)
    const stopped = await call(fake, "POST", `/runs/${id}/stop`, { token: key, now: t0 + 20_000 })
    expect(stopped.body).toMatchObject({ status: "stopped", refunded: 2 })
    expect(await balanceOf(key_id)).toBe(10)
    expect((await job(fake, id, jobs[1]!.runToken, t0 + 21_000)).status).toBe(410)
  })

  it("region вместе с regions — отказ; закрытая модель делится; прогон на одной машине — одна часть", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, max_concurrent_runs: 5 })
    const both = await startRun(fake, key, "both", { ...spec(), regions: { fra: 1, iad: 1 } }, t0)
    expect([both.status, both.body.error.code]).toEqual([400, "invalid_request"])
    const single = await startRun(fake, key, "single", spec(), t0)
    const token = fake.state.started[0]!.runToken
    expect(await partsOf(single.body.id)).toMatchObject([
      { region: "fra", status: "starting", segment: "0:1", price: single.body.price },
    ])
    // Машина одной части стартует сразу по claim: задание без доли плана и без координатора.
    const claimed = await job(fake, single.body.id, token, t0 + 2_000)
    expect(claimed.status).toBe(200)
    expect(claimed.body.coordinator).toBeUndefined()
    expect(claimed.body.plan.executionSegment).toBeUndefined()
    expect(await partsOf(single.body.id)).toMatchObject([{ status: "running" }])
    const row = await dbOf(env.DB)
      .select({ status: runs.status, claimed_at: runs.claimedAt, job_payload: runs.jobPayload })
      .from(runs)
      .where(eq(runs.id, single.body.id))
      .get()
    expect(row).toEqual({ status: "running", claimed_at: t0 + 2_000, job_payload: null })
    const closed = await startRun(
      fake,
      key,
      "closed",
      { ...multi({ fra: 1, iad: 1 }, { closed: { users: 5, maxRateMilli: 5000 } }), allow_overlap: true },
      t0,
    )
    expect(closed.status, JSON.stringify(closed.body)).toBe(202)
    expect(fake.state.started).toHaveLength(3)
  })

  it("rate-поиск и --adaptive-hold из нескольких регионов принимаются; поиск комнат отклоняется", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { max_duration_s: 1800, credits: 50 })
    const adaptiveHold = { minSeconds: 20 }
    const search = { fromMilli: 10_000, toMilli: 20_000, precision: 0.1 }
    const stopConditions = {
      windowSeconds: 10,
      conditions: [{ label: "p95<500ms", bounds: [{ metric: "latency", percentile: 95, maxMs: 500 }] }],
    }
    for (const [name, extra] of [
      ["search", { adaptiveHold, search, stopConditions }],
      ["hold", { adaptiveHold }],
    ] as const) {
      const body = multi({ fra: 3, iad: 2 })
      const run = await startRun(
        fake,
        key,
        name,
        { ...body, allow_overlap: true, spec: { ...body.spec, ...extra } },
        t0,
      )
      expect([run.status, run.body.error?.code], name).toEqual([202, undefined])
    }
    expect(fake.state.started).toHaveLength(4)
    const rooms = multi({ fra: 3, iad: 2 })
    const refused = await startRun(
      fake,
      key,
      "rooms",
      { ...rooms, spec: { ...rooms.spec, adaptiveHold, search: { ...search, unit: "rooms" }, stopConditions } },
      t0,
    )
    expect([refused.status, refused.body.error?.code]).toEqual([400, "regions_unsupported"])
    expect(fake.state.started).toHaveLength(4)
    expect(await balanceOf(key_id)).toBeLessThan(50)
  })

  it("прогон с allow_overlap из нескольких регионов не сравнивается автоматически с прошлым", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { max_rps: 100, credits: 50 })
    const finish = async (id: string, jobs: typeof fake.state.started, created: number) => {
      for (const j of jobs) expect((await job(fake, id, j.runToken, created + 10_000)).status).toBe(200)
      await coordStart(fake, id, created + START_DELAY_MS)
      for (const index of jobs.keys()) await coordResult(fake, id, index, created + START_DELAY_MS + 31_000 + index)
    }
    // Чистый прошлый прогон того же ключа на тот же хост из тех же регионов.
    const clean = await startRun(fake, key, "ov-multi-clean", multi({ fra: 1, iad: 1 }, { rps: 10 }), t0)
    await finish(clean.body.id, fake.state.started.slice(0, 2), t0)
    // Идёт обычный прогон на тот же хост, следом многорегионный с allow_overlap.
    const t1 = t0 + 600_000
    expect((await startRun(fake, key, "ov-multi-busy", spec({ rps: 10 }), t1)).status).toBe(202)
    const overlapped = await startRun(
      fake,
      key,
      "ov-multi",
      { ...multi({ fra: 1, iad: 1 }, { rps: 10 }), allow_overlap: true },
      t1 + 1_000,
    )
    expect(overlapped.body.target.overlapped).toBe(true)
    await finish(overlapped.body.id, fake.state.started.slice(3, 5), t1 + 1_000)
    const done = await call(fake, "GET", `/runs/${overlapped.body.id}`, { token: key })
    expect(done.body.status).toBe("done")
    expect(done.body.summary.previous).toBeUndefined()
  })

  it.each([
    ["fail", { last_pass: 20, first_fail: 40, end: "stopped" }],
    ["not_delivered", { last_pass: 20, end: "not_delivered" }],
  ])("машина ведущей пропала посреди поиска: итог — из закрытых ступеней хода (%s)", async (outcome, found) => {
    const fake = fakeLauncher()
    const search = { fromMilli: 10_000, toMilli: 80_000, precision: 0.5 }
    const { key, id, jobs } = await begin(
      fake,
      { fra: 1, iad: 1 },
      { rps: 10, duration_s: 20, extraSpec: { search, adaptiveHold: { minSeconds: 20 } } },
      { max_duration_s: 900, max_rps: 100, credits: 1000 },
    )
    for (const { runToken } of jobs) await job(fake, id, runToken, t0 + 10_000)
    await coordStart(fake, id, startAt)
    await coordResult(fake, id, 1, startAt + 90_000)
    const closed = (stage: string, rps: number, outcome: string) => ({
      id: stage,
      start_s: 0,
      duration_s: 20,
      rps,
      requests: 200,
      failed: 0,
      p95_ms: 10,
      end: outcome,
      decision: { stage, start_s: 0, rps, outcome },
    })
    const stages = [closed("s1", 10, "pass"), closed("s2", 20, "pass"), closed("s3", 40, outcome)]
    await finalizeParts(env, fake.launcher, fake.credits, id, startAt + 100_000, { stages })
    const done = await call(fake, "GET", `/runs/${id}`, { token: key })
    expect(done.body.summary.search).toEqual({
      from: 10,
      to: 80,
      precision: 0.5,
      ...found,
      decisions: stages.map(({ decision }) => decision),
    })
  })
})
