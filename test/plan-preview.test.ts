import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { count, eq } from "drizzle-orm"
import { keys, runs } from "../src/db"
import { balanceOf, call, db, fakeLauncher, issueKey, type Fake } from "./helpers"
import { plan } from "./plan-fixture"

// scenario-funnel, задача 3: POST /plans/preview и объекты R2 plans/<key_id>/<digest>.

const preview = (fake: Fake, key: string, body: unknown) => call(fake, "POST", "/plans/preview", { token: key, body })
const stored = async (keyId: string, digest = "digest-preview-v1") => ({
  model: await (await env.REPORTS.get(`plans/${keyId}/${digest}.json`))?.text(),
  request: await (await env.REPORTS.get(`plans/${keyId}/${digest}.request.json`))?.text(),
})

describe("POST /plans/preview", () => {
  it("ничего не стоит: ссылка и срок, модель вида, полный запрос; в D1 только last_plan_*", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const balance = await balanceOf(key_id)
    const res = await preview(fake, key, { spec: plan(), region: "fra" })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.url).toMatch(/\/account\/plans\/digest-preview-v1$/)
    expect(res.body.request_kept).toBe(true)
    expect(Date.parse(res.body.expires_at as string) - Date.now()).toBeGreaterThan(29 * 86_400_000)
    expect(await balanceOf(key_id)).toBe(balance)
    expect((await db.select({ n: count() }).from(runs).where(eq(runs.keyId, key_id)).get())?.n).toBe(0)
    expect(fake.state.started.length).toBe(0)
    const keyRow = await db.select({ lastPlanDigest: keys.lastPlanDigest }).from(keys).where(eq(keys.id, key_id)).get()
    expect(keyRow?.lastPlanDigest).toBe("digest-preview-v1")
    const { model, request } = await stored(key_id)
    const parsed = JSON.parse(model!)
    expect(parsed).toMatchObject({ digest: "digest-preview-v1", title: "Shop", request_kept: true })
    expect(parsed.graph.workflows[0].phases[0].rateMilli).toBe(20000)
    expect(model).not.toContain("/api/cart")
    expect(JSON.parse(request!).spec.loadPlanDigest).toBe("digest-preview-v1")
  })

  it("секрет в заголовке и тело: модель без заголовка, тела и выражения, полного запроса нет", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const body = { kind: "json", value: { item: 1 } }
    const res = await preview(fake, key, {
      spec: plan({ headers: { Authorization: "Bearer ${secret}" }, body, requiredSecretEnv: ["CAPACITYLAB_SECRET_1"] }),
      region: "fra",
    })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.request_kept).toBe(false)
    const { model, request } = await stored(key_id)
    expect(model).not.toContain("Authorization")
    expect(model).not.toContain("${secret}")
    expect(model).not.toContain('"item"')
    expect(request).toBeUndefined()
  })

  it("буквальный токен в заголовке или пароль в теле — полного запроса нет, значения нигде нет", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    expect(
      (await preview(fake, key, { spec: plan({ headers: { "X-Api-Token": "abc123" } }), region: "fra" })).body
        .request_kept,
    ).toBe(false)
    let objects = await stored(key_id)
    expect(objects.request).toBeUndefined()
    expect(objects.model).not.toContain("abc123")
    // Повтор того же digest с безопасным планом перезаписывает модель и кладёт запрос; снова с паролем — запрос убран.
    expect((await preview(fake, key, { spec: plan(), region: "fra" })).body.request_kept).toBe(true)
    expect((await stored(key_id)).request).toBeDefined()
    const login = { kind: "json", value: { login: "demo", password: "hunter2" } }
    expect((await preview(fake, key, { spec: plan({ body: login }), region: "fra" })).body.request_kept).toBe(false)
    objects = await stored(key_id)
    expect(objects.request).toBeUndefined()
    expect(objects.model).not.toContain("hunter2")
    // Тело не JSON и не форма — не разобрать, не храним.
    expect(
      (await preview(fake, key, { spec: plan({ body: { kind: "text", value: "x" } }), region: "fra" })).body
        .request_kept,
    ).toBe(false)
  })

  it("secrets → 400; private_reports → 403; без ключа 401; ничего не сохранено", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const refused = await preview(fake, key, {
      spec: plan({ digest: "digest-secret" }),
      region: "fra",
      secrets: { token: "t" },
    })
    expect(refused.status).toBe(400)
    expect(refused.body.error.code).toBe("secrets_not_accepted")
    expect((await stored(key_id, "digest-secret")).model).toBeUndefined()
    const priv = await issueKey(fake, { private_reports: true })
    const privRes = await preview(fake, priv.key, { spec: plan(), region: "fra" })
    expect(privRes.status).toBe(403)
    expect(privRes.body.error.code).toBe("private_reports")
    expect((await stored(priv.key_id)).model).toBeUndefined()
    expect((await call(fake, "POST", "/plans/preview", { body: { spec: plan(), region: "fra" } })).status).toBe(401)
  })

  it("тот же digest у другого ключа — свой объект; план сверх лимитов — та же ошибка, что у POST /runs", async () => {
    const fake = fakeLauncher()
    const a = await issueKey(fake)
    const b = await issueKey(fake)
    await preview(fake, a.key, { spec: plan(), region: "fra" })
    const before = (await stored(a.key_id)).model
    expect((await stored(b.key_id)).model).toBeUndefined()
    await preview(fake, b.key, { spec: plan(), region: "fra" })
    expect((await stored(b.key_id)).model).toBeDefined()
    expect((await stored(a.key_id)).model).toBe(before)

    const small = await issueKey(fake, { max_rps: 5 })
    const big = { spec: plan({ digest: "digest-big" }), region: "fra" }
    const viaPreview = await preview(fake, small.key, big)
    const viaRun = await call(fake, "POST", "/runs", {
      token: small.key,
      body: big,
      headers: { "idempotency-key": "big" },
    })
    expect(viaPreview.status).toBe(viaRun.status)
    expect(viaPreview.body.error.code).toBe(viaRun.body.error.code)
  })
})
