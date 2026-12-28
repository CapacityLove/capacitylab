import { env } from "cloudflare:workers"
import { afterEach, describe, expect, it } from "vitest"
import { agentLauncher, agentTokenFor, routedLauncher } from "../src/agent"
import { STOP_RESULT_MS } from "../src/runs"
import { eq, inArray, sql } from "drizzle-orm"
import { agentJobs, runs } from "../src/db"
import { call, db, fakeLauncher, issueKey, spec, startRun, type Fake } from "./helpers"

const jobRow = (id: string) =>
  db
    .select({ status: agentJobs.status, runToken: agentJobs.runToken })
    .from(agentJobs)
    .where(eq(agentJobs.id, id))
    .get()

// Регион без Fly: часть ждёт в agent_jobs, агент забирает её через POST /agent/poll.
// Токен агента региона mow, выведенный из общего AGENT_TOKEN (вне тестов он только у Worker и оператора).
const AGENT = await agentTokenFor("test-agent-token", "mow")

// Ожидание подтверждения остановки в тестах — короткими шагами, срок тот же (15 с по часам).
function withAgent(now: () => number = Date.now): Fake {
  const fake = fakeLauncher()
  const quick = (ms: number) => scheduler.wait(Math.min(ms, 20))
  return { ...fake, launcher: routedLauncher(fake.launcher, agentLauncher(env.DB, { now, wait: quick }), ["mow"]) }
}

const poll = (fake: Fake, body: Record<string, unknown>, token = AGENT) =>
  call(fake, "POST", "/agent/poll", { token, body: { agent_id: "mow-1", region: "mow", free: 0, ...body } })

