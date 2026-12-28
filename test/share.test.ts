import { env } from "cloudflare:workers"
import { eq } from "drizzle-orm"
import { describe, expect, it } from "vitest"
import { handle } from "../src/app"
import { sharedLiveStream } from "../src/api/cabinet"
import { dbOf, runShares, runs } from "../src/db"
import { deleteAccount } from "../src/api/key-actions"
import { enableShare, findSharedRun, isValidShareToken, revokeShare, sharedRunIds, shareOfRun } from "../src/share"
import {
  addAccessKey,
  call,
  fakeLauncher,
  issueKey,
  OPERATOR,
  ORIGIN,
  summary,
  storeSummary,
  signedIn,
  linkUser,
} from "./helpers"

const t0 = 1_800_000_000_000

const plan = (overrides: Record<string, unknown> = {}) => ({
  schema: "capacitylab.load-plan/1",
  compilerVersion: "test-1",
  loadPlanDigest: "digest-share-v1",
  title: "Checkout flow",
  targets: { target: "https://shop.example.com/" },
  operations: [
    { id: "op_cart", name: "Get cart", method: "GET", path: "/api/cart", headers: {} },
    { id: "op_pay", name: "Pay order", method: "POST", path: "/api/pay", headers: {} },
  ],
  requiredSecretEnv: [],
  secrets: [],
  correlation: {
    profile: "capacitylab_target_telemetry",
    traceContext: "w3c",
    loadRunIdHeader: "x-capacitylab-load-run-id",
  },
  workflows: [
    {
      id: "checkout",
      deploymentId: "target",
      operationId: "op_cart",
      program: {
        id: "checkout",
        name: "Checkout",
        steps: [
          { stepId: "step1", operationId: "op_cart" },
          { stepId: "step2", operationId: "op_pay" },
        ],
      },
      role: "load",
      arrivals: { kind: "open" },
      phases: [
        {
          id: "s1",
          startsAfterSeconds: 0,
          durationSeconds: 15,
          startRateMilli: 5_000,
          rateMilli: 5_000,
        },
        {
          id: "s2",
          startsAfterSeconds: 15,
          durationSeconds: 15,
          startRateMilli: 10_000,
          rateMilli: 10_000,
        },
      ],
      maxInFlight: 40,
      drainSeconds: 10,
    },
  ],
  ...overrides,
})

const genSummary = {
  ...summary,
  operations: [
    {
      operation: "op_cart",
      method: "GET",
      path: "/api/cart",
      requests: 120,
      latency_ms: { avg: 18, min: 5, med: 14, p90: 28, p95: 35, p99: 52, max: 70 },
    },
    {
      operation: "op_pay",
      method: "POST",
      path: "/api/pay",
      requests: 120,
      latency_ms: { avg: 44, min: 12, med: 38, p90: 66, p95: 80, p99: 110, max: 140 },
    },
  ],
  workflows: [
    {
      workflow: "checkout",
      iterations: 120,
      duration_ms: { avg: 62, min: 20, med: 55, p90: 94, p95: 115, p99: 150, max: 200 },
    },
    {
      workflow: "browse",
      iterations: 60,
      duration_ms: { avg: 20, min: 8, med: 18, p90: 30, p95: 36, p99: 45, max: 60 },
    },
  ],
  stages: [
    {
      id: "s1",
      duration_s: 15,
      start_rps: 5,
      target_rps: 5,
      requests: 150,
      business_operations: 75,
      failed_rate: 0,
      latency_ms: { avg: 20, min: 5, med: 18, p90: 30, p95: 35, p99: 50, max: 70 },
      steps: [
        { operation: "op_cart", requests: 75, failed: 0, latency_ms: { med: 15, p95: 25 } },
        { operation: "op_pay", requests: 75, failed: 0, latency_ms: { med: 30, p95: 45 } },
      ],
    },
    {
      id: "s2",
      duration_s: 15,
      start_rps: 10,
      target_rps: 10,
      requests: 300,
      business_operations: 150,
      failed_rate: 0,
      latency_ms: { avg: 30, min: 8, med: 26, p90: 45, p95: 55, p99: 80, max: 110 },
      steps: [
        { operation: "op_cart", requests: 150, failed: 0, latency_ms: { med: 22, p95: 35 } },
        { operation: "op_pay", requests: 150, failed: 0, latency_ms: { med: 50, p95: 75 } },
      ],
    },
  ],
}

const richSummary = {
  ...genSummary,
  previous: {
    run_id: "run_prev_secret_1234",
    created_at: new Date(t0 - 3_600_000).toISOString(),
    same_scenario: true,
    same_schedule: true,
    pinned: true,
    held_rps: 10,
    failed_rate: 0,
    rps_actual: 10,
    latency_ms: { med: 20, p95: 40, p99: 60 },
    operations_p95: { op_cart: 30, op_pay: 70 },
    workflows_p95: { checkout: 100, browse: 32 },
  },
  noise: {
    runs: 4,
    p95: 0.12,
    operations: { op_cart: 0.08, op_pay: 0.15 },
    workflows: { checkout: 0.11, browse: 0.07 },
  },
}

