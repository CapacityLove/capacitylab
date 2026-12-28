import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { handle } from "../src/app"
import {
  latencyLines,
  liveSeries,
  loadLayers,
  loadTotal,
  OTHER_LAYER,
  searchPlan,
  summarySeries,
} from "../shared/analysis/views/series"
import { planCurve } from "../shared/analysis/views/run"
import { eq } from "drizzle-orm"
import { runs } from "../src/db"
import {
  call,
  chartOf,
  chartsOf,
  db,
  fakeLauncher,
  issueKey,
  ORIGIN,
  seriesNamesOf,
  summary,
  specPatched,
  signedIn,
  linkUser,
} from "./helpers"

// live-series, задача 5: ряды на странице прогона — цифры хода, «Нагрузка» по разрезам, p95 операций, план поиска.
const t0 = 1_800_000_000_000

const step = (stepId: string, operationId: string) => ({ stepId, operationId })
const workflow = (
  id: string,
  name: string,
  steps: ReturnType<typeof step>[],
  role: "load" | "background" = "load",
) => ({
  id,
  deploymentId: "target",
  operationId: steps[0]!.operationId,
  program: { id, name, steps },
  role,
  arrivals: { kind: "open" },
  phases: [
    {
      id: "s1",
      startsAfterSeconds: 0,
      durationSeconds: 120,
      startRateMilli: 10_000,
      rateMilli: 10_000,
    },
  ],
  maxInFlight: 40,
  drainSeconds: 10,
})

const plan = () => ({
  schema: "capacitylab.load-plan/1",
  compilerVersion: "test-1",
  loadPlanDigest: "digest-series-v1",
  targets: { target: "https://shop.example.com/" },
  operations: [
    { id: "card", name: "Карточка", method: "GET", path: "/product/{id}", headers: {} },
    { id: "card_search", name: "Карточка из поиска", method: "GET", path: "/product/{id}", headers: {} },
    { id: "pay", name: "Оплата", method: "POST", path: "/pay", headers: {} },
  ],
  requiredSecretEnv: [],
  secrets: [],
  correlation: {
    profile: "capacitylab_target_telemetry",
    traceContext: "w3c",
    loadRunIdHeader: "x-capacitylab-load-run-id",
  },
  workflows: [
    workflow("browse", "Просмотр каталога", [step("a", "card"), step("b", "card_search")]),
    workflow("buy", "Покупка", [step("a", "card"), step("b", "pay")]),
    workflow("sync", "Синхронизация", [step("a", "pay")], "background"),
  ],
})

async function setup(name: string, cookieExtra = "") {
  const fake = fakeLauncher()
  const runEnv = env
  const issued = await issueKey(fake, { max_duration_s: 600 })
  const linked = await linkUser(fake, issued.key_id, `user_${name}`)
  expect(linked.status, JSON.stringify(linked.body)).toBe(200)
  const cookie = `${await signedIn(name)}${cookieExtra}`
  const page = async (path: string) =>
    (
      await handle(
        new Request(`${ORIGIN}${path}`, { headers: { cookie, "accept-language": "ru" } }),
        runEnv,
        fake,
        t0 + 2_000,
        fake.prove,
      )
    ).text()
  const run = await call(fake, "POST", "/runs", {
    token: issued.key,
    body: { spec: plan(), region: "fra" },
    headers: { "idempotency-key": `s-${Math.random()}` },
    env: runEnv,
    now: t0 - 1_000,
  })
  expect(run.status, JSON.stringify(run.body)).toBe(202)
  const id = run.body.id as string
  const token = fake.state.started.at(-1)!.runToken
  await call(fake, "GET", `/runs/${id}/job`, { token, now: t0, env: runEnv })
  const progress = (body: Record<string, unknown>, at: number) =>
    call(fake, "PUT", `/runs/${id}/progress`, {
      token,
      env: runEnv,
      now: t0 + at,
      body: { schema: "capacitylab.progress/2", in_flight: 7, ...body },
    })
  const result = (body: unknown) =>
    call(fake, "PUT", `/runs/${id}/result`, { token, env: runEnv, now: t0 + 200_000, body })
  return { id, page, progress, result }
}