describe("регион агента (mow)", () => {
  // Одна машина на регион: прогон, оставленный тестом идущим, занял бы mow для следующего.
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

  it("прогон не создаёт машину Fly, агент забирает задание один раз, токен прогона стирается из базы", async () => {
    const fake = withAgent()
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "agent-1", { ...spec(), region: "mow" })
    expect(run.status).toBe(202)
    expect(fake.state.started).toHaveLength(0)

    const first = await poll(fake, { free: 1 })
    expect(first.status).toBe(200)
    expect(first.body.start).toHaveLength(1)
    const job = first.body.start[0]
    expect(job.env.JOB_URL).toBe(`https://edge.test/runs/${run.body.id}/job`)
    expect(Number(job.env.MAX_SECONDS)).toBeGreaterThan(0)
    expect(job.bundle).toBe(env.FLY_IMAGE.split(":").at(-1))
    expect(job.bundle_sha256).toBe(env.AGENT_BUNDLE_SHA256)
    expect(await jobRow(job.id)).toEqual({ status: "running", runToken: null })
    expect((await poll(fake, { free: 1 })).body.start).toHaveLength(0)

    // Токен из задания агента — настоящий токен прогона: генератор забирает им задание.
    const granted = await call(fake, "GET", `/runs/${run.body.id}/job`, { token: job.env.RUN_TOKEN })
    expect(granted.status).toBe(200)

    // Первый stop просит генератор остановиться с результатом; без сводки за STOP_RESULT_MS повторный stop
    // останавливает сразу и ждёт, пока агент остановит генератор и подтвердит это (finished).
    expect((await poll(fake, { running: [job.id] })).body.stop).toEqual([])
    const asked = await call(fake, "POST", `/runs/${run.body.id}/stop`, { token: key })
    expect([asked.status, asked.body.status]).toEqual([200, "stopping"])
    const stopping = call(fake, "POST", `/runs/${run.body.id}/stop`, { token: key, now: Date.now() + STOP_RESULT_MS })
    let stop: string[] = []
    for (let i = 0; i < 50 && stop.length === 0; i++) stop = (await poll(fake, { running: [job.id] })).body.stop
    expect(stop).toEqual([job.id])
    await poll(fake, { finished: [job.id] })
    expect((await stopping).status).toBe(200)
    expect((await jobRow(job.id))?.status).toBe("finished")
  })

  it("агент скачивает архив генератора под тегом образа; без архива — 404, без токена — 401", async () => {
    const fake = withAgent()
    await env.REPORTS.put("agent-bundles/v7.tgz", "bundle-bytes")
    const got = await call(fake, "GET", "/agent/bundle/v7", { token: AGENT })
    expect([got.status, got.headers.get("content-type")]).toEqual([200, "application/gzip"])
    expect((await call(fake, "GET", "/agent/bundle/v8", { token: AGENT })).body.error.code).toBe("bundle_not_found")
    expect((await call(fake, "GET", "/agent/bundle/v7")).status).toBe(401)
    expect((await call(fake, "GET", "/agent/bundle/..%2Freports", { token: AGENT })).status).toBe(404)
  })

  it("остановка без подтверждения агента не закрывает прогон: 502 stop_unconfirmed, возврата нет", async () => {
    let clock = Date.now()
    const fake = withAgent(() => (clock += 2_000))
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "agent-silent", { ...spec(), region: "mow" })
    const job = (await poll(fake, { free: 1 })).body.start[0]
    await call(fake, "GET", `/runs/${run.body.id}/job`, { token: job.env.RUN_TOKEN })
    await call(fake, "POST", `/runs/${run.body.id}/stop`, { token: key })
    const stopped = await call(fake, "POST", `/runs/${run.body.id}/stop`, {
      token: key,
      now: Date.now() + STOP_RESULT_MS,
    })
    expect([stopped.status, stopped.body.error.code]).toEqual([502, "stop_unconfirmed"])
    // Прогон не закрыт: он всё ещё ждёт остановки.
    expect((await call(fake, "GET", `/runs/${run.body.id}`, { token: key })).body.status).toBe("stopping")
  })

  it("выданное задание, которое агент больше не называет идущим, закрывается само (агент перезапускали)", async () => {
    const fake = withAgent()
    const { key } = await issueKey(fake)
    await startRun(fake, key, "agent-lost", { ...spec(), region: "mow" })
    const job = (await poll(fake, { free: 1 })).body.start[0]
    await call(fake, "POST", "/agent/poll", {
      token: AGENT,
      now: Date.now() + 60_000,
      body: { agent_id: "mow-1", region: "mow", free: 0, running: [] },
    })
    expect((await jobRow(job.id))?.status).toBe("finished")
  })

  it("занятый регион агента — 409 region_busy, ключ со static_egress — 422 region_unsupported, оба без списания", async () => {
    const fake = withAgent()
    const { key } = await issueKey(fake, { credits: 20 })
    const other = await issueKey(fake, { label: "other", credits: 20 })
    expect((await startRun(fake, key, "busy-1", { ...spec(), region: "mow" })).status).toBe(202)
    const busy = await startRun(fake, other.key, "busy-2", { ...spec(), region: "mow" })
    expect([busy.status, busy.body.error.code]).toEqual([409, "region_busy"])
    const staticKey = await issueKey(fake, { label: "static", static_egress: true, credits: 20 })
    const refused = await startRun(fake, staticKey.key, "static-mow", { ...spec(), region: "mow" })
    expect([refused.status, refused.body.error.code]).toEqual([422, "region_unsupported"])
    expect((await call(fake, "GET", "/me", { token: other.key })).body.balance).toBe(20)
    expect((await call(fake, "GET", "/me", { token: staticKey.key })).body.balance).toBe(20)
  })

  it("в регионе агента длительность не ограничена 30 минутами, а минута стоит 1 кредит", async () => {
    const fake = withAgent()
    const { key, key_id } = await issueKey(fake, { credits: 100, max_duration_s: 7200 })
    // Час на 50 итерациях/с: минута машины агента стоит 1 кредит — 60 кредитов.
    const long = await startRun(fake, key, "agent-long", { ...spec({ rps: 50, duration_s: 3600 }), region: "mow" })
    expect(long.status).toBe(202)
    expect(long.body.price).toBe(60)
    const run = await db
      .select({ rate: sql<number>`json_extract(${runs.spec}, '$.credits_per_minute')` })
      .from(runs)
      .where(eq(runs.keyId, key_id))
      .get()
    expect(run!.rate).toBe(1)
  })

  it("опрос без токена агента или с чужим регионом отклоняется", async () => {
    const fake = withAgent()
    expect((await poll(fake, { free: 1 }, "wrong")).status).toBe(401)
    expect((await call(fake, "POST", "/agent/poll", { body: { agent_id: "a", region: "mow", free: 1 } })).status).toBe(
      401,
    )
    // Общий AGENT_TOKEN не пускает: у агента только токен своего региона.
    expect((await poll(fake, { free: 1 }, "test-agent-token")).status).toBe(401)
    // Токен mow не позволяет назваться другим регионом.
    expect((await poll(fake, { region: "fra", free: 1 })).body.error.code).toBe("agent_region_mismatch")
  })
})
