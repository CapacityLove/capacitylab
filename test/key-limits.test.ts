import { env } from "cloudflare:workers"
import { eq } from "drizzle-orm"
import { describe, expect, it } from "vitest"
import { planDigestOf } from "../shared/plan-digest"
import { keyLimits, runs } from "../src/db"
import { launchDueSchedules } from "../src/schedules"
import { stopRun } from "../src/runs"
import {
  addAccessKey,
  balanceOf,
  call,
  db,
  fakeLauncher,
  issueKey,
  runRow,
  scheduleRow,
  spec,
  startRun,
  wireBodyOf,
  type Fake,
} from "./helpers"

const HARD = { maxRps: 1000, maxDurationS: 10800 }
const DAY = 24 * 60 * 60_000
/** Полдень UTC: прогоны теста не попадают на границу дня. */
const launch = (fake: Fake, now: number) => launchDueSchedules(env, fake, fake.prove, HARD, now)
const NOON = Math.floor(Date.now() / DAY) * DAY + DAY / 2

/** Счёт и его ключ с пределами: выпущен через API, как его выпустит человек или его агент. */
const limited = async (fake: Fake, limits: Record<string, unknown>, account: Record<string, unknown> = {}) => {
  const main = await issueKey(fake, { credits: 100, max_duration_s: 600, max_rps: 500, ...account })
  const issued = await call(fake, "POST", "/keys", {
    token: main.key,
    body: { label: "ci-agent", scopes: ["runs:write", "keys:manage"], ...limits },
  })
  expect(issued.status).toBe(201)
  return { ...main, limited: issued.body.key as string, id: issued.body.id as string, body: issued.body }
}
/** Пять минут: цена больше кредита, и предел бывает «чуть ниже цены». */
const long = () => spec({ duration_s: 300 })
const priceOf = async (fake: Fake, key: string, now: number) => {
  const run = await startRun(fake, key, crypto.randomUUID(), long(), now)
  expect(run.status).toBe(202)
  return (await runRow(run.body.id))!
}
const codeOf = (response: { status: number; body: any }) => [response.status, response.body.error?.code]