async function setup(name: string, keyOptions: Record<string, unknown> = {}) {
  const fake = fakeLauncher()
  const runEnv = env
  const issued = await issueKey(fake, keyOptions)
  const linked = await linkUser(fake, issued.key_id, `user_${name}`)
  expect(linked.status, JSON.stringify(linked.body)).toBe(200)
  const cookie = await signedIn(name)
  const req = (method: string, path: string, headers: Record<string, string> = {}, now = t0 + 2_000) =>
    handle(new Request(`${ORIGIN}${path}`, { method, headers }), runEnv, fake, now, fake.prove)
  const page = (method: string, path: string, headers: Record<string, string> = {}, now = t0 + 2_000) =>
    req(method, path, { cookie, "accept-language": "ru", ...headers }, now)
  const start = async (extra: Record<string, unknown> = {}) => {
    const run = await call(fake, "POST", "/runs", {
      token: issued.key,
      body: { spec: plan(), region: "fra", tags: ["release"], ...extra },
      headers: { "idempotency-key": `sh-${Math.random()}` },
      env: runEnv,
      now: t0 - 1_000,
    })
    expect(run.status, JSON.stringify(run.body)).toBe(202)
    return { id: run.body.id as string, token: fake.state.started.at(-1)!.runToken }
  }
  const finishRun = async (id: string, runToken: string, storedSummary?: Record<string, unknown>) => {
    expect((await call(fake, "GET", `/runs/${id}/job`, { token: runToken, now: t0, env: runEnv })).status).toBe(200)
    const put = await call(fake, "PUT", `/runs/${id}/result`, {
      token: runToken,
      now: t0 + 31_000,
      env: runEnv,
      body: genSummary,
    })
    expect(put.status, JSON.stringify(put.body)).toBe(200)
    if (storedSummary !== undefined) {
      await dbOf(runEnv.DB)
        .update(runs)
        .set(await storeSummary(id, storedSummary))
        .where(eq(runs.id, id))
    }
  }
  return { fake, runEnv, req, page, start, finishRun, cookie, ...issued }
}

describe("run-share: модуль src/share.ts и данные", () => {
  it("проверка формата, создание, идемпотентность, rotate, revoke и удаление аккаунта", async () => {
    expect(isValidShareToken("short")).toBe(false)
    expect(isValidShareToken("a".repeat(43))).toBe(true)
    expect(isValidShareToken(`${"a".repeat(42)}!`)).toBe(false)

    const { fake, runEnv, start, finishRun, key_id } = await setup("sharemod1")
    const db = dbOf(runEnv.DB)
    const { id, token: runToken } = await start()
    await finishRun(id, runToken)

    const [run] = await db.select().from(runs).where(eq(runs.id, id))
    expect(run).toBeDefined()

    const first = await enableShare(db, run!, t0)
    expect(isValidShareToken(first.token)).toBe(true)
    const second = await enableShare(db, run!, t0 + 5_000)
    expect(second.token).toBe(first.token)
    expect(second.createdAt).toBe(first.createdAt)
    expect((await shareOfRun(db, id))?.token).toBe(first.token)
    expect((await sharedRunIds(db, [id, "run_missing"])).has(id)).toBe(true)
    expect((await findSharedRun(db, first.token))?.id).toBe(id)

    const rotated = await enableShare(db, run!, t0 + 10_000, { rotate: true })
    expect(rotated.token).not.toBe(first.token)
    expect(await findSharedRun(db, first.token)).toBeNull()
    expect((await findSharedRun(db, rotated.token))?.id).toBe(id)

    await revokeShare(db, id)
    expect(await shareOfRun(db, id)).toBeNull()
    expect(await findSharedRun(db, rotated.token)).toBeNull()
    // Идемпотентный повтор revoke
    await revokeShare(db, id)

    // Удаление аккаунта чистит run_shares и закрывает ссылку
    const reopened = await enableShare(db, run!, t0 + 20_000)
    expect((await findSharedRun(db, reopened.token))?.id).toBe(id)
    await deleteAccount(runEnv, fake.launcher, db, fake.credits, { keyId: key_id, userId: "user_none" }, t0 + 30_000)
    expect(await findSharedRun(db, reopened.token)).toBeNull()
    const left = await db.select().from(runShares).where(eq(runShares.runId, id))
    expect(left).toHaveLength(0)
  })
})

