import { env } from "cloudflare:workers"
import { histogramOf } from "../shared/analysis/histogram"
import { describe, expect, it } from "vitest"
import { handle } from "../src/app"
import { runs } from "../src/db"
import {
  addSchedule,
  call,
  chartOf,
  completePlan,
  db,
  type Fake,
  fakeLauncher,
  issueKey,
  ORIGIN,
  seriesNamesOf,
  summary,
  signedIn,
  linkUser,
} from "./helpers"

// Вид прогона /account/runs/:id (ssr-cabinet, задача 6).
const t0 = 1_800_000_000_000

const plan = () =>
  completePlan({
    schema: "capacitylab.load-plan/1",
    compilerVersion: "test-1",
    loadPlanDigest: "digest-view-v1",
    targets: { target: "https://shop.example.com/" },
    operations: [{ id: "op_cart", method: "GET", path: "/api/cart", headers: {} }],
    requiredSecretEnv: [],
    secrets: [],
    correlation: {
      profile: "capacitylab_target_telemetry",
      traceContext: "w3c",
      loadRunIdHeader: "x-capacitylab-load-run-id",
    },
    workflows: [
      {
        id: "browse",
        deploymentId: "target",
        operationId: "op_cart",
        program: { id: "browse", name: "Browse cart", steps: [{ stepId: "step1", operationId: "op_cart" }] },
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
  })

async function setup(name: string, keyOptions: Record<string, unknown> = {}) {
  const fake = fakeLauncher()
  const runEnv = env
  const issued = await issueKey(fake, keyOptions)
  await linkUser(fake, issued.key_id, `user_${name}`)
  const cookie = await signedIn(name)
  const page = (method: string, path: string, headers: Record<string, string> = {}) =>
    handle(
      new Request(`${ORIGIN}${path}`, { method, headers: { cookie, "accept-language": "ru", ...headers } }),
      runEnv,
      fake,
      t0 + 2_000,
      fake.prove,
    )
  const start = async (now = t0 - 1_000, extra: Record<string, unknown> = {}) => {
    const run = await call(fake, "POST", "/runs", {
      token: issued.key,
      body: { spec: plan(), region: "fra", ...extra },
      headers: { "idempotency-key": `v-${Math.random()}` },
      env: runEnv,
      now,
    })
    expect(run.status, JSON.stringify(run.body)).toBe(202)
    return { id: run.body.id as string, token: fake.state.started.at(-1)!.runToken }
  }
  return { fake, runEnv, page, start, cookie, ...issued }
}

const claim = (fake: Fake, runEnv: typeof env, id: string, token: string, now = t0) =>
  call(fake, "GET", `/runs/${id}/job`, { token, now, env: runEnv })

describe("вид прогона", () => {
  it("план до трафика: плановая кривая без линии факта и кнопка остановки", async () => {
    const { page, start } = await setup("viewplan1")
    const { id } = await start()
    const response = await page("GET", `/account/runs/${id}`)
    expect(response.status).toBe(200)
    expect(response.headers.get("content-security-policy")).toContain("'unsafe-eval'")
    const html = await response.text()
    expect(seriesNamesOf(chartOf(html, "load"))).toEqual(["План"])
    expect(html).toContain('data-echart="load"')
    expect(html).toContain(`action="/account/runs/${id}/stop"`)
    expect(html).toContain("datastar-1.0.5.js")
  })

  it("остановка формой: чужой Origin — 403, своя — 303 и «останавливается»", async () => {
    const { fake, runEnv, page, start } = await setup("viewstop1")
    const { id, token } = await start()
    expect((await claim(fake, runEnv, id, token)).status).toBe(200)
    expect((await page("POST", `/account/runs/${id}/stop`, { origin: "https://evil.example" })).status).toBe(403)
    // Сессия кончилась: 401 без остановки и страница со ссылкой обратно на прогон.
    const stale = await page("POST", `/account/runs/${id}/stop`, { origin: ORIGIN, cookie: "" })
    expect(stale.status).toBe(401)
    expect(await stale.text()).toContain(`href="/account/runs/${id}"`)
    expect(await (await page("GET", `/account/runs/${id}`)).text()).not.toContain("останавливается")
    const stopped = await page("POST", `/account/runs/${id}/stop`, { origin: ORIGIN })
    expect(stopped.status).toBe(303)
    expect(stopped.headers.get("location")).toBe(`/account/runs/${id}`)
    expect(await (await page("GET", `/account/runs/${id}`)).text()).toContain("останавливается")
  })

  it("итог: факт, ссылка на анализ, без остановки; чужой прогон — 404", async () => {
    const { fake, runEnv, page, start } = await setup("viewdone1")
    const { id, token } = await start()
    expect((await claim(fake, runEnv, id, token)).status).toBe(200)
    expect(
      (await call(fake, "PUT", `/runs/${id}/result`, { token, now: t0 + 31_000, env: runEnv, body: summary })).status,
    ).toBe(200)
    const html = await (await page("GET", `/account/runs/${id}`)).text()
    // Итог без слова статуса: вердикт и ряд цифр.
    expect(html).not.toContain('<p class="muted">готов</p>')
    expect(html).toContain('class="figures"')
    expect(html).toContain("<dt>Выдержано</dt>")
    expect(html).toContain(`href="/reports/${id}"`)
    expect(html).not.toContain("/stop")

    const other = await setup("viewother1")
    expect((await other.page("GET", `/account/runs/${id}`)).status).toBe(404)
  })
})

describe("живой поток", () => {
  it("снимок → событие с фактом 10 запросов/s; итог → событие со ссылкой на анализ и конец", async () => {
    const { fake, runEnv, page, start } = await setup("viewlive1")
    const { id, token } = await start()
    expect((await claim(fake, runEnv, id, token)).status).toBe(200)
    const html = await (await page("GET", `/account/runs/${id}`)).text()
    expect(html).toContain(`data-init="@get(location.pathname + &#39;/live&#39; + location.search)"`)

    const live = await page("GET", `/account/runs/${id}/live?interval=100`)
    expect(live.headers.get("content-type")).toBe("text/event-stream")
    const reader = live.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    /** Читать поток, пока не придёт событие с `needle` (или поток не кончится). */
    const until = async (needle: string) => {
      while (!buffer.includes(needle)) {
        const { done, value } = await reader.read()
        if (done) return false
        buffer += decoder.decode(value)
      }
      const at = buffer.indexOf(needle)
      buffer = buffer.slice(buffer.indexOf("\n\n", at) + 2)
      return true
    }
    expect(await until('id="run-body"')).toBe(true)

    const snap = (elapsed_s: number, sent: number) => ({
      schema: "capacitylab.progress/2",
      elapsed_s,
      iterations: sent / 2,
      in_flight: 1,
      sent,
      failed: 0,
      p99_ms: 30,
    })
    await call(fake, "PUT", `/runs/${id}/progress`, { token, now: t0 + 2_000, env: runEnv, body: snap(2, 20) })
    await call(fake, "PUT", `/runs/${id}/progress`, { token, now: t0 + 6_000, env: runEnv, body: snap(6, 60) })
    expect(await until('"name":"Факт"')).toBe(true)
    // Ряд цифр хода: «В полёте» — сумма in_flight последних снимков частей (live-series, задача 1).
    expect(await (await page("GET", `/account/runs/${id}`)).text()).toContain("<dt>В полёте</dt><dd>1</dd>")

    expect(
      (await call(fake, "PUT", `/runs/${id}/result`, { token, now: t0 + 31_000, env: runEnv, body: summary })).status,
    ).toBe(200)
    expect(await until(`href="/reports/${id}"`)).toBe(true)
    expect(await until('<div id="run-live"></div>')).toBe(true)
    expect((await reader.read()).done).toBe(true)
  })
})

describe("анализ /reports/:id", () => {
  it("cookie владельца — анализ с первого ответа: план против факта, ступени × шаги, разделы отчёта", async () => {
    const { fake, runEnv, page, start } = await setup("analysisone1")
    const { id, token } = await start()
    expect((await claim(fake, runEnv, id, token)).status).toBe(200)
    const latency = { avg: 20, min: 5, med: 18, p90: 30, p95: 35, p99: 50, max: 90 }
    const step = (requests: number, p95: number) => ({
      operation: "op_cart",
      requests,
      failed: 0,
      latency_ms: { med: 10, p95 },
    })
    const stage = (stageId: string, rate: number, started: number, planned: number, p95: number) => ({
      id: stageId,
      duration_s: 15,
      start_rps: rate,
      target_rps: rate,
      requests: started,
      business_operations: started,
      failed_rate: 0,
      latency_ms: { med: 10, p95, p99: p95 * 1.5 },
      planned,
      unsent_dispatch: 0,
      unsent_slot: planned - started,
      steps: [step(started, p95)],
    })
    const v2 = {
      schema: "capacitylab.summary/2",
      precision: "exact",
      requests: 180,
      failed_rate: 0,
      rps_actual: 6,
      duration_s: 30,
      latency_ms: latency,
      statuses: { "2xx": 180 },
      business_operations: 180,
      unsent_dispatch: 0,
      unsent_slot: 45,
      stages: [stage("s1", 5, 75, 75, 20), stage("s2", 10, 105, 150, 60)],
      timeline: [0, 10, 20].map((t_s) => ({
        t_s,
        seconds: 10,
        sent: 60,
        failed: 0,
        rps: 6,
        med_ms: 10,
        p99_ms: 40,
        in_flight: 1,
      })),
    }
    const result = await call(fake, "PUT", `/runs/${id}/result`, { token, now: t0 + 31_000, env: runEnv, body: v2 })
    expect(result.status, JSON.stringify(result.body)).toBe(200)

    const response = await page("GET", `/reports/${id}`)
    expect(response.status).toBe(200)
    const html = await response.text()
    const load = chartOf(html, "load")
    expect(seriesNamesOf(load)).toEqual(["План", "Факт"])
    expect(load?.type === "time" ? load.shade?.length : 0).toBe(1)
    expect(html).toMatch(/data-echart="load"[^>]*><svg/)
    expect(html).toContain("Ступени × шаги")
    expect(html).toContain(`run ${id}`)
    expect(html).not.toContain("document.write")

    // Таблицы одним архивом (3.37): та же проверка владельца.
    expect(html).toContain(`href="/reports/${id}/tables.zip"`)
    const tables = await page("GET", `/reports/${id}/tables.zip`)
    expect(tables.headers.get("content-type")).toBe("application/zip")
    const archive = new TextDecoder().decode(await tables.arrayBuffer())
    for (const name of ["stages.csv", "timeline.csv", "verdict.csv"]) expect(archive).toContain(name)
    expect(archive).toContain("s2,15,10,10,105,105,0,")
    const chosen = await (await page("GET", `/reports/${id}?percentiles=50,99.9`)).text()
    expect(chosen).toContain("<th>p99.9</th>")
    expect(html).not.toContain("<th>p99.9</th>")
    expect((await page("GET", `/reports/${id}?percentiles=101`)).status).toBe(400)
    const stranger = await setup("analysistwo")
    expect((await stranger.page("GET", `/reports/${id}/tables.zip`)).status).toBe(404)
  })
})

/** Сводка v2 со ступенями 5/10/20 итераций/s и p95 операций. */
const v2Of = (p95: Record<string, number>, stageP95: [number, number, number]) => {
  const latency = { avg: 20, min: 5, med: 18, p90: 30, p95: 35, p99: 50, max: 90 }
  // Ответы ступени: 90 % заметно быстрее p95, 5 % на нём, 5 % медленнее — гистограмма, которой сравнение подтверждает сдвиг.
  const hist = (p: number, n: number) =>
    histogramOf(
      [
        [p * 600, Math.round(n * 0.9)],
        [p * 1000, Math.round(n * 0.05)],
        [p * 1600, n - Math.round(n * 0.9) - Math.round(n * 0.05)],
      ],
      7,
    )
  const stage = (id: string, rate: number, p: number) => ({
    id,
    duration_s: 10,
    start_rps: rate,
    target_rps: rate,
    requests: rate * 10,
    business_operations: rate * 10,
    failed_rate: 0,
    latency_ms: { med: 10, p95: p, p99: p * 1.5 },
    latency_hist: hist(p, rate * 10),
    planned: rate * 10,
    unsent_dispatch: 0,
    unsent_slot: 0,
  })
  return {
    schema: "capacitylab.summary/2",
    precision: "exact",
    requests: 350,
    failed_rate: 0,
    rps_actual: 11,
    duration_s: 30,
    latency_ms: latency,
    statuses: { "2xx": 350 },
    business_operations: 350,
    unsent_dispatch: 0,
    unsent_slot: 0,
    stages: [stage("s5", 5, stageP95[0]), stage("s10", 10, stageP95[1]), stage("s20", 20, stageP95[2])],
    operations: Object.entries(p95).map(([operation, p]) => ({
      operation,
      method: "GET",
      path: `/${operation}`,
      requests: 100,
      latency_ms: { med: p / 2, p95: p, p99: p * 1.5 },
    })),
  }
}

describe("сравнение /account/compare", () => {
  it("два ступенчатых прогона: по линии из трёх точек, изменение p95, пустая ячейка; 400, 409, 404", async () => {
    const ctx = await setup("compareone1")
    // Прогон за прогоном, без пересечения: b начинается после конца a (иначе пара несравнима — overlapped).
    const done = async (summaryBody: unknown, shift = 0) => {
      const { id, token } = await ctx.start(t0 - 1_000 + shift)
      expect((await claim(ctx.fake, ctx.runEnv, id, token, t0 + shift)).status).toBe(200)
      const r = await call(ctx.fake, "PUT", `/runs/${id}/result`, {
        token,
        now: t0 + 31_000 + shift,
        env: ctx.runEnv,
        body: summaryBody,
      })
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      return id
    }
    const a = await done(v2Of({ search: 200, home: 100 }, [80, 90, 150]))
    const b = await done(v2Of({ search: 260, cart: 40 }, [85, 95, 400]), 60_000)

    const response = await ctx.page("GET", `/account/compare?run=${a}&run=${b}`)
    expect(response.status).toBe(200)
    const html = await response.text()
    expect(html.match(/<circle cx="[\d.]+" cy="[\d.]+" r="3"><\/circle>/g)!.length).toBeGreaterThanOrEqual(6)
    expect(html).toContain("+30%")
    // home есть только в базе, cart — только в прогоне: у каждой пустая ячейка.
    // Операции нет в плане прогона (op_cart) — серая точка палитры (shared/views/units.ts).
    expect(html).toMatch(/<i style="background:#a3a3a3"><\/i>home<\/span><\/th><td>100<\/td><td><\/td>/)
    expect(html).toMatch(/<\/i>cart<\/span><\/th><td><\/td><td>40<\/td>/)
    // run-comparison: блок «Что изменилось» над кривой. Прогоны ступенчатые: p95 шагов всего прогона включает
    // перегрузку и не сравнивается, а удержание 20 it/s — да. Его рисует кривая ёмкости ниже: своего графика нет.
    expect(html).toContain("<h2>Что изменилось</h2>")
    expect(html).toContain("p95 на 20 TPS: 150 мс → 400 мс")
    expect(html).not.toContain("p95 search")
    expect(html).not.toMatch(/NaN/)
    // Страница b: база — a, тот же вывод в частоте кабинета, ссылка ведёт на сравнение пары.
    const runPage = await (await ctx.page("GET", `/account/runs/${b}`)).text()
    expect(runPage).toContain("Сравнение с прогоном")
    expect(runPage).toContain("p95 на 20 TPS: 150 мс → 400 мс")
    expect(runPage).toContain(`href="/account/compare?run=${a}&amp;run=${b}"`)
    expect(runPage).toContain('<svg class="diff-chart"')
    // Пара в обратном порядке — та же: база всегда более ранний.
    expect(await (await ctx.page("GET", `/account/compare?run=${b}&run=${a}`)).text()).toContain(
      "p95 на 20 TPS: 150 мс → 400 мс",
    )
    // c и d шли одновременно (allow_overlap): у пары overlapped оба — и база, и сам прогон; выводов нет, только предупреждение.
    const shift = 200_000
    const c = await ctx.start(t0 - 1_000 + shift, { allow_overlap: true })
    const d = await ctx.start(t0 + shift, { allow_overlap: true })
    for (const [run, body] of [
      [c, v2Of({ search: 200, home: 100 }, [80, 90, 150])],
      [d, v2Of({ search: 260, cart: 40 }, [85, 95, 400])],
    ] as const) {
      expect((await claim(ctx.fake, ctx.runEnv, run.id, run.token, t0 + shift + 500)).status).toBe(200)
      expect(
        (
          await call(ctx.fake, "PUT", `/runs/${run.id}/result`, {
            token: run.token,
            now: t0 + shift + 31_000,
            env: ctx.runEnv,
            body,
          })
        ).status,
      ).toBe(200)
    }
    const overlapped = await (await ctx.page("GET", `/account/compare?run=${c.id}&run=${d.id}`)).text()
    expect(overlapped).toContain("шёл одновременно с другим прогоном")
    expect(overlapped).not.toContain("Что изменилось")
    expect(overlapped).not.toContain("150 мс → 400 мс")

    // Списки прогонов и переключатель метрики; p99 — заголовки и столбцы по p99.
    expect(html).toContain('<form method="get" action="/account/compare" data-autosubmit="true">')
    expect(html).toContain(`href="/account/compare?run=${a}&amp;run=${b}&amp;metric=p99"`)
    const p99 = await (await ctx.page("GET", `/account/compare?run=${a}&run=${b}&metric=p99`)).text()
    expect(p99).toContain("p99 по операциям")
    expect(p99).toContain('<input type="hidden" name="metric" value="p99"/>')
    expect((await ctx.page("GET", `/account/compare?run=${a}`)).status).toBe(400)
    expect((await ctx.page("GET", `/account/compare?run=${a}&run=${a}`)).status).toBe(400)
    expect((await ctx.page("GET", `/account/compare?run=${a}&run=${b}&run=${a}`)).status).toBe(400)
    const running = await ctx.start()
    const busy = await ctx.page("GET", `/account/compare?run=${a}&run=${running.id}`)
    expect(busy.status).toBe(409)
    expect(await busy.text()).toContain(`/account/runs/${running.id}`)
    const other = await setup("comparetwo1")
    const foreign = await other.page("GET", `/account/compare?run=${a}&run=${b}`)
    expect(foreign.status).toBe(404)
    // Данных чужого прогона нет: ни строк операций, ни задержек (слово `search` есть в CSS поиска).
    const foreignHtml = await foreign.text()
    expect(foreignHtml).not.toMatch(/<\/i>search</)
    expect(foreignHtml).not.toContain(" ms</td>")
  })
})

describe("каркас кабинета", () => {
  it("панель: «Недавние», число запланированных, путь пропадает после не-smoke прогона", async () => {
    const ctx = await setup("shellone1")
    const first = await (await ctx.page("GET", "/account/plans")).text()
    expect(first).toContain('class="journey"')
    expect(first).toContain('aria-current="step"')
    expect(first).not.toContain("navRecent")
    expect(first).not.toContain("Недавние")
    expect(first).toContain('src="/cabinet.js"')

    await addSchedule({ id: "sch-a", keyId: ctx.key_id }, t0)
    await addSchedule({ id: "sch-b", keyId: ctx.key_id, status: "cancelled" }, t0)
    const { id, token } = await ctx.start()
    expect((await claim(ctx.fake, ctx.runEnv, id, token)).status).toBe(200)
    const running = await (await ctx.page("GET", "/account/plans")).text()
    expect(running).toContain("Недавние")
    expect(running).toContain(`href="/account/runs/${id}"`)
    expect(running).toMatch(/Расписание<\/span><span class="nav-badge">1<\/span>/)
    expect(running).toContain('class="journey"')

    const result = await call(ctx.fake, "PUT", `/runs/${id}/result`, {
      token,
      now: t0 + 31_000,
      env: ctx.runEnv,
      body: summary,
    })
    expect(result.status, JSON.stringify(result.body)).toBe(200)
    expect(await (await ctx.page("GET", "/account/plans")).text()).not.toContain('class="journey"')
    // Панель свёрнута cookie.
    expect(await (await ctx.page("GET", "/account/plans", { cookie: `${ctx.cookie}; nav=closed` })).text()).toContain(
      'class="side closed"',
    )
  })

  it("панель «Недавние»: без потолка в 5 прогонов, отдаёт чанками через GET /account/recent и изолирует чужие", async () => {
    const ctx = await setup("shellchunks")
    const other = await setup("shellother")
    const total = 37 // > RECENT_CHUNK (25): два чанка (25 + 12)
    const spec = JSON.stringify({ target_origin: ORIGIN, title: "Chunk run" })
    const doneRun = (
      id: string,
      keyId: string,
      idempotencyKey: string,
      runTokenHash: string,
      createdAt: number,
      seq: number,
    ) =>
      db.insert(runs).values({
        id,
        keyId,
        idempotencyKey,
        spec,
        targetOrigin: ORIGIN,
        title: "Chunk run",
        specHash: "h",
        rps: 1,
        price: 1,
        refunded: 0,
        status: "done",
        runTokenHash,
        createdAt,
        seq,
        chargedAt: 0,
      })
    for (let i = 1; i <= total; i++) {
      await doneRun(`run-c-${String(i).padStart(2, "0")}`, ctx.key_id, `ik-c-${i}`, `th-c-${i}`, t0 + i * 1000, i)
    }
    await doneRun("run-other-secret", other.key_id, "ik-other", "th-other", t0 + 999_000, 1)

    const initialHtml = await (await ctx.page("GET", "/account/plans")).text()
    const firstChunkIds = [...initialHtml.matchAll(/href="\/account\/runs\/(run-[^"]+)"/g)].map((m) => m[1])
    expect(firstChunkIds).toHaveLength(25)
    expect(firstChunkIds[0]).toBe("run-c-37")
    expect(firstChunkIds[24]).toBe("run-c-13")
    expect(initialHtml).toContain("data-recent-sentinel")
    const nextCursor = initialHtml.match(/data-recent-next="([^"]+)"/)?.[1]
    expect(nextCursor).toBe(`${t0 + 13 * 1000}:run-c-13`)

    // Второй (последний) чанк: оставшиеся 12 прогонов, без дублей и без x-next-cursor.
    const secondRes = await ctx.page("GET", `/account/recent?before=${encodeURIComponent(nextCursor!)}`)
    expect(secondRes.status).toBe(200)
    expect(secondRes.headers.get("x-next-cursor")).toBeNull()
    const secondHtml = await secondRes.text()
    const secondChunkIds = [...secondHtml.matchAll(/href="\/account\/runs\/(run-[^"]+)"/g)].map((m) => m[1])
    expect(secondChunkIds).toHaveLength(12)
    expect(secondChunkIds[0]).toBe("run-c-12")
    expect(secondChunkIds[11]).toBe("run-c-01")
    expect(secondHtml).not.toContain("run-other-secret")
    expect(initialHtml).not.toContain("run-other-secret")

    // Невалидный курсор — 400; без сессии — 401.
    expect((await ctx.page("GET", "/account/recent?before=not-a-cursor")).status).toBe(400)
    expect((await ctx.page("GET", "/account/recent", { cookie: "" })).status).toBe(401)
  })
})

/** Сводка со ступенями 5/10 и шагами: «search» растёт быстрее нагрузки, у «home» есть гистограмма. */
const stepSummary = () => {
  const latency = { avg: 20, min: 5, med: 18, p90: 30, p95: 35, p99: 50, max: 90 }
  const stage = (id: string, rate: number, search: number, home: number) => ({
    id,
    duration_s: 15,
    start_rps: rate,
    target_rps: rate,
    requests: rate * 15,
    business_operations: rate * 15,
    failed_rate: 0,
    latency_ms: { med: 10, p95: 40, p99: 60 },
    planned: rate * 15,
    unsent_dispatch: 0,
    unsent_slot: 0,
    steps: [
      { operation: "op_search", requests: rate * 15, failed: 0, latency_ms: { med: search / 2, p95: search } },
      { operation: "op_home", requests: rate * 15, failed: 0, latency_ms: { med: home / 2, p95: home } },
    ],
  })
  return {
    schema: "capacitylab.summary/2",
    precision: "exact",
    requests: 225,
    failed_rate: 0,
    rps_actual: 7.5,
    duration_s: 30,
    latency_ms: latency,
    statuses: { "2xx": 225 },
    business_operations: 225,
    unsent_dispatch: 0,
    unsent_slot: 0,
    stages: [stage("s5", 5, 100, 50), stage("s10", 10, 300, 55)],
    operations: [
      {
        operation: "op_search",
        method: "GET",
        path: "/search",
        requests: 150,
        latency_ms: { med: 100, p95: 300, p99: 400 },
      },
      // Корзина 9 при scale 0: верх 2^10 µs ≈ 1 мс.
      {
        operation: "op_home",
        method: "GET",
        path: "/home",
        requests: 75,
        latency_ms: { med: 25, p95: 55, p99: 70 },
        latency_hist: { scale: 0, offset: 8, counts: [10, 65] },
      },
    ],
    timeline: [0, 10, 20].map((t_s) => ({
      t_s,
      seconds: 10,
      sent: 75,
      failed: 0,
      rps: 7.5,
      med_ms: 10,
      p99_ms: 40,
      in_flight: 1,
    })),
  }
}

describe("прогон по макету", () => {
  const finished = async (name: string, keyOptions: Record<string, unknown> = {}) => {
    const ctx = await setup(name, keyOptions)
    const { id, token } = await ctx.start()
    expect((await claim(ctx.fake, ctx.runEnv, id, token)).status).toBe(200)
    const r = await call(ctx.fake, "PUT", `/runs/${id}/result`, {
      token,
      now: t0 + 31_000,
      env: ctx.runEnv,
      body: stepSummary(),
    })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    return { ...ctx, id }
  }

  it("итог: «Анализ» с выводом про операцию, время ответа по ступеням по умолчанию, вид в адресе", async () => {
    const { page, id } = await finished("runviewone1")
    const html = await (await page("GET", `/account/runs/${id}`)).text()
    expect(html).toContain("<h2>Анализ</h2>")
    expect(html).toContain("op_search: p95 100 мс → 300 мс, быстрее нагрузки")
    // По ступеням по умолчанию; данные вида во времени и по ручкам — в том же JSON, SVG — только выбранного вида.
    const latency = chartOf(html, "latency")
    expect(latency?.type).toBe("stages")
    expect(seriesNamesOf(latency)).toContain("op_search")
    expect(seriesNamesOf(chartOf(html, "latency", { latency: "time" }))).toEqual(["p50", "p99"])
    expect(seriesNamesOf(chartOf(html, "latency", { cut: "handles" }))).toContain("GET /search")
    expect(html.match(/data-echart="latency"/g)?.length).toBe(1)
    expect(html).toMatch(/data-echart="latency"[^>]*><svg[^]*?op_search/)
    expect(html).toContain(`href="/account/runs/${id}?latency=time"`)
    expect(html).toContain('data-param="latency" data-value="time" data-default="stages"')
    const byTime = await (await page("GET", `/account/runs/${id}?latency=time`)).text()
    expect(chartOf(byTime, "latency")?.type).toBe("time")
    const handles = await (await page("GET", `/account/runs/${id}?cut=handles`)).text()
    expect(handles).toContain("GET /search")
  })

  it("game-series: комнаты — игр в игре и ходов/с в «Нагрузке», ответ на ход ярко по ступеням и во времени", async () => {
    const ctx = await setup("rungameone1")
    const { id, token } = await ctx.start()
    expect((await claim(ctx.fake, ctx.runEnv, id, token)).status).toBe(200)
    const base = stepSummary()
    const ws = (p95: number) => ({
      sessions: 10,
      dropped: 0,
      messages: 100,
      connect_ms: { med: 5, p95: 9, p99: 9 },
      reply_ms: { med: p95 / 2, p95, p99: p95 },
      session_ms: { avg: 1000, med: 1000, p95: 1000 },
      moves: {
        play_card: {
          step: "play",
          sent: 5,
          replies: 5,
          unanswered: 0,
          reply_ms: { med: 1, p95: p95 * 3, p99: p95 * 3 },
        },
      },
    })
    const body = {
      ...base,
      stages: base.stages.map((stage, i) => ({ ...stage, websocket: ws(100 + 50 * i) })),
      timeline: base.timeline.map((p, i) => ({
        ...p,
        rooms: 4 + i,
        players: 40 + 10 * i,
        moves_sent: 20,
        messages: 300,
        reply_p95_ms: 120 + i,
        move_p95_ms: [900 + i],
      })),
      timeline_series: { workflows: [], operations: ["op_search"], moves: ["play_card"] },
    }
    const r = await call(ctx.fake, "PUT", `/runs/${id}/result`, { token, now: t0 + 31_000, env: ctx.runEnv, body })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const stages = await (await ctx.page("GET", `/account/runs/${id}`)).text()
    // По ступеням: ответ на ход и ход play_card — линии рядом с бледными шагами HTTP.
    const latency = chartOf(stages, "latency")
    expect(latency?.type).toBe("stages")
    const lines = latency?.type === "stages" ? (latency.series ?? []) : []
    expect(lines.map((l) => l.name)).toEqual(expect.arrayContaining(["play_card", "reply"]))
    expect(lines.some((l) => l.muted === true)).toBe(true)
    const rooms = chartOf(stages, "load")
    expect(seriesNamesOf(rooms)).toEqual(["комнат в игре"])
    expect(rooms?.type === "time" && rooms.series[0]!.step).toBe(true)
    expect(seriesNamesOf(chartOf(stages, "load-rate"))).toContain("ходов/с")
    const byTime = await (await ctx.page("GET", `/account/runs/${id}?latency=time`)).text()
    expect(seriesNamesOf(chartOf(byTime, "latency")).some((n) => n.includes("play_card"))).toBe(true)
  })

  it("таблица операций: столбцы, ≈ максимум из гистограммы, выбор столбцов в cookie", async () => {
    const { page, id, cookie } = await finished("runviewtwo2")
    const html = await (await page("GET", `/account/runs/${id}`)).text()
    // На всю ширину в обёртке со скроллом; все столбцы в разметке с классами, скрытых нет.
    expect(html).toContain('<div class="table-scroll"><table class="operations wide" data-op-table="true">')
    expect(html).toContain('<th class="col-rps">RPS</th>')
    expect(html).toContain('<td class="col-max">≈1</td>')
    const narrow = await (await page("GET", `/account/runs/${id}`, { cookie: `${cookie}; cols=p95` })).text()
    expect(narrow).toContain(
      '<table class="operations wide hide-requests hide-rps hide-errors hide-p50 hide-p99 hide-max" data-op-table="true">',
    )
    expect(narrow).toContain('<th class="col-rps">RPS</th>')
    expect(narrow).toContain('value="p95" checked')
  })

  it("ключ private_reports: без графиков, анализа и таблицы; сравнение — 404", async () => {
    const { page, id, start, fake, runEnv } = await finished("runviewpriv3", { private_reports: true })
    const html = await (await page("GET", `/account/runs/${id}`)).text()
    expect(html).not.toContain("<h2>Анализ</h2>")
    expect(html).not.toContain('class="chart')
    expect(html).not.toContain('<table class="operations">')
    expect(html).toContain("--report")
    const other = await start()
    expect((await claim(fake, runEnv, other.id, other.token)).status).toBe(200)
    expect(
      (
        await call(fake, "PUT", `/runs/${other.id}/result`, {
          token: other.token,
          now: t0 + 31_000,
          env: runEnv,
          body: stepSummary(),
        })
      ).status,
    ).toBe(200)
    expect((await page("GET", `/account/compare?run=${id}&run=${other.id}`)).status).toBe(404)
  })
})

describe("страница плана /account/plans/:digest", () => {
  it("владелец видит граф и нагрузку по плану; в «Недавних» план; чужой — 404; без предпросмотра — подсказка", async () => {
    const owner = await setup("planpageone1")
    const preview = await call(owner.fake, "POST", "/plans/preview", {
      token: owner.key,
      body: { spec: plan(), region: "fra" },
      env: owner.runEnv,
      now: t0,
    })
    expect(preview.status, JSON.stringify(preview.body)).toBe(200)
    const page = await owner.page("GET", "/account/plans/digest-view-v1")
    const html = await page.text()
    expect(page.status).toBe(200)
    expect(html).toContain("<h2>Сценарий</h2>")
    expect(html).toContain("Browse cart · 100% · 10 TPS")
    expect(html).toMatch(/<dt>Ступени<\/dt><dd>2<\/dd>/)
    expect(html).toMatch(/<dt>Цена<\/dt><dd>до \$\d+\.\d\d<\/dd>/)
    expect(html).toContain('class="new-plan"')
    // Smoke ещё нет: промпт «+ План» его не упоминает.
    expect(html).toContain("Build a LOAD/ folder for this project")
    // Последний план — он же Планы, переключатель ведёт туда же.
    const plans = await (await owner.page("GET", "/account/plans")).text()
    expect(plans).toContain("<h2>Сценарий</h2>")
    expect(plans).toContain('href="/account/plans?plan=transactions"')
    expect(plans).not.toContain('id="connect"')
    expect(html).toContain('href="/account/plans/digest-view-v1?plan=transactions"')
    expect(html).toContain('href="/account/plans/digest-view-v1"')
    // Оба вида нагрузки по плану в разметке: переключатель меняет их на месте (view-inplace).
    expect(html).toContain('<div class="view-variant" data-variant="plan=operations">')
    expect(html).toContain('<div class="view-variant" data-variant="plan=transactions" hidden="">')
    expect(html).toContain('data-param="plan" data-value="transactions" data-default="operations"')
    const transactions = await (await owner.page("GET", "/account/plans/digest-view-v1?plan=transactions")).text()
    expect(transactions).toContain(">TPS<")

    const other = await setup("planpagetwo2")
    const foreign = await other.page("GET", "/account/plans/digest-view-v1")
    expect(foreign.status).toBe(404)
    expect(await foreign.text()).toContain("хранится 30 дней")
  })

  it("после прогона: граф с фактом, у вида прогона тот же блок", async () => {
    const { fake, runEnv, page, start, key } = await setup("planpagethree3")
    expect(
      (
        await call(fake, "POST", "/plans/preview", {
          token: key,
          body: { spec: plan(), region: "fra" },
          env: runEnv,
          now: t0,
        })
      ).status,
    ).toBe(200)
    const { id, token } = await start()
    expect((await claim(fake, runEnv, id, token)).status).toBe(200)
    const stage = (stageId: string, rate: number) => ({
      id: stageId,
      duration_s: 15,
      start_rps: rate,
      target_rps: rate,
      requests: rate * 15,
      business_operations: rate * 15,
      failed_rate: 0,
      latency_ms: { med: 10, p95: 20, p99: 30 },
      planned: rate * 15,
      unsent_dispatch: 0,
      unsent_slot: 0,
    })
    const body = {
      schema: "capacitylab.summary/2",
      precision: "exact",
      requests: 225,
      failed_rate: 0,
      rps_actual: 7.5,
      duration_s: 30,
      latency_ms: { avg: 20, min: 5, med: 18, p90: 30, p95: 35, p99: 50, max: 90 },
      statuses: { "2xx": 225 },
      business_operations: 225,
      unsent_dispatch: 0,
      unsent_slot: 0,
      stages: [stage("s1", 5), stage("s2", 10)],
      operations: [
        {
          operation: "op_cart",
          method: "GET",
          path: "/api/cart",
          requests: 225,
          latency_ms: { med: 10, p95: 20, p99: 30 },
        },
      ],
      workflows: [{ workflow: "browse", iterations: 225, duration_ms: { med: 10, p95: 20, p99: 30 } }],
    }
    expect((await call(fake, "PUT", `/runs/${id}/result`, { token, now: t0 + 31_000, env: runEnv, body })).status).toBe(
      200,
    )
    const html = await (await page("GET", "/account/plans/digest-view-v1?plan=transactions")).text()
    expect(html).toContain('class="fact"')
    const run = await (await page("GET", `/account/runs/${id}`)).text()
    expect(run).toContain("<h2>Сценарий</h2>")
    expect(run).toContain(`href="/account/runs/${id}?plan=transactions"`)
  })
})
