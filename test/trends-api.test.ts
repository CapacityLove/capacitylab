// `GET /trends` и `scenario_diff` сравнения — на настоящих D1 и R2.
import { env } from "cloudflare:workers"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { CompareResponse, TrendsResponse } from "../shared/api"
import { call, fakeLauncher, issueKey, spec, startRun, summary } from "./helpers"

type Fake = ReturnType<typeof fakeLauncher>

const series = (fake: Fake, key: string) => {
  let index = 0
  return async (p95: number, body: Record<string, unknown> = {}) => {
    const run = await startRun(fake, key, `trend-${index}`, { ...spec(), tags: ["nightly", `v=${index}`], ...body })
    expect([run.status, run.body.error ?? null]).toEqual([202, null])
    const { runToken } = fake.state.started[index++]!
    await call(fake, "GET", `/runs/${run.body.id}/job`, { token: runToken })
    const result = { ...summary, latency_ms: { ...summary.latency_ms, p95, p99: p95 * 2 } }
    expect((await call(fake, "PUT", `/runs/${run.body.id}/result`, { token: runToken, body: result })).status).toBe(200)
    return run.body.id as string
  }
}

const changed = (secrets?: { CAPACITYLAB_SECRET_1: string }) => {
  const request = spec({
    ...{ path: "/api/basket", headers: { "x-note": "secret-value-1" } },
    ...(secrets === undefined ? {} : { secrets, requiredSecretEnv: ["CAPACITYLAB_SECRET_1"] }),
  })
  return { ...request, spec: { ...request.spec, loadPlanDigest: "digest-cart-v2" } }
}

describe("GET /trends", () => {
  it("называет прогон, с которого стало хуже, и держит другой сценарий вне ряда", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const add = series(fake, key)
    const other = await add(900, { ...changed(), tags: ["nightly"] })
    for (const p95 of [100, 101, 99, 100, 102]) await add(p95)
    const first = await add(140)
    for (const p95 of [141, 139]) await add(p95)

    const out = await call(fake, "GET", "/trends?tag=nightly", { token: key })
    expect(out.status).toBe(200)
    expect(Schema.is(TrendsResponse)(out.body)).toBe(true)
    expect(out.body.points).toHaveLength(9)
    expect(out.body.points[0]).toMatchObject({ run_id: other, value: 900, comparable: false, reason: "other_scenario" })
    expect(out.body.shift).toEqual({ run_id: first, before: 100, after: 140 })

    const p99 = await call(fake, "GET", "/trends?metric=p99&limit=3", { token: key })
    expect(p99.body.points.map((point: { value: number }) => point.value)).toEqual([280, 282, 278])
    expect(p99.body.noise).toBeNull()
  })

  it("чужих прогонов не видит, незнакомый показатель — 400", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const { key: stranger } = await issueKey(fake)
    await series(fake, key)(100)
    expect((await call(fake, "GET", "/trends", { token: stranger })).body.points).toEqual([])
    expect((await call(fake, "GET", "/trends?metric=p42", { token: key })).status).toBe(400)
    expect((await call(fake, "GET", "/trends?limit=101", { token: key })).status).toBe(400)
  })
})

describe("scenario_diff", () => {
  it("показывает изменённый запрос без значения секрета, а без очерка — что сценарий другой", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const add = series(fake, key)
    const base = await add(100)
    const same = await add(100)
    const run = await add(100, changed({ CAPACITYLAB_SECRET_1: "secret-value-1" }))
    const compared = async (a: string, b: string) => {
      const out = await call(fake, "GET", `/compare/${a}/${b}`, { token: key })
      expect(Schema.is(CompareResponse)(out.body)).toBe(true)
      return out.body.scenario_diff
    }
    expect(await compared(base, same)).toEqual({ changed: false, items: [], total: 0 })
    const found = await compared(base, run)
    expect(found.items).toContainEqual({
      ...{ op: "change", path: "browse/step1/request/path", from: "/api/cart", to: "/api/basket" },
    })
    expect(JSON.stringify(found)).not.toContain("secret-value-1")
    expect(JSON.stringify(found)).toContain("{CAPACITYLAB_SECRET_1}")

    const { objects } = await env.REPORTS.list({ prefix: "scenarios/" })
    await env.REPORTS.delete(objects.map((object) => object.key).filter((name) => name.includes(base)))
    expect(await compared(base, run)).toEqual({ changed: true, items: [], total: 0, details: "unavailable" })

    // Удалённый прогон уносит и свой очерк.
    expect((await call(fake, "DELETE", `/runs/${run}`, { token: key })).status).toBe(204)
    const left = await env.REPORTS.list({ prefix: "scenarios/" })
    expect(left.objects.some((object) => object.key.includes(run))).toBe(false)
  })
})