/** Снимок на секунде `s`: browse 14/s, buy 6/s, всего 2731 на 120-й секунде. */
const snapshot = (s: number) => ({
  elapsed_s: s,
  iterations: 2731 - (120 - s) * 20,
  sent: (2731 - (120 - s) * 20) * 2,
  failed: 0,
  p99_ms: 300,
  transactions_total: 2731 - (120 - s) * 20,
  transactions: [
    { workflow: "browse", iterations: 1911 - (120 - s) * 14 },
    { workflow: "buy", iterations: 820 - (120 - s) * 6 },
  ],
  operations: [
    { operation: "card", sent: s * 20, failed: 0, recent_p95_ms: 41, p50_ms: 12, p95_ms: 41, p99_ms: 77, max_ms: 120 },
    { operation: "pay", sent: s * 6, failed: 0, recent_p95_ms: 90, p50_ms: 30, p95_ms: 90, p99_ms: 140, max_ms: 300 },
  ],
})

describe("страница прогона по рядам", () => {
  it("A search while it runs: «Сейчас 20 TPS», «Транзакций 2 731», стопка транзакций, таблица p50/p95/p99", async () => {
    const { id, page, progress } = await setup("seriesview1")
    for (let s = 110; s <= 120; s++) expect((await progress(snapshot(s), s * 100)).status).toBe(200)
    const html = await page(`/account/runs/${id}`)
    const figures = html.slice(html.indexOf('class="figures"'), html.indexOf("</dl>", html.indexOf('class="figures"')))
    expect(figures).toContain("Сейчас")
    expect(figures).toMatch(/20\s*TPS/)
    expect(figures).toContain("Транзакций")
    expect(figures).toMatch(/2\s731/)
    expect(figures).toContain("В полёте")
    // Стопка: слой «Просмотр каталога» нарисован раньше (снизу) «Покупки».
    const load = seriesNamesOf(chartOf(html, "load"))
    expect(load.indexOf("Просмотр каталога")).toBeGreaterThanOrEqual(0)
    expect(load.indexOf("Просмотр каталога")).toBeLessThan(load.indexOf("Покупка"))
    expect(load).toContain("факт, всего")
    // Ручки в ходе — из операций спеки: метод и путь из плана; данные всех разрезов уже на странице.
    expect(seriesNamesOf(chartOf(html, "load", { loadCut: "handles" }))).toEqual(
      expect.arrayContaining(["GET /product/{id}", "POST /pay"]),
    )
    const handles = await page(`/account/runs/${id}?load_cut=handles`)
    expect(chartsOf(handles).view?.loadCut).toBe("handles")
    // Таблица из последнего снимка: у «Карточки» p50 12, p95 41, p99 77 мс.
    const table = html.slice(html.indexOf("<table"), html.indexOf("</table>"))
    const card = table.slice(table.indexOf("Карточка"), table.indexOf("</tr>", table.indexOf("Карточка")))
    for (const ms of ["12", "41", "77"]) expect(card).toMatch(new RegExp(`>${ms}(\\s|&nbsp;| )?(мс)?<`))
  })

  it("поиск до первой закрытой ступени — без плана пунктиром ни в одном разрезе", async () => {
    const { id, page, progress } = await setup("seriesview4")
    await db
      .update(runs)
      .set({ spec: await specPatched(id, (spec) => ({ ...spec, search: true })) })
      .where(eq(runs.id, id))
    for (let s = 110; s <= 115; s++) await progress(snapshot(s), s * 100)
    for (const cut of ["", "?load_cut=operations"]) {
      const html = await page(`/account/runs/${id}${cut}`)
      expect(seriesNamesOf(chartOf(html, "load"))).toContain("факт, всего")
      expect(seriesNamesOf(chartOf(html, "load"))).not.toContain("план")
    }
    // Обычный прогон — с планом.
    const plain = await setup("seriesview5")
    for (let s = 110; s <= 115; s++) await plain.progress(snapshot(s), s * 100)
    expect(seriesNamesOf(chartOf(await plain.page(`/account/runs/${plain.id}`), "load"))).toContain("план")
  })

  it("Load in transactions per minute: «Сейчас 1 200 TPM»", async () => {
    const { id, page, progress } = await setup("seriesview2", "; units=tpm")
    for (let s = 110; s <= 120; s++) await progress(snapshot(s), s * 100)
    const html = await page(`/account/runs/${id}`)
    expect(html).toMatch(/1\s200\s*TPM/)
  })

  it("An old run: без рядов — общая линия, медиана и p99 во времени, как раньше", async () => {
    const { id, page, progress, result } = await setup("seriesview3")
    await progress({ elapsed_s: 5, iterations: 50, sent: 100, failed: 0, p99_ms: 300 }, 500)
    const live = await page(`/account/runs/${id}`)
    expect(live).toMatch(/RPS/)
    expect(live).not.toContain("Транзакций")
    expect(live).not.toContain("факт, всего")
    expect((await result(summary)).status).toBe(200)
    const html = await page(`/account/runs/${id}?load=time&latency=time`)
    expect(html).not.toContain("факт, всего")
    expect(seriesNamesOf(chartOf(html, "load"))).toEqual(["План", "Факт"])
  })
})