describe("run-share: JSON API и права доступа", () => {
  it("POST/DELETE /runs/:id/share, shared в GET /runs*, пустое тело, ошибки и private_reports", async () => {
    const { fake, runEnv, key, key_id, start } = await setup("shareapi1")
    const { id } = await start()

    const before = await call(fake, "GET", `/runs/${id}`, { token: key, env: runEnv })
    expect(before.status).toBe(200)
    expect(before.body.shared).toBe(false)
    expect(JSON.stringify(before.body)).not.toContain("/s/")

    // Пустое тело без Content-Type
    const emptyRes = await handle(
      new Request(`${ORIGIN}/runs/${id}/share`, { method: "POST", headers: { authorization: `Bearer ${key}` } }),
      runEnv,
      fake,
      t0 + 1_000,
      fake.prove,
    )
    expect(emptyRes.status).toBe(200)
    expect(emptyRes.headers.get("cache-control")).toBe("no-store")
    const first = (await emptyRes.json()) as { run_id: string; url: string; report_url: string; created_at: string }
    expect(first.run_id).toBe(id)
    expect(first.url).toMatch(new RegExp(`^${ORIGIN}/s/[A-Za-z0-9_-]{32,64}$`))
    expect(first.report_url).toBe(`${first.url}/report`)

    // Повтор идемпотентен
    const again = await call(fake, "POST", `/runs/${id}/share`, { token: key, body: {}, env: runEnv })
    expect(again.status).toBe(200)
    expect(again.body.url).toBe(first.url)

    // GET /runs и GET /runs/:id показывают shared: true без токена и URL
    const token1 = first.url.split("/s/")[1]!
    const after = await call(fake, "GET", `/runs/${id}`, { token: key, env: runEnv })
    expect(after.body.shared).toBe(true)
    expect(JSON.stringify(after.body)).not.toContain(token1)
    const listed = await call(fake, "GET", "/runs", { token: key, env: runEnv })
    expect(listed.body.runs[0].shared).toBe(true)
    expect(JSON.stringify(listed.body)).not.toContain(token1)

    // Некорректные тела → 400 invalid_request; >1 КБ → 413
    const badJson = await handle(
      new Request(`${ORIGIN}/runs/${id}/share`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: "{oops",
      }),
      runEnv,
      fake,
      t0 + 2_000,
      fake.prove,
    )
    expect(badJson.status).toBe(400)
    expect(((await badJson.json()) as { error: { code: string } }).error.code).toBe("invalid_request")

    const badRotate = await call(fake, "POST", `/runs/${id}/share`, {
      token: key,
      body: { rotate: "yes" },
      env: runEnv,
    })
    expect([badRotate.status, badRotate.body.error.code]).toEqual([400, "invalid_request"])

    const huge = await handle(
      new Request(`${ORIGIN}/runs/${id}/share`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ pad: "x".repeat(1200) }),
      }),
      runEnv,
      fake,
      t0 + 2_000,
      fake.prove,
    )
    expect(huge.status).toBe(413)

    // rotate заменяет токен и закрывает старый
    const rotated = await call(fake, "POST", `/runs/${id}/share`, { token: key, body: { rotate: true }, env: runEnv })
    expect(rotated.status).toBe(200)
    expect(rotated.body.url).not.toBe(first.url)
    const oldResp = await handle(new Request(first.url), runEnv, fake, t0 + 3_000, fake.prove)
    expect(oldResp.status).toBe(404)
    const newResp = await handle(new Request(rotated.body.url), runEnv, fake, t0 + 3_000, fake.prove)
    expect(newResp.status).toBe(200)

    // DELETE идемпотентен и сразу закрывает доступ
    const del1 = await call(fake, "DELETE", `/runs/${id}/share`, { token: key, env: runEnv })
    expect([del1.status, del1.body]).toEqual([200, { run_id: id, shared: false }])
    const del2 = await call(fake, "DELETE", `/runs/${id}/share`, { token: key, env: runEnv })
    expect([del2.status, del2.body]).toEqual([200, { run_id: id, shared: false }])
    expect((await call(fake, "GET", `/runs/${id}`, { token: key, env: runEnv })).body.shared).toBe(false)
    expect((await handle(new Request(rotated.body.url), runEnv, fake, t0 + 4_000, fake.prove)).status).toBe(404)
    expect((await handle(new Request(rotated.body.report_url), runEnv, fake, t0 + 4_000, fake.prove)).status).toBe(404)
    expect((await handle(new Request(`${rotated.body.url}/live`), runEnv, fake, t0 + 4_000, fake.prove)).status).toBe(
      404,
    )

    // Чужой ключ и ключ только с runs:read
    // Ключ выпускает модель этого счёта: до второго setup, у которого своя модель.
    const readOnly = (await addAccessKey(key_id, ["runs:read"])).secret
    const other = await setup("shareapiother1")
    const foreign = await call(fake, "POST", `/runs/${id}/share`, { token: other.key, body: {}, env: runEnv })
    expect([foreign.status, foreign.body.error.code]).toEqual([404, "run_not_found"])
    const roPost = await call(fake, "POST", `/runs/${id}/share`, { token: readOnly, body: {}, env: runEnv })
    expect([roPost.status, roPost.body.error.code, roPost.body.error.scope]).toEqual([
      403,
      "missing_scope",
      "runs:write",
    ])
    const roDel = await call(fake, "DELETE", `/runs/${id}/share`, { token: readOnly, env: runEnv })
    expect([roDel.status, roDel.body.error.code, roDel.body.error.scope]).toEqual([403, "missing_scope", "runs:write"])

    // private_reports → 409 share_not_allowed
    const priv = await setup("shareapipriv1", { private_reports: true })
    const { id: privId } = await priv.start()
    const privShare = await call(priv.fake, "POST", `/runs/${privId}/share`, {
      token: priv.key,
      body: {},
      env: priv.runEnv,
    })
    expect([privShare.status, privShare.body.error.code]).toEqual([409, "share_not_allowed"])
  })

  it("отзыв счёта оператором мгновенно закрывает все публичные ссылки", async () => {
    const { fake, runEnv, key, key_id, start, finishRun } = await setup("sharerevokeacc")
    const { id, token: runToken } = await start()
    await finishRun(id, runToken)
    const shared = await call(fake, "POST", `/runs/${id}/share`, { token: key, body: {}, env: runEnv })
    expect(shared.status).toBe(200)
    expect((await handle(new Request(shared.body.url), runEnv, fake, t0 + 40_000, fake.prove)).status).toBe(200)

    const revoked = await call(fake, "POST", `/admin/keys/${key_id}/revoke`, { token: OPERATOR, env: runEnv })
    expect(revoked.status).toBe(200)
    expect((await handle(new Request(shared.body.url), runEnv, fake, t0 + 41_000, fake.prove)).status).toBe(404)
    expect((await handle(new Request(shared.body.report_url), runEnv, fake, t0 + 41_000, fake.prove)).status).toBe(404)
  })
})

