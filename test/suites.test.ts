// cli.suite: порядок прогонов, правило onFail, код худшего, согласие на сумму, повтор и остановка — на настоящих D1 и R2.
import { env } from "cloudflare:workers"
import { eq } from "drizzle-orm"
import { afterEach, describe, expect, it } from "vitest"
import { notifications, runs, scheduledRuns, suiteRuns, suites, webhookDeliveries } from "../src/db"
import { histogramOf } from "../shared/analysis/histogram"
import { launchDueSchedules } from "../src/schedules"
import { advanceSuites, worstCode } from "../src/suites"
import { deliverWebhooks } from "../src/webhooks"
import {
  balanceOf,
  call,
  db,
  fakeLauncher,
  type Fake,
  issueKey,
  wirePlanOf,
  spec,
  startRun,
  storeSummary,
  summary,
} from "./helpers"

const HARD = { maxRps: 1000, maxDurationS: 10800 }
const STOP = {
  stopConditions: { windowSeconds: 20, conditions: [{ label: "all requests", bounds: [], errorRatio: 0.05 }] },
}
const plain = spec({ extraSpec: STOP })
const run = { ...plain, spec: wirePlanOf(plain.spec) }
const body = (over: Record<string, unknown> = {}, names = ["one", "two", "three"]) => ({
  ...{ suite: "release", order: "sequential", on_fail: "stop" },
  runs: names.map((name) => ({ name, request: run })),
  ...over,
})
const post = (fake: Fake, key: string, value: unknown, idempotency: string = crypto.randomUUID()) =>
  call(fake, "POST", "/suites", { token: key, body: value, headers: { "idempotency-key": idempotency } })
const view = async (fake: Fake, key: string, id: string) =>
  (await call(fake, "GET", `/suites/${id}`, { token: key })).body
const outcomes = (suite: any) => suite.runs.map((run: any) => run.outcome ?? run.status)

/** Минута cron: исходы и следующий прогон, затем запуск наступивших. */
const minute = async (fake: Fake) => {
  await advanceSuites(env, fake.credits, Date.now())
  await launchDueSchedules(env, fake, fake.prove, HARD, Date.now() + 1000)
}
const good = { ...summary, failed_rate: 0 }
const bad = { ...summary, failed_rate: 0.5, slo_stop: { breached: ["all requests: errors 50% >= 5%"] } }
/** Закончить идущие прогоны набора со сводкой. */
const finish = async (fake: Fake, key: string, id: string, result: Record<string, unknown>) => {
  const active = (await view(fake, key, id)).runs.filter((run: any) => run.status === "running")
  for (const { run_id } of active)
    await db
      .update(runs)
      .set({ status: "done", ...(await storeSummary(run_id, result)), finishedAt: Date.now() })
      .where(eq(runs.id, run_id))
  return active.length
}