describe("модель рядов", () => {
  const header = { workflows: ["browse", "buy"], operations: ["card", "card_search", "pay"] }
  const point = (t: number, card: number, cardSearch: number, p95: number[]) => ({
    t_s: t,
    seconds: 1,
    sent: card + cardSearch + 5,
    failed: 0,
    rps: 0,
    med_ms: 10,
    p99_ms: 50,
    in_flight: 1,
    tx_total: 12,
    tx: [8, 3],
    op_sent: [card, cardSearch, 5],
    op_failed: [0, 0, 0],
    op_p95_ms: p95,
  })
  const final = summarySeries({
    timeline: [point(0, 10, 4, [30, 40, 50]), point(1, 12, 0, [31, 0, 52]), point(2, 9, 6, [32, 41, 51])],
    timeline_series: header,
  } as never)!

  it("The load by handles: одна серия GET /product/{id} — сумма двух операций в каждой точке", () => {
    const handleOf = (op: string) => (op === "pay" ? "POST /pay" : "GET /product/{id}")
    const handles = loadLayers(final, "handles", handleOf)
    const ops = loadLayers(final, "operations", handleOf)
    const product = handles.find((l) => l.key === "GET /product/{id}")!
    expect(handles.map((l) => l.key)).toEqual(["GET /product/{id}", "POST /pay"])
    product.values.forEach((p, i) => expect(p.v).toBeCloseTo(ops[0]!.values[i]!.v + ops[1]!.values[i]!.v))
  })

  it("«Прочие»: транзакции вне рядов — отдельным слоем, всего = сумма слоёв", () => {
    const layers = loadLayers(final, "transactions", () => undefined)
    expect(layers.map((l) => l.key)).toEqual(["browse", "buy", OTHER_LAYER])
    const total = loadTotal(final, "transactions")
    total.forEach((p, i) => expect(layers.reduce((s, l) => s + l.values[i]!.v, 0)).toBeCloseTo(p.v))
  })

  it("линия p95 рвётся там, где операция в точке ничего не отправила; в ходе — где недавний p95 0", () => {
    expect(latencyLines(final)[1]!.values.map((p) => p.v)).toEqual([40, null, 41])
    const live = liveSeries({ series: header, points: [point(0, 1, 1, [30, 0, 50]), point(1, 1, 1, [31, 44, 0])] })!
    expect(latencyLines(live)[1]!.values.map((p) => p.v)).toEqual([null, 44])
    expect(latencyLines(live)[2]!.values.map((p) => p.v)).toEqual([50, null])
  })

  it("план поиска — цели закрытых ступеней; до первой закрытой — пусто", () => {
    expect(searchPlan([], 30)).toEqual([])
    const curve = searchPlan([{ start_s: 0, duration_s: 10, rps: 10, next_rps: 20 }], 15)
    expect(curve.some((p) => p.v === 10)).toBe(true)
    expect(curve.some((p) => p.v === 20)).toBe(true)
  })

  it("пауза поиска после fail — план падает в 0, как факт", () => {
    const curve = searchPlan([
      { start_s: 0, duration_s: 15, rps: 320, next_rps: 240, pause_s: 10 },
      { start_s: 25, duration_s: 15, rps: 240 },
    ])
    expect(curve.filter((p) => p.t > 15 && p.t < 25)).toEqual([])
    expect(curve).toContainEqual({ t: 15, v: 0 })
    expect(curve).toContainEqual({ t: 25, v: 0 })
    expect(curve.at(-1)).toEqual({ t: 40, v: 240 })
  })

  it("план в TPS — итерации без умножения на шаги и без фоновых workflow", () => {
    const spec = {
      workflows: [
        { id: "browse", steps: 2 },
        { id: "sync", steps: 1, background: true },
      ],
      schedule: [
        {
          id: "browse",
          role: "load" as const,
          phases: [{ startsAfterSeconds: 0, durationSeconds: 10, startRateMilli: 4000, rateMilli: 4000 }],
        },
        {
          id: "sync",
          role: "background" as const,
          phases: [{ startsAfterSeconds: 0, durationSeconds: 10, startRateMilli: 1000, rateMilli: 1000 }],
        },
      ],
    }
    expect(Math.max(...planCurve(spec as never, null, "tps").map((p) => p.v))).toBe(4)
    expect(Math.max(...planCurve(spec as never, null, "rps").map((p) => p.v))).toBe(8)
    expect(Math.max(...planCurve(spec as never, null).map((p) => p.v))).toBe(9)
  })
})