describe("run-share: публичные страницы, строгая изоляция и SSE", () => {
  it("завершённый прогон: изоляция, заголовки, CSP, теги без ссылок, виды под /s/:token и отчёт без биллинга/базы", async () => {
    const { fake, runEnv, key, cookie, start, finishRun } = await setup("shareiso1")
    const { id, token: runToken } = await start()
    await finishRun(id, runToken, richSummary)
    // Имитируем refunded и overlapped в строке прогона
    const db = dbOf(runEnv.DB)
    await db.update(runs).set({ refunded: 2, overlapped: true }).where(eq(runs.id, id))

    const shared = await call(fake, "POST", `/runs/${id}/share`, { token: key, body: {}, env: runEnv })
    const shareUrl = shared.body.url as string
    const sharePath = new URL(shareUrl).pathname
    const token = sharePath.slice("/s/".length)

    // Открываем даже с валидной сессионной cookie и tz=Europe/Moscow + lang=ru — всё равно строгий изолированный вид в UTC на en
    const runRes = await handle(
      new Request(shareUrl, {
        headers: {
          cookie: `${cookie}; tz=Europe/Moscow; lang=ru; cols=p95; units=tpm`,
          authorization: `Bearer ${key}`,
          "accept-language": "en",
        },
      }),
      runEnv,
      fake,
      t0 + 40_000,
      fake.prove,
    )
    expect(runRes.status).toBe(200)
    expect(runRes.headers.get("referrer-policy")).toBe("no-referrer")
    expect(runRes.headers.get("x-robots-tag")).toBe("noindex, nofollow")
    expect(runRes.headers.get("cache-control")).toBe("no-store, no-transform")
    expect(runRes.headers.get("x-frame-options")).toBe("DENY")
    expect(runRes.headers.get("x-content-type-options")).toBe("nosniff")
    expect(runRes.headers.get("vary")).toBe("Accept-Language")
    const runCsp = runRes.headers.get("content-security-policy") ?? ""
    expect(runCsp).toContain("script-src 'none'")
    expect(runCsp).toContain("connect-src 'none'")
    expect(runCsp).toContain("form-action 'none'")
    expect(runCsp).not.toContain("accounts.google.com")

    const runHtml = await runRes.text()
    expect(runHtml).not.toContain("/account/")
    expect(runHtml).not.toContain("/reports/")
    expect(runHtml).not.toContain("/cabinet.js")
    expect(runHtml).not.toContain("accounts.google.com")
    expect(runHtml).not.toContain("<script")
    expect(runHtml).not.toContain("<form")
    expect(runHtml).not.toContain("data-columns")
    expect(runHtml).not.toContain("run_prev_secret_1234")
    expect(runHtml).not.toContain("R1 ·")
    expect(runHtml).not.toContain("Europe/Moscow")
    expect(runHtml).toContain('<span class="tz">UTC</span>')
    expect(runHtml).toContain('<span class="tag">release</span>')
    expect(runHtml).toContain(`href="${sharePath}/report"`)
    expect(runHtml).toContain(`href="${sharePath}?`)
    expect(runHtml).toContain("https://capacitylab.dev")
    // Переход по ссылке переключения вида остаётся внутри /s/:token
    const viewSwitch = await handle(
      new Request(`${shareUrl}?load=stages&latency=time`, { headers: { "accept-language": "en" } }),
      runEnv,
      fake,
      t0 + 40_000,
      fake.prove,
    )
    expect(viewSwitch.status).toBe(200)

    // Подробный отчёт /s/:token/report
    const repRes = await handle(
      new Request(`${shareUrl}/report`, { headers: { "accept-language": "en" } }),
      runEnv,
      fake,
      t0 + 40_000,
      fake.prove,
    )
    expect(repRes.status).toBe(200)
    expect(repRes.headers.get("referrer-policy")).toBe("no-referrer")
    expect(repRes.headers.get("x-robots-tag")).toBe("noindex, nofollow")
    expect(repRes.headers.get("cache-control")).toBe("no-store, no-transform")
    expect(repRes.headers.get("content-security-policy")).toContain("script-src 'none'")
    const repHtml = await repRes.text()
    expect(repHtml).toContain(`href="${sharePath}"`)
    expect(repHtml).toContain("shop.example.com")
    expect(repHtml).toContain("/api/cart")
    expect(repHtml).not.toContain("/account/")
    expect(repHtml).not.toContain("/reports/")
    expect(repHtml).not.toContain("/cabinet.js")
    expect(repHtml).not.toContain("<script")
    expect(repHtml).not.toContain("<form")
    expect(repHtml).not.toContain("run_prev_secret_1234")
    expect(repHtml).not.toContain("Compared with an earlier run")
    expect(repHtml).not.toContain("p95 spread")
    expect(repHtml).not.toContain("once the key has at least three")
    expect(repHtml).not.toContain("Charged")
    expect(repHtml).not.toContain("of this key")
    expect(repHtml).not.toContain("automatic baseline")
    expect(repHtml).toContain("Another run loaded the same target at the same time.")

    // Share-токен не принимается ни на одном другом маршруте сервиса
    expect((await call(fake, "GET", `/runs/${id}`, { token, env: runEnv })).status).toBe(401)
    expect((await call(fake, "GET", "/me", { token, env: runEnv })).status).toBe(401)
    expect((await call(fake, "GET", `/reports/${id}`, { token, env: runEnv })).status).toBe(401)
    const cab = await handle(new Request(`${ORIGIN}/account/runs/${id}`), runEnv, fake, t0 + 40_000, fake.prove)
    const cabHtml = await cab.text()
    expect(cabHtml).not.toContain("Checkout flow")

    // Остановленный прогон со сводкой (и XSS в WebSocket tally) показывает отчёт и экранирует tally; без сводки — noAnalysis без цены
    const stoppedWithSummary = {
      ...genSummary,
      websocket: {
        sessions: 10,
        dropped: 0,
        messages: 50,
        connect_ms: { med: 5, p95: 10, p99: 15 },
        reply_ms: { med: 5, p95: 10, p99: 15 },
        session_ms: { avg: 100, med: 100, p95: 120 },
        tally: { '<img data-on-load="x">': 3 },
      },
    }
    await db
      .update(runs)
      .set({ status: "stopped", ...(await storeSummary(id, stoppedWithSummary)) })
      .where(eq(runs.id, id))
    const stoppedRunHtml = await (
      await handle(
        new Request(shareUrl, { headers: { "accept-language": "en" } }),
        runEnv,
        fake,
        t0 + 41_000,
        fake.prove,
      )
    ).text()
    expect(stoppedRunHtml).toContain(`href="${sharePath}/report"`)
    const stoppedRepHtml = await (
      await handle(
        new Request(`${shareUrl}/report`, { headers: { "accept-language": "en" } }),
        runEnv,
        fake,
        t0 + 41_000,
        fake.prove,
      )
    ).text()
    expect(stoppedRepHtml).toContain("&#60;img data-on-load=&#34;x&#34;&#62;: 3")
    expect(stoppedRepHtml).not.toContain('<img data-on-load="x">')

    await db.update(runs).set({ status: "stopped", summaryKey: null }).where(eq(runs.id, id))
    const noSumRepHtml = await (
      await handle(
        new Request(`${shareUrl}/report`, { headers: { "accept-language": "en" } }),
        runEnv,
        fake,
        t0 + 42_000,
        fake.prove,
      )
    ).text()
    expect(noSumRepHtml).toContain("This run has no analysis.")
    expect(noSumRepHtml).not.toContain("Charged")
  })

  it("живой поток /s/:token/live: обновление, переход в итог, завершённый прогон, отзыв/замена и maxMs", async () => {
    const { fake, runEnv, key, start } = await setup("sharelive1")
    const { id, token: runToken } = await start()
    expect((await call(fake, "GET", `/runs/${id}/job`, { token: runToken, now: t0, env: runEnv })).status).toBe(200)
    const shared = await call(fake, "POST", `/runs/${id}/share`, { token: key, body: {}, env: runEnv })
    const shareUrl = shared.body.url as string
    const token = new URL(shareUrl).pathname.slice("/s/".length)

    // Живая страница подключает только Datastar (без cabinet.js и без форм)
    const livePage = await handle(
      new Request(shareUrl, { headers: { "accept-language": "en" } }),
      runEnv,
      fake,
      t0 + 2_000,
      fake.prove,
    )
    expect(livePage.status).toBe(200)
    const liveCsp = livePage.headers.get("content-security-policy") ?? ""
    expect(liveCsp).toContain("script-src 'self' 'unsafe-eval'")
    expect(liveCsp).toContain("form-action 'none'")
    expect(liveCsp).not.toContain("accounts.google.com")
    const liveHtml = await livePage.text()
    expect(liveHtml).toContain("datastar-1.0.5.js")
    expect(liveHtml).not.toContain("/cabinet.js")
    expect(liveHtml).not.toContain("<form")

    // Пока прогон идёт, /s/:token/report показывает страницу ожидания со ссылкой на /s/:token и без цены
    const pendingRep = await handle(
      new Request(`${shareUrl}/report`, { headers: { "accept-language": "en" } }),
      runEnv,
      fake,
      t0 + 2_000,
      fake.prove,
    )
    expect(pendingRep.status).toBe(200)
    const pendingHtml = await pendingRep.text()
    expect(pendingHtml).toContain(`href="/s/${token}"`)
    expect(pendingHtml).not.toContain("Charged")
    expect(pendingHtml).not.toContain("/account/")

    // Поток SSE: с инъекцией короткого интервала (и cookie tz=Europe/Moscow в запросе — должна игнорироваться)
    const streamRes = await sharedLiveStream(
      {
        request: new Request(`${shareUrl}/live?interval=10`, {
          headers: { cookie: "tz=Europe/Moscow; lang=ru", "accept-language": "en" },
        }),
        env: runEnv,
        db: dbOf(runEnv.DB),
        origins: { api: ORIGIN, app: ORIGIN },
        launcher: fake.launcher,
        credits: fake.credits,
        now: t0 + 2_000,
        prove: fake.prove,
        defer: undefined,
        fetcher: fetch,
      },
      token,
      { intervalMs: 30 },
    )
    expect(streamRes.status).toBe(200)
    expect(streamRes.headers.get("content-type")).toBe("text/event-stream")
    expect(streamRes.headers.get("referrer-policy")).toBe("no-referrer")
    expect(streamRes.headers.get("x-robots-tag")).toBe("noindex, nofollow")

    const reader = streamRes.body!.getReader()
    const decoder = new TextDecoder()
    const readUntil = async (needle: string) => {
      let buf = ""
      for (let i = 0; i < 40; i++) {
        const chunk = await reader.read()
        if (chunk.done) break
        buf += decoder.decode(chunk.value, { stream: true })
        if (buf.includes(needle)) break
      }
      return buf
    }

    const initialChunk = await readUntil('id="run-body"')
    expect(initialChunk).toContain('<span class="tz">UTC</span>')
    expect(initialChunk).not.toContain("Europe/Moscow")

    // Завершаем прогон — поток присылает итоговый вид со ссылкой на /s/:token/report, пустой #run-live и закрывается
    expect(
      (
        await call(fake, "PUT", `/runs/${id}/result`, {
          token: runToken,
          now: t0 + 31_000,
          env: runEnv,
          body: genSummary,
        })
      ).status,
    ).toBe(200)
    let rest = ""
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      rest += decoder.decode(chunk.value, { stream: true })
    }
    expect(rest).toContain(`href="/s/${token}/report"`)
    expect(rest).toContain('<div id="run-live"></div>')

    // Открытие /s/:token/live для уже завершённого прогона шлёт один итоговый патч + пустой #run-live и закрывается
    const finishedStream = await handle(
      new Request(`${shareUrl}/live`, { headers: { "accept-language": "en" } }),
      runEnv,
      fake,
      t0 + 35_000,
      fake.prove,
    )
    expect(finishedStream.status).toBe(200)
    const finishedText = await finishedStream.text()
    expect(finishedText).toContain(`href="/s/${token}/report"`)
    expect(finishedText).toContain('<div id="run-live"></div>')

    // Отзыв во время открытого потока останавливает поток с нейтральным сообщением
    const activeRun = await start()
    expect(
      (await call(fake, "GET", `/runs/${activeRun.id}/job`, { token: activeRun.token, now: t0, env: runEnv })).status,
    ).toBe(200)
    const activeShare = await call(fake, "POST", `/runs/${activeRun.id}/share`, { token: key, body: {}, env: runEnv })
    const activeToken = new URL(activeShare.body.url as string).pathname.slice("/s/".length)
    const live2 = await sharedLiveStream(
      {
        request: new Request(`${activeShare.body.url}/live`, { headers: { "accept-language": "en" } }),
        env: runEnv,
        db: dbOf(runEnv.DB),
        origins: { api: ORIGIN, app: ORIGIN },
        launcher: fake.launcher,
        credits: fake.credits,
        now: t0 + 2_000,
        prove: fake.prove,
        defer: undefined,
        fetcher: fetch,
      },
      activeToken,
      { intervalMs: 30 },
    )
    const r2 = live2.body!.getReader()
    await r2.read()
    await call(fake, "DELETE", `/runs/${activeRun.id}/share`, { token: key, env: runEnv })
    let afterRevoke = ""
    for (;;) {
      const chunk = await r2.read()
      if (chunk.done) break
      afterRevoke += decoder.decode(chunk.value, { stream: true })
    }
    expect(afterRevoke).toContain('<div id="run-live"></div>')
    expect(afterRevoke).toContain("This link is no longer available.")

    // Истечение maxMs отправляет переподключение #run-live и закрывает поток
    const reopen = await call(fake, "POST", `/runs/${activeRun.id}/share`, { token: key, body: {}, env: runEnv })
    const reopenToken = new URL(reopen.body.url as string).pathname.slice("/s/".length)
    const liveMax = await sharedLiveStream(
      {
        request: new Request(`${reopen.body.url}/live`, { headers: { "accept-language": "en" } }),
        env: runEnv,
        db: dbOf(runEnv.DB),
        origins: { api: ORIGIN, app: ORIGIN },
        launcher: fake.launcher,
        credits: fake.credits,
        now: t0 + 2_000,
        prove: fake.prove,
        defer: undefined,
        fetcher: fetch,
      },
      reopenToken,
      { intervalMs: 30, maxMs: 0 },
    )
    const maxText = await liveMax.text()
    expect(maxText).toContain("mode replace")
    expect(maxText).toContain("data-init=\"@get(location.pathname + '/live' + location.search)\"")
  })

  it("rate limit: /s/:token/live считается по IP в своей корзине share:<ip> независимо от Authorization и не выбивает /s/:token и /cli/login", async () => {
    const { fake, runEnv, key, start } = await setup("sharerate1")
    const { id } = await start()
    const shared = await call(fake, "POST", `/runs/${id}/share`, { token: key, body: {}, env: runEnv })
    const shareUrl = shared.body.url as string

    const counts = new Map<string, number>()
    const limitedEnv = {
      ...runEnv,
      RUNS_LIMIT: {
        async limit({ key: k }: { key: string }) {
          const next = (counts.get(`runs:${k}`) ?? 0) + 1
          counts.set(`runs:${k}`, next)
          return { success: next <= 20 }
        },
      },
      API_LIMIT: {
        async limit({ key: k }: { key: string }) {
          const next = (counts.get(`api:${k}`) ?? 0) + 1
          counts.set(`api:${k}`, next)
          return { success: next <= 300 }
        },
      },
    } as unknown as typeof env

    const ip = "203.0.113.55"
    for (let i = 1; i <= 20; i++) {
      const res = await handle(
        new Request(`${shareUrl}/live`, { headers: { "cf-connecting-ip": ip, authorization: `Bearer fake-${i}` } }),
        limitedEnv,
        fake,
        t0 + i * 100,
        fake.prove,
      )
      expect(res.status).toBe(200)
      await res.body?.cancel()
    }
    const over = await handle(
      new Request(`${shareUrl}/live`, { headers: { "cf-connecting-ip": ip, authorization: "Bearer fake-21" } }),
      limitedEnv,
      fake,
      t0 + 2_100,
      fake.prove,
    )
    expect(over.status).toBe(429)
    const overBody = (await over.json()) as { error: { code: string; message: string; retry_after_s: number } }
    expect(overBody.error.code).toBe("rate_limited")
    expect(overBody.error.message).toContain("Too many live report connections")
    expect(overBody.error.retry_after_s).toBe(60)
    expect(counts.get(`runs:share:${ip}`)).toBe(21)

    // GET /s/:token и POST /cli/login с того же IP продолжают проходить
    const stillPage = await handle(
      new Request(shareUrl, { headers: { "cf-connecting-ip": ip } }),
      limitedEnv,
      fake,
      t0 + 2_200,
      fake.prove,
    )
    expect(stillPage.status).toBe(200)
    const cliLogin = await handle(
      new Request(`${ORIGIN}/cli/login`, {
        method: "POST",
        headers: { "cf-connecting-ip": ip, "content-type": "application/json" },
        body: JSON.stringify({ label: "dev" }),
      }),
      limitedEnv,
      fake,
      t0 + 2_300,
      fake.prove,
    )
    expect(cliLogin.status).toBe(201)
  })
})