describe("набор прогонов", () => {
  afterEach(async () => {
    await db.batch([
      db.delete(webhookDeliveries),
      db.delete(notifications),
      db.delete(suiteRuns),
      db.delete(suites),
      db.delete(scheduledRuns),
    ])
  })

  it("onFail: stop — третий отменён и не оплачен; continue — выполнен; код в обоих случаях 3", async () => {
    for (const on_fail of ["stop", "continue"]) {
      const fake = fakeLauncher()
      const { key, key_id: keyId } = await issueKey(fake, { credits: 100 })
      const made = await post(fake, key, body({ on_fail }))
      expect([made.status, made.body.error ?? null]).toEqual([202, null])
      const price = made.body.price / 3
      await minute(fake)
      expect(outcomes(await view(fake, key, made.body.id))).toEqual(["running", "waiting", "waiting"])
      expect(await finish(fake, key, made.body.id, good)).toBe(1)
      await minute(fake)
      await finish(fake, key, made.body.id, bad)
      await minute(fake)
      if (on_fail === "continue") {
        await finish(fake, key, made.body.id, good)
        await minute(fake)
      }
      const done = await view(fake, key, made.body.id)
      expect(outcomes(done)).toEqual(["pass", "fail", on_fail === "stop" ? "cancelled" : "pass"])
      expect({ status: done.status, code: done.exit_code }).toEqual({ status: "finished", code: 3 })
      expect(await balanceOf(keyId)).toBe(100 - price * (on_fail === "stop" ? 2 : 3))
      const shown = await call(fake, "GET", `/runs/${done.runs[0].run_id}`, { token: key })
      expect(shown.body.suite_id).toBe(made.body.id)
    }
  })

  it("порог Apdex прогона решает и его исход в наборе", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100 })
    const request = { ...run, apdex: { satisfied_ms: 10, tolerated_ms: 20, at_least: 0.9 } }
    const { id } = (await post(fake, key, { ...body({}, ["one"]), runs: [{ name: "one", request }] })).body
    await minute(fake)
    // Все ответы по 100 мс: индекс 0 при пороге 0,9.
    await finish(fake, key, id, { ...good, latency_hist: histogramOf([[100_000, 600]], 7) })
    await minute(fake)
    const done = await view(fake, key, id)
    expect([outcomes(done), done.exit_code]).toEqual([["fail"], 3])
  })

  it("дороже согласия или ошибка в одном прогоне — не стартует ни один; повтор POST — тот же набор", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100 })
    const dear = await post(fake, key, body({ max_price_credits: 1 }))
    expect({ status: dear.status, code: dear.body.error.code }).toEqual({ status: 422, code: "price_over_max" })
    const broken = { ...body(), runs: [body().runs[0]!, { name: "two", request: { ...run, region: "moon" } }] }
    const refused = await post(fake, key, broken)
    expect(refused.status).toBeGreaterThanOrEqual(400)
    expect(refused.body.error).toMatchObject({ run: "two", message: expect.stringContaining("No run of the suite") })
    expect(await db.select().from(suites)).toEqual([])
    expect(await db.select().from(scheduledRuns)).toEqual([])
    const [first, second] = [await post(fake, key, body(), "same"), await post(fake, key, body(), "same")]
    expect([first.status, second.status, second.body.id]).toEqual([202, 200, first.body.id])
    expect((await post(fake, key, body({ on_fail: "continue" }), "same")).status).toBe(409)
    expect(await db.select().from(suiteRuns)).toHaveLength(3)
    const stranger = await issueKey(fake)
    expect((await call(fake, "GET", `/suites/${first.body.id}`, { token: stranger.key })).status).toBe(404)
  })

  it("остановка между прогонами: следующий не стартует, повтор остановки безвреден", async () => {
    const fake = fakeLauncher()
    const { key, key_id: keyId } = await issueKey(fake, { credits: 100 })
    const { id, price } = (await post(fake, key, body())).body
    await minute(fake)
    await finish(fake, key, id, good)
    // Второй уже в расписании, но не запущен.
    await advanceSuites(env, fake.credits, Date.now())
    const stopped = await call(fake, "POST", `/suites/${id}/stop`, { token: key })
    expect(stopped.status).toBe(200)
    await call(fake, "POST", `/suites/${id}/stop`, { token: key })
    for (let i = 0; i < 3; i++) await minute(fake)
    const done = await view(fake, key, id)
    expect(outcomes(done)).toEqual(["pass", "cancelled", "cancelled"])
    expect({ status: done.status, code: done.exit_code }).toEqual({ status: "stopped", code: 9 })
    expect(await balanceOf(keyId)).toBe(100 - price / 3)
  })

  it("parallel на один хост — только с allow_overlap; кредиты кончились — «не состоялся» и правило onFail", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, max_concurrent_runs: 5, max_rps: 100 })
    expect((await post(fake, key, body({ order: "parallel" }))).body.error.code).toBe("suite_overlap")
    const { id, price } = (await post(fake, key, body({ order: "parallel", allow_overlap: true }))).body
    await minute(fake)
    expect(outcomes(await view(fake, key, id))).toEqual(["running", "running", "running"])
    expect(await finish(fake, key, id, good)).toBe(3)
    await minute(fake)
    expect((await view(fake, key, id)).exit_code).toBe(0)

    // Кредитов ровно на набор, а один прогон счёта ушёл мимо него: на третий не хватает.
    const poor = await issueKey(fake, { credits: price })
    const suite = (await post(fake, poor.key, body())).body
    await minute(fake)
    await finish(fake, poor.key, suite.id, good)
    const aside = await startRun(fake, poor.key, "aside", plain)
    expect(aside.status).toBe(202)
    await db.update(runs).set({ status: "done", finishedAt: Date.now() }).where(eq(runs.id, aside.body.id))
    await minute(fake)
    await finish(fake, poor.key, suite.id, good)
    await minute(fake)
    await minute(fake)
    const done = await view(fake, poor.key, suite.id)
    expect(outcomes(done)).toEqual(["pass", "pass", "not_run"])
    expect(done.runs[2].error.code).toBe("insufficient_credit")
    expect(done.exit_code).toBe(8)
  })

  it("подписка получает одно извещение на набор, а не по прогону", async () => {
    const fake = fakeLauncher()
    const got: any[] = []
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.hostname === "cloudflare-dns.com")
        return Response.json({
          Status: 0,
          Answer: url.searchParams.get("type") === "A" ? [{ type: 1, data: "93.184.216.34" }] : [],
        })
      got.push(JSON.parse(String(init?.body ?? (input instanceof Request ? await input.text() : ""))))
      return new Response("ok")
    }) as typeof fetch
    const { key } = await issueKey(fake, { credits: 100 })
    const web = { ...fake, fetcher }
    const added = await call(web, "POST", "/notifications", {
      ...{ token: key, now: Date.now() - 60_000 },
      body: { kind: "webhook", url: "https://ci.example.com/x", events: ["pass", "fail", "aborted"] },
    })
    expect(added.status).toBe(201)
    const { id } = (await post(fake, key, body({}, ["one", "two"]))).body
    for (const result of [good, bad]) {
      await minute(fake)
      await finish(fake, key, id, result)
    }
    await minute(fake)
    await deliverWebhooks(env, fetcher, Date.now())
    await deliverWebhooks(env, fetcher, Date.now())
    expect(got).toHaveLength(1)
    expect(got[0]).toMatchObject({
      ...{ event: "suite.finished", suite_id: id, name: "release", exit_code: 3 },
      suite_runs: [
        { name: "one", outcome: "pass" },
        { name: "two", outcome: "fail" },
      ],
    })
  })

  it("худший код: отказ и беда генератора старше, чем «цель не выдержала»", () => {
    expect([worstCode([0, 0]), worstCode([3, 10, 0]), worstCode([3, 7]), worstCode([7, 8, 3])]).toEqual([0, 10, 7, 8])
  })
})