describe("пределы ключа (6.20)", () => {
  it("выпуск: пределы в ответе, в GET /keys, в /me и в базе; у ключа без пределов — null", async () => {
    const fake = fakeLauncher()
    const key = await limited(fake, {
      max_run_credits: 2,
      max_day_credits: 10,
      max_rps: 50,
      allowed_hosts: ["Stage.Example.com", "*.dev.example.com"],
    })
    const limits = {
      max_run_credits: 2,
      max_day_credits: 10,
      max_month_credits: null,
      max_rps: 50,
      allowed_hosts: ["stage.example.com", "*.dev.example.com"],
    }
    expect(key.body.limits).toEqual(limits)
    const listed = await call(fake, "GET", "/keys", { token: key.key })
    expect(listed.body.keys.map((row: any) => row.limits)).toEqual([null, limits])
    const me = await call(fake, "GET", "/me", { token: key.limited })
    expect(me.body.access_key.limits).toEqual(limits)
    expect(me.body.single_run_max_rps).toBe(50)
    expect(await db.select().from(keyLimits).where(eq(keyLimits.accessKeyId, key.id))).toHaveLength(1)
  })

  it("негодный предел — 400, ключа нет", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    for (const bad of [
      { max_run_credits: 0 },
      { max_day_credits: 1.5 },
      { max_rps: -1 },
      { allowed_hosts: [] },
      { allowed_hosts: ["https://stage.example.com"] },
      { allowed_hosts: ["a.*.example.com"] },
      { allowed_hosts: Array.from({ length: 21 }, (_, i) => `h${i}.example.com`) },
    ]) {
      const refused = await call(fake, "POST", "/keys", {
        token: key,
        body: { label: "x", scopes: ["runs:write"], ...bad },
      })
      expect([JSON.stringify(bad), ...codeOf(refused)]).toEqual([JSON.stringify(bad), 400, "invalid_key_request"])
    }
    expect((await call(fake, "GET", "/keys", { token: key })).body.keys).toHaveLength(1)
  })

  it("прогон чуть дороже предела — отказ, баланс прежний, машины нет; ровно предел — идёт", async () => {
    const fake = fakeLauncher()
    const probe = await issueKey(fake, { credits: 100, max_duration_s: 600, max_rps: 500 })
    const { price } = await priceOf(fake, probe.key, NOON)
    expect(price).toBeGreaterThan(1)
    const started = fake.state.started.length
    const under = await limited(fake, { max_run_credits: price - 1 })
    const refused = await startRun(fake, under.limited, "a", long(), NOON)
    expect(codeOf(refused)).toEqual([403, "key_run_budget"])
    expect(refused.body.error).toMatchObject({ price, max_run_credits: price - 1 })
    expect(await balanceOf(under.key_id)).toBe(100)
    expect(fake.state.started).toHaveLength(started)
    expect(await db.select().from(runs).where(eq(runs.keyId, under.key_id))).toEqual([])
    const exact = await limited(fake, { max_run_credits: price })
    expect((await startRun(fake, exact.limited, "a", long(), NOON)).status).toBe(202)
  })

  it("20 одновременных запусков при дневном пределе на 10 — принято ровно 10", async () => {
    const fake = fakeLauncher()
    const probe = await issueKey(fake, { credits: 100, max_duration_s: 600, max_rps: 500 })
    const { price } = await priceOf(fake, probe.key, NOON)
    const key = await limited(
      fake,
      { max_day_credits: price * 10 },
      { credits: price * 40, max_concurrent_runs: 50, max_rps: 1000 },
    )
    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        startRun(fake, key.limited, `par-${i}`, { ...long(), allow_overlap: true }, NOON),
      ),
    )
    const codes = answers.map((answer) => (answer.status === 202 ? "accepted" : answer.body.error.code)).sort()
    expect(codes).toEqual([
      ...Array.from({ length: 10 }, () => "accepted"),
      ...Array.from({ length: 10 }, () => "key_period_budget"),
    ])
    expect(await balanceOf(key.key_id)).toBe(price * 30)
    const refused = answers.find((answer) => answer.status !== 202)!
    expect(refused.body.error).toMatchObject({ period: "day", price, max_day_credits: price * 10 })
    expect(Date.parse(refused.body.error.resets_at)).toBe(NOON + DAY / 2)
  })

  it("возврат за остановленный прогон освобождает дневной предел", async () => {
    const fake = fakeLauncher()
    const probe = await issueKey(fake, { credits: 100, max_duration_s: 600, max_rps: 500 })
    const { price } = await priceOf(fake, probe.key, NOON)
    const key = await limited(fake, { max_day_credits: price })
    const first = await startRun(fake, key.limited, "a", long(), NOON)
    expect(first.status).toBe(202)
    expect(codeOf(await startRun(fake, key.limited, "b", { ...long(), allow_overlap: true }, NOON))).toEqual([
      403,
      "key_period_budget",
    ])
    // Нагрузка не началась: остановка возвращает всю цену.
    await stopRun(env, fake.launcher, fake.credits, (await runRow(first.body.id))!, NOON + 1000)
    expect(await balanceOf(key.key_id)).toBe(100)
    expect((await startRun(fake, key.limited, "c", long(), NOON + 2000)).status).toBe(202)
    // Назавтра день начинается заново.
    const tomorrow = await startRun(fake, key.limited, "next-day", { ...long(), allow_overlap: true }, NOON + DAY)
    expect(tomorrow.status).toBe(202)
  })

  it("хост вне пределов ключа — отказ, даже если он в списке счёта; разрешённый — идёт", async () => {
    const fake = fakeLauncher()
    const key = await limited(
      fake,
      { allowed_hosts: ["stage.example.com", "*.dev.example.com"] },
      { hosts: ["prod.example.com", "stage.example.com", "a.dev.example.com", "dev.example.com"] },
    )
    const to = (host: string) =>
      startRun(fake, key.limited, host, spec({ duration_s: 300, origin: `https://${host}` }), NOON)
    const refused = await to("prod.example.com")
    expect(codeOf(refused)).toEqual([403, "key_host_not_allowed"])
    expect(refused.body.error.allowed_hosts).toEqual(["stage.example.com", "*.dev.example.com"])
    // `*.dev…` — имена под dev, но не само dev.
    expect(codeOf(await to("dev.example.com"))).toEqual([403, "key_host_not_allowed"])
    expect((await to("stage.example.com")).status).toBe(202)
    expect((await to("a.dev.example.com")).status).toBe(202)
    // Счёт другим ключом грузит prod по-прежнему.
    expect(
      (await startRun(fake, key.key, "main", spec({ duration_s: 300, origin: "https://prod.example.com" }), NOON))
        .status,
    ).toBe(202)
  })

  it("частота выше предела ключа — rps_over_limit с числом ключа", async () => {
    const fake = fakeLauncher()
    const key = await limited(fake, { max_rps: 1 })
    const refused = await startRun(fake, key.limited, "a", long(), NOON)
    expect(codeOf(refused)).toEqual([422, "rps_over_limit"])
    expect(refused.body.error.max_rps).toBe(1)
  })

  it("цена выше согласованной и другой план — отказ до списания; те же — идут, повтор отдаёт тот же прогон", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100, max_duration_s: 600, max_rps: 500 })
    const body: any = long()
    const { price } = await priceOf(
      fake,
      (await issueKey(fake, { credits: 100, max_duration_s: 600, max_rps: 500 })).key,
      NOON,
    )
    const dear = await startRun(fake, key, "dear", { ...body, max_price_credits: price - 1 }, NOON)
    expect(codeOf(dear)).toEqual([422, "price_over_max"])
    expect(dear.body.error).toMatchObject({ price, max_price_credits: price - 1 })
    const digest = await planDigestOf((wireBodyOf(body) as any).spec)
    const changed = await startRun(
      fake,
      key,
      "changed",
      { ...spec({ duration_s: 300, rps: 7 }), expected_plan_digest: digest },
      NOON,
    )
    expect(codeOf(changed)).toEqual([409, "plan_changed"])
    expect(await balanceOf(key_id)).toBe(100)
    const agreed = { ...body, max_price_credits: price, expected_plan_digest: digest }
    const run = await startRun(fake, key, "agreed", agreed, NOON)
    expect(run.status).toBe(202)
    const again = await startRun(fake, key, "agreed", agreed, NOON)
    expect(again.body.id).toBe(run.body.id)
  })

  it("ключ с пределами не выпускает, не перевыпускает и не отзывает ключи; себя отозвать может", async () => {
    const fake = fakeLauncher()
    const key = await limited(fake, { max_run_credits: 5 })
    const other = await addAccessKey(key.key_id, ["runs:read"])
    const as = (path: string, body?: unknown) => call(fake, "POST", path, { token: key.limited, body })
    expect(codeOf(await as("/keys", { label: "free", scopes: ["runs:write"] }))).toEqual([403, "key_limited"])
    expect(codeOf(await as(`/keys/${other.id}/revoke`))).toEqual([403, "key_limited"])
    expect(codeOf(await as(`/keys/${key.id}/rotate`))).toEqual([403, "key_limited"])
    expect((await as(`/keys/${key.id}/revoke`)).status).toBe(200)
  })

  it("отложенный запуск: дороже предела — отказ сразу; предел проверяется и при старте", async () => {
    const fake = fakeLauncher()
    const probe = await issueKey(fake, { credits: 100, max_duration_s: 600, max_rps: 500 })
    const { price } = await priceOf(fake, probe.key, NOON)
    const later = { ...long(), allow_overlap: true, start_at: new Date(NOON + 10 * 60_000).toISOString() }
    const under = await limited(fake, { max_day_credits: price - 1 })
    expect(codeOf(await startRun(fake, under.limited, "a", later, NOON))).toEqual([403, "key_period_budget"])
    const key = await limited(fake, { max_day_credits: price })
    const scheduled = await startRun(fake, key.limited, "b", later, NOON)
    expect(scheduled.body.schedule.status).toBe("scheduled")
    expect((await startRun(fake, key.limited, "c", long(), NOON)).status).toBe(202)
    await launch(fake, NOON + 10 * 60_000)
    expect(await scheduleRow(scheduled.body.schedule.id)).toMatchObject({
      status: "failed",
      errorCode: "key_period_budget",
    })
  })
})