describe("run-share: кабинет (/account/runs/:id и /account/runs)", () => {
  it("владелец включает, видит метку в списке (без токена), заменяет и отзывает ссылку; CSRF/сессия/private_reports", async () => {
    const { fake, runEnv, page, start } = await setup("sharecab1")
    const { id } = await start()

    // До включения: кнопка Поделиться вне #run-body
    const beforeHtml = await (await page("GET", `/account/runs/${id}`)).text()
    expect(beforeHtml).toContain('id="run-share"')
    expect(beforeHtml.indexOf('id="run-share"')).toBeLessThan(beforeHtml.indexOf('id="run-body"'))
    expect(beforeHtml).toContain(`action="/account/runs/${id}/share"`)
    // Ссылка — в поповере за иконкой, форма меняет #run-share на месте (cabinet.js, data-inplace).
    expect(beforeHtml).toMatch(/<details class="view-menu share-pop">/)
    expect(beforeHtml).toContain(`action="/account/runs/${id}/share" data-inplace="run-share"`)

    // Чужой Origin, без Origin и истёкшая сессия
    expect((await page("POST", `/account/runs/${id}/share`, { origin: "https://evil.example" })).status).toBe(403)
    expect((await page("POST", `/account/runs/${id}/share`)).status).toBe(403)
    const stale = await page("POST", `/account/runs/${id}/share`, { origin: ORIGIN, cookie: "" })
    expect(stale.status).toBe(401)
    expect(await stale.text()).toContain(`href="/account/runs/${id}"`)

    // ETag списка до шаринга
    const listBefore = await page("GET", "/account/runs")
    const etagBefore = listBefore.headers.get("etag")!
    expect(await listBefore.text()).not.toContain("по ссылке")

    // Включаем доступ
    const enabled = await page("POST", `/account/runs/${id}/share`, { origin: ORIGIN })
    expect(enabled.status).toBe(303)
    expect(enabled.headers.get("location")).toBe(`/account/runs/${id}`)
    expect(enabled.headers.get("cache-control")).toBe("no-store")

    const afterHtml = await (await page("GET", `/account/runs/${id}`)).text()
    const match1 = new RegExp(`${ORIGIN}/s/([A-Za-z0-9_-]{32,64})`).exec(afterHtml)
    expect(match1).not.toBeNull()
    const token1 = match1![1]!
    expect(afterHtml).toContain(`data-copy="${ORIGIN}/s/${token1}"`)
    expect(afterHtml).toContain(`action="/account/runs/${id}/share/rotate"`)
    expect(afterHtml).toContain(`action="/account/runs/${id}/share/revoke" data-inplace="run-share"`)

    // В /account/runs появилась метка «по ссылке», без токена, ETag обновился
    const listAfter = await page("GET", "/account/runs", { "if-none-match": etagBefore })
    expect(listAfter.status).toBe(200)
    const listAfterHtml = await listAfter.text()
    expect(listAfterHtml).toContain("по ссылке")
    expect(listAfterHtml).not.toContain(token1)

    // Заменяем ссылку
    const rotated = await page("POST", `/account/runs/${id}/share/rotate`, { origin: ORIGIN })
    expect(rotated.status).toBe(303)
    const rotatedHtml = await (await page("GET", `/account/runs/${id}`)).text()
    const token2 = new RegExp(`${ORIGIN}/s/([A-Za-z0-9_-]{32,64})`).exec(rotatedHtml)![1]!
    expect(token2).not.toBe(token1)
    expect((await handle(new Request(`${ORIGIN}/s/${token1}`), runEnv, fake, t0 + 5_000, fake.prove)).status).toBe(404)
    expect((await handle(new Request(`${ORIGIN}/s/${token2}`), runEnv, fake, t0 + 5_000, fake.prove)).status).toBe(200)

    // Отзываем ссылку
    const revoked = await page("POST", `/account/runs/${id}/share/revoke`, { origin: ORIGIN })
    expect(revoked.status).toBe(303)
    expect((await handle(new Request(`${ORIGIN}/s/${token2}`), runEnv, fake, t0 + 6_000, fake.prove)).status).toBe(404)
    expect(await (await page("GET", "/account/runs")).text()).not.toContain("по ссылке")

    // Чужой пользователь → 404
    const other = await setup("sharecabother1")
    expect((await other.page("POST", `/account/runs/${id}/share`, { origin: ORIGIN })).status).toBe(404)

    // private_reports: нет блока и 409 на прямой POST
    const priv = await setup("sharecabpriv1", { private_reports: true })
    const { id: privId } = await priv.start()
    expect(await (await priv.page("GET", `/account/runs/${privId}`)).text()).not.toContain('id="run-share"')
    expect((await priv.page("POST", `/account/runs/${privId}/share`, { origin: ORIGIN })).status).toBe(409)
    expect((await priv.page("POST", `/account/runs/${privId}/share/rotate`, { origin: ORIGIN })).status).toBe(409)
  })
})
