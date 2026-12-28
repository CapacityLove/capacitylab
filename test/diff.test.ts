import { describe, expect, it } from "vitest"
import { histogramOf } from "../shared/analysis/histogram"
import { comparableFactsFromSummary, comparableReason } from "../shared/analysis/comparability"
import { differsOf, previousDetailsOf } from "../shared/analysis/previous"
import { Summary as SummarySchema } from "../shared/analysis/summary"
import { runComparisonOf, SHOWN_FINDINGS, type DiffFinding } from "../shared/analysis/views/diff"
import { Schema } from "effect"

// run-comparison: выводы между прогонами и факторы над `summary` + `summary.previous`.

type AnySummary = Record<string, unknown>

const op = (operation: string, p95: number, requests = 1000, extra: Record<string, unknown> = {}) => ({
  operation,
  method: "GET",
  path: `/${operation}`,
  requests,
  latency_ms: { med: p95 / 2, p95, p99: p95 * 1.5 },
  ...extra,
})

const base = (extra: AnySummary = {}): AnySummary => ({
  schema: "capacitylab.summary/2",
  precision: "exact",
  requests: 1000,
  failed_rate: 0,
  rps_actual: 10,
  duration_s: 100,
  latency_ms: { avg: 50, min: 10, med: 40, p90: 80, p95: 100, p99: 150, max: 200 },
  statuses: { "200": 1000 },
  unsent_dispatch: 0,
  unsent_slot: 0,
  ...extra,
})

/** Снимок базы так, как его ставит Worker: признаки сравнимости + `previousDetailsOf`. */
const previousOf = (summary: AnySummary, extra: AnySummary = {}) => {
  const s = summary as never as Parameters<typeof previousDetailsOf>[0]
  const ops = (s.operations ?? []) as ReadonlyArray<{ operation: string; latency_ms: { p95: number } }>
  return {
    run_id: "base-run",
    created_at: "2026-12-18T10:00:00.000Z",
    explicit: false,
    same_scenario: true,
    same_schedule: true,
    rps_actual: s.rps_actual,
    failed_rate: s.failed_rate,
    latency_ms: { med: s.latency_ms.med, p95: s.latency_ms.p95, p99: s.latency_ms.p99 },
    ...(ops.length === 0
      ? {}
      : { operations_p95: Object.fromEntries(ops.map((o) => [o.operation, o.latency_ms.p95])) }),
    ...(s.workflows === undefined
      ? {}
      : { workflows_p95: Object.fromEntries(s.workflows.map((w) => [w.workflow, w.duration_ms.p95])) }),
    ...(s.latency_hist === undefined ? {} : { latency_hist: s.latency_hist }),
    ...previousDetailsOf(s, undefined),
    ...extra,
  }
}

/** Ответы с данным p95 (мс): 90 % заметно быстрее, 5 % на нём, 5 % медленнее — как гистограммы сервиса. */
const spread = (p95: number, n: number) =>
  histogramOf(
    [
      [p95 * 600, Math.round(n * 0.9)],
      [p95 * 1000, Math.round(n * 0.05)],
      [p95 * 1600, n - Math.round(n * 0.9) - Math.round(n * 0.05)],
    ],
    7,
  )

/**
 * Гистограммы прогона там, где тест их не задал: сервис кладёт их к каждому p95, а без них изменение не подтвердить.
 * Только у прогона: у базы снимок берёт свои, и лишняя гистограмма базы дала бы `shape_shift` там, где тест его не ждёт.
 */
const withHists = (run: AnySummary): AnySummary => {
  const r = run as Record<string, any>
  return {
    ...r,
    latency_hist: r.latency_hist ?? spread(r.latency_ms.p95, r.requests),
    ...(r.operations === undefined
      ? {}
      : {
          operations: r.operations.map((o: any) => ({
            ...o,
            latency_hist: o.latency_hist ?? spread(o.latency_ms.p95, o.requests),
          })),
        }),
    ...(r.stages === undefined
      ? {}
      : {
          stages: r.stages.map((st: any) => ({
            ...st,
            latency_hist: st.latency_hist ?? spread(st.latency_ms.p95, st.requests),
          })),
        }),
    ...(r.stream === undefined
      ? {}
      : {
          stream: {
            ...r.stream,
            first_event_hist: r.stream.first_event_hist ?? spread(r.stream.first_event_ms.p95, r.stream.requests),
            ...(r.stream.tpot_ms === undefined
              ? {}
              : { tpot_hist: r.stream.tpot_hist ?? spread(r.stream.tpot_ms.p95, r.stream.requests) }),
          },
        }),
    ...(r.voice === undefined
      ? {}
      : { voice: { ...r.voice, turn_hist: r.voice.turn_hist ?? spread(r.voice.turn_ms.p95, r.voice.turns) } }),
  }
}

const compare = (baseSummary: AnySummary, run: AnySummary, prev: AnySummary = {}, options = {}) =>
  runComparisonOf({ ...withHists(run), previous: previousOf(baseSummary, prev) } as never, {
    conditions: undefined,
    ...options,
  })!

const rules = (findings: readonly DiffFinding[]) => findings.map((f) => f.rule)

const ops12 = (checkout: number) => [
  op("checkout", checkout),
  ...Array.from({ length: 11 }, (_, i) => op(`op${i}`, 100 + i)),
]

describe("runComparisonOf: задержка по операциям", () => {
  it("один шаг вырос за допуск, остальные 11 — свёрнуты", () => {
    const out = compare(
      base({ operations: ops12(180) }),
      base({ operations: ops12(410), noise: { runs: 3, p95: 0, operations: { checkout: 0.06 }, workflows: {} } }),
    )
    const checkout = out.findings.find((f) => f.rule === "latency_change" && f.name === "checkout")
    expect(checkout).toMatchObject({ severity: "bad", base: 180, run: 410 })
    expect((checkout as { allowed: number }).allowed).toBeCloseTo(0.26)
    expect(out.unchanged).toBe(11)
  })

  it("мало ответов: правило молчит, фактор говорит почему", () => {
    const out = compare(
      base({ operations: [op("a", 100, 40)] }),
      base({
        requests: 40,
        latency_ms: { avg: 1, min: 1, med: 100, p90: 150, p95: 200, p99: 250, max: 300 },
        operations: [op("a", 200, 40)],
      }),
    )
    expect(rules(out.findings)).toEqual([])
    expect(out.factors).toContainEqual(expect.objectContaining({ kind: "few_answers", side: "run", requests: 40 }))
  })

  it("рост p95 выше допуска, но выборка его не подтверждает (Wilson) — не вывод", () => {
    // 80 ответов: 74 быстрых и 6 медленных — p95 упал на медленный хвост, но доля ≤ 120 мс (0,925) не достоверно ниже 0,95.
    const hist = histogramOf(
      [
        [50_000, 74],
        [400_000, 6],
      ],
      7,
    )
    const out = compare(
      base({ operations: [op("a", 100, 900)] }),
      base({ operations: [op("a", 400, 80, { latency_hist: hist })] }),
    )
    expect(rules(out.findings)).toEqual([])
    const sure = histogramOf(
      [
        [50_000, 900],
        [400_000, 100],
      ],
      7,
    )
    expect(
      rules(
        compare(
          base({ operations: [op("a", 100, 900)] }),
          base({ operations: [op("a", 400, 1000, { latency_hist: sure })] }),
        ).findings,
      ),
    ).toEqual(["latency_change"])
  })

  it("малое абсолютное изменение (3 → 5 мс) — не вывод", () => {
    const out = compare(
      base({ latency_ms: { avg: 1, min: 1, med: 2, p90: 3, p95: 3, p99: 4, max: 5 } }),
      base({ latency_ms: { avg: 1, min: 1, med: 3, p90: 4, p95: 5, p99: 6, max: 7 } }),
    )
    expect(rules(out.findings)).toEqual([])
  })

  it("улучшение за допуском — `good`", () => {
    const out = compare(base(), base({ latency_ms: { avg: 1, min: 1, med: 20, p90: 30, p95: 40, p99: 60, max: 70 } }))
    expect(out.findings[0]).toMatchObject({ rule: "latency_change", scope: "all", severity: "good" })
  })

  it("одинаковые распределения при 73–100 ответах на 12 операций не дают ложного `bad`: p95 базы — тоже оценка", () => {
    // Одна и та же выборка у базы и прогона, но p95 прогона взят с верхнего края своего интервала (так бывает у шума).
    const noisy = (n: number) =>
      histogramOf(
        [
          [50_000, Math.round(n * 0.9)],
          [100_000, Math.round(n * 0.04)],
          [130_000, n - Math.round(n * 0.9) - Math.round(n * 0.04)],
        ],
        7,
      )
    const ops = (p95: number, n: number) =>
      Array.from({ length: 12 }, (_, i) => op(`op${i}`, p95, n, { latency_hist: noisy(n) }))
    for (const n of [73, 100]) {
      const out = compare(base({ operations: ops(100, n) }), base({ operations: ops(130, n) }))
      expect(out.findings.filter((f) => f.severity === "bad")).toEqual([])
    }
  })

  it("сценарий: число итераций базы из снимка — мало у базы, правило молчит", () => {
    const flow = (p95: number, iterations: number) => [
      {
        workflow: "buy",
        iterations,
        duration_ms: { med: p95 / 2, p95, p99: p95 },
        duration_hist: spread(p95, iterations),
      },
    ]
    expect(compare(base({ workflows: flow(500, 900) }), base({ workflows: flow(900, 900) })).findings).toContainEqual(
      expect.objectContaining({ rule: "latency_change", scope: "workflow", severity: "bad" }),
    )
    const thin = compare(base({ workflows: flow(500, 40) }), base({ workflows: flow(900, 900) }))
    expect(rules(thin.findings)).toEqual([])
    expect(thin.few).toEqual([{ name: "buy", answers: 40 }])
  })
})

describe("runComparisonOf: факторы", () => {
  it("другой регион: задержку не сравниваем, новую причину ошибки — да", () => {
    const b = base({ operations: [op("checkout", 100)] })
    const run = base({
      latency_ms: { avg: 1, min: 1, med: 300, p90: 340, p95: 360, p99: 400, max: 500 },
      operations: [op("checkout", 360)],
      failures: [
        { operation: "checkout", method: "GET", path: "/checkout", requests: 1000, failed: 41, reasons: { "503": 41 } },
      ],
    })
    const out = compare(b, run, { other_region: "fra" })
    expect(rules(out.findings)).toEqual(["new_error_reason"])
    expect(out.findings[0]).toMatchObject({ operation: "checkout", reason: "503", severity: "bad" })
    expect(out.factors[0]).toMatchObject({ kind: "other_region", region: "fra", effect: "blocks" })
  })

  it("другое правило выбора адреса названо и ничего не запрещает", () => {
    const out = compare({ ...base(), dns_select: "random" }, base())
    expect(out.factors).toEqual([{ kind: "tag", key: "dns.select", base: "random", effect: "explains", blocks: [] }])
  })

  it("теги key=value — первыми, объясняют", () => {
    const differs = differsOf(
      { tags: ["release", "version=1.4.1"], createdAt: 0 },
      { tags: ["release", "version=1.4.2"], createdAt: 3_600_000 },
    )
    expect(differs).toEqual({ tags: [{ key: "version", base: "1.4.1", run: "1.4.2" }] })
    const out = compare(base(), base(), { differs })
    expect(out.factors[0]).toMatchObject({
      kind: "tag",
      key: "version",
      base: "1.4.1",
      run: "1.4.2",
      effect: "explains",
    })
  })

  it("генератор не довёз нагрузку прогона: ничего не сравниваем", () => {
    const run = base({
      latency_ms: { avg: 1, min: 1, med: 60, p90: 120, p95: 140, p99: 200, max: 300 },
      unsent_slot: 200,
    })
    const out = compare(base(), run)
    expect(rules(out.findings)).toEqual([])
    expect(out.factors).toContainEqual(
      expect.objectContaining({ kind: "not_comparable", side: "run", reason: "overloaded" }),
    )
  })

  it("несравнимая база запрещает и исходы: `finish`, ходы без звука", () => {
    const voice = (noAudio: number) => ({
      turns: 100,
      completed: 100 - noAudio,
      no_audio: noAudio,
      timeout: 0,
      turn_ms: { med: 90, p95: 180, p99: 180 },
      agent_speech_ms: { med: 1, p95: 1, p99: 1 },
    })
    const out = compare(base({ voice: voice(0) }), base({ voice: voice(20) }), { reasons: ["smoke"] })
    expect(rules(out.findings)).toEqual([])
  })

  it("поиск, не начавший итерации выше предела, сравним: предел регрессировал", () => {
    const run = base({ search: search(150, 175), unsent_slot: 1500, requests: 18000 })
    const out = compare(base({ search: search(200, 225) }), run, { held_rps: 200 })
    expect(out.factors.filter((f) => f.kind === "not_comparable")).toEqual([])
    expect(out.findings[0]).toMatchObject({ rule: "limit_change", severity: "bad" })
  })

  it("ступенчатая база с недовозом выше предела: `overloaded` из comparableReason не запрещает сравнение предела", () => {
    const stepped = base({ search: search(200, 225), unsent_slot: 1500, requests: 18000 })
    const spec = { digest: "d", rps: 10, duration_s: 100, planned_iterations: 1000, smoke: false }
    const reasons = comparableReason(
      comparableFactsFromSummary(spec, base() as never),
      comparableFactsFromSummary(spec, stepped as never),
    ).reasons
    expect(reasons).toContain("overloaded")
    const out = compare(stepped, base({ search: search(150, 175) }), { held_rps: 200, reasons: [...reasons] })
    expect(out.factors.filter((f) => f.kind === "not_comparable")).toEqual([])
    expect(out.findings[0]).toMatchObject({ rule: "limit_change", severity: "bad", run_fail_rps: 175 })
    // Та же база постоянной частоты — недовоз портит её числа: сравнения нет.
    const flat = compare(base({ unsent_slot: 200 }), base(), { reasons: ["overloaded"] })
    expect(flat.factors).toContainEqual(
      expect.objectContaining({ kind: "not_comparable", side: "base", reason: "overloaded" }),
    )
  })

  it("smoke или пересечение самого прогона (пара по запросу) запрещают всё", () => {
    const out = compare(
      base(),
      base({ latency_ms: { avg: 1, min: 1, med: 300, p90: 340, p95: 360, p99: 400, max: 500 } }),
      { reasons: ["overlapped"] },
    )
    expect(rules(out.findings)).toEqual([])
    expect(out.factors[0]).toMatchObject({ kind: "not_comparable", reason: "overlapped", effect: "blocks" })
  })

  it("другой LOAD/: задержку и предел не сравниваем, новые причины ошибок — да", () => {
    const run = base({
      latency_ms: { avg: 1, min: 1, med: 300, p90: 340, p95: 360, p99: 400, max: 500 },
      search: search(150, 175),
    })
    const out = compare(base({ search: search(200, 225) }), run, { held_rps: 200, same_scenario: false })
    expect(rules(out.findings)).toEqual([])
    expect(out.factors).toContainEqual(expect.objectContaining({ kind: "other_scenario", effect: "blocks" }))
  })

  it("несравнимая явная база (smoke) запрещает всё", () => {
    const out = compare(
      base(),
      base({ latency_ms: { avg: 1, min: 1, med: 300, p90: 340, p95: 360, p99: 400, max: 500 } }),
      { reasons: ["smoke"] },
    )
    expect(rules(out.findings)).toEqual([])
    expect(out.factors[0]).toMatchObject({ kind: "not_comparable", reason: "smoke" })
  })

  it("время суток — заметка; голые теги сравниваются множествами; другой день недели — не фактор", () => {
    const differs = differsOf(
      { tags: ["release", "v1.4.1"], createdAt: Date.UTC(2026, 11, 14, 2) },
      { tags: ["release", "v1.4.2"], createdAt: Date.UTC(2026, 11, 15, 14) },
    )
    expect(differs).toEqual({ tags: [{ key: "tags", base: "v1.4.1", run: "v1.4.2" }], hours_apart: 12 })
    // Ежедневный CI в то же время: ни одного фактора, блока на странице не будет.
    expect(
      differsOf({ tags: [], createdAt: Date.UTC(2026, 11, 14, 2) }, { tags: [], createdAt: Date.UTC(2026, 11, 15, 3) }),
    ).toBeUndefined()
  })
})

const stage = (id: string, rate: number, p95: number, extra: Record<string, unknown> = {}) => ({
  id,
  duration_s: 30,
  start_rps: rate,
  target_rps: rate,
  requests: rate * 30,
  business_operations: rate * 30,
  failed_rate: 0,
  latency_ms: { med: p95 / 2, p95, p99: p95 * 1.5 },
  planned: rate * 30,
  ...extra,
})

/** Поиск: выдержал `lastPass`, сорвался (или не решил — `failed`) на `firstFail`; `lastPass` 0 — не выдержал ничего. */
const search = (
  lastPass: number,
  firstFail: number | undefined,
  precision = 0.1,
  failed: "fail" | "inconclusive" = "fail",
) => ({
  from: 50,
  to: 400,
  precision,
  ...(lastPass > 0 ? { last_pass: lastPass } : {}),
  ...(firstFail === undefined ? {} : { first_fail: firstFail }),
  end: lastPass > 0 ? "precision" : "below_from",
  decisions: [
    ...(lastPass > 0 ? [{ stage: "pass", start_s: 0, rps: lastPass, outcome: "pass" }] : []),
    ...(firstFail === undefined ? [] : [{ stage: "fail", start_s: 60, rps: firstFail, outcome: failed }]),
  ],
})

describe("runComparisonOf: предел и удержания", () => {
  it("предел упал на 25 % — `bad`; на 5 % — нет", () => {
    const b = base({ search: search(200, 250) })
    expect(compare(b, base({ search: search(150, 200) }), { held_rps: 200 }).findings[0]).toMatchObject({
      rule: "limit_change",
      severity: "bad",
      base_rps: 200,
      run_rps: 150,
    })
    expect(rules(compare(b, base({ search: search(190, 210) }), { held_rps: 200 }).findings)).toEqual([])
  })

  it("остановка базы по SLO не мешает: так и находят предел лестницей", () => {
    const stairs = [50, 100, 150, 200].map((rate) => stage(`s${rate}`, rate, 100))
    const b = base({ duration_s: 120, stages: stairs, slo_stop: { stage_id: "s200", breached: ["p95"] } })
    const run = base({ duration_s: 90, stages: stairs.slice(0, 3), slo_stop: { stage_id: "s150", breached: ["p95"] } })
    const out = compare(b, run, { held_rps: 150, reasons: ["slo_stop"] })
    expect(out.findings[0]).toMatchObject({ rule: "limit_change", severity: "bad", base_rps: 150, run_rps: 100 })
  })

  it("поиск: интервалы пересекаются — предел не изменился", () => {
    const out = compare(base({ search: search(200, 220) }), base({ search: search(190, 210) }), { held_rps: 200 })
    expect(rules(out.findings)).toEqual([])
  })

  it("у лестницы и поиска p95 и ошибки целиком не сравнивают: в них ступени перегрузки", () => {
    const fail = (failed: number) => [
      { operation: "a", method: "GET", path: "/a", requests: 1000, failed, reasons: { "503": failed } },
    ]
    const b = base({ search: search(200, 220), operations: [op("a", 100)] })
    const run = base({
      search: search(200, 220),
      operations: [op("a", 400)],
      failures: fail(80),
      latency_ms: { avg: 1, min: 1, med: 300, p90: 340, p95: 400, p99: 500, max: 600 },
    })
    expect(rules(compare(b, run, { held_rps: 200 }).findings)).toEqual([])
  })

  it("p95 на выдержанной частоте вырос — `stage_latency`", () => {
    const stairs = (slowFrom: number) =>
      [50, 100, 150, 200].map((rate, i) => stage(`s${i}`, rate, rate >= slowFrom ? 400 : 100))
    const b = base({ duration_s: 120, stages: stairs(150) })
    const out = compare(b, base({ duration_s: 120, stages: stairs(100) }), { held_rps: 200 })
    expect(out.findings).toContainEqual(
      expect.objectContaining({ rule: "stage_latency", rate: 100, base: 100, run: 400, severity: "bad" }),
    )
  })

  it("inconclusive в поиске — не провал: предел не упал, пока прогон не сорвался там, где база держала", () => {
    const out = compare(base({ search: search(200, 225) }), base({ search: search(150, 175, 0.1, "inconclusive") }), {
      held_rps: 200,
    })
    expect(rules(out.findings)).toEqual([])
  })

  it("поиск не выдержал ни одной частоты и сорвался ниже предела базы — `bad`", () => {
    const out = compare(base({ search: search(200, 225) }), base({ search: search(0, 50) }), { held_rps: 200 })
    expect(out.findings[0]).toMatchObject({
      rule: "limit_change",
      severity: "bad",
      base_rps: 200,
      run_rps: 0,
      run_fail_rps: 50,
    })
  })

  it("ступень, проваленная по SLO, не выдержана: в удержания снимка не попадает", () => {
    const steps = [stage("pass", 100, 100), stage("fail", 125, 900)]
    const details = previousDetailsOf(
      base({ duration_s: 60, stages: steps, search: search(100, 125) }) as never,
      undefined,
    )
    expect(details.stages?.map((s) => s.rate)).toEqual([100])
    expect(details.stepped).toBe(true)
    expect(details.limit_fail_rps).toBe(125)
  })

  it("постоянная частота: `stage_latency` нет, рост p95 судит общий допуск со своим разбросом", () => {
    const one = (p95: number) =>
      base({
        stages: [stage("s", 10, p95, { requests: 1000 })],
        latency_ms: { avg: 1, min: 1, med: p95 / 2, p90: p95, p95, p99: p95, max: p95 },
      })
    const out = compare(one(100), one(140), {}, {})
    expect(rules(out.findings)).toEqual(["latency_change"])
    const noisy = compare(one(100), { ...one(140), noise: { runs: 4, p95: 0.5, operations: {}, workflows: {} } })
    expect(rules(noisy.findings)).toEqual([])
  })

  it("ступенчатая база и прогон постоянной частоты: числа всего прогона и ошибки не сравнивают", () => {
    const fail = (failed: number) => [
      { operation: "a", method: "GET", path: "/a", requests: 1000, failed, reasons: { "500": failed } },
    ]
    const b = base({ search: search(200, 225), operations: [op("a", 100)], failures: fail(5) })
    const run = base({
      operations: [op("a", 400)],
      failures: fail(80),
      latency_ms: { avg: 1, min: 1, med: 300, p90: 340, p95: 400, p99: 500, max: 600 },
    })
    expect(rules(compare(b, run, { held_rps: 200 }).findings)).toEqual([])
  })
})

describe("runComparisonOf: ошибки, кэш, форма, фазы", () => {
  it("доля ошибок операции выросла без новой причины — `warn`", () => {
    const fail = (failed: number) => [
      { operation: "a", method: "GET", path: "/a", requests: 1000, failed, reasons: { "500": failed } },
    ]
    const out = compare(
      base({ operations: [op("a", 100)], failures: fail(5) }),
      base({ operations: [op("a", 100)], failures: fail(40) }),
    )
    expect(out.findings).toEqual([
      expect.objectContaining({ rule: "error_rate_change", operation: "a", severity: "warn" }),
    ])
  })

  it("доля ошибок: разница в пункт, которую выборки не подтверждают (Уилсон), — не вывод", () => {
    const fail = (failed: number, requests: number) => [
      { operation: "a", method: "GET", path: "/a", requests, failed, reasons: { "500": failed } },
    ]
    const out = compare(
      base({ operations: [op("a", 100, 100)], failures: fail(1, 100) }),
      base({ operations: [op("a", 100, 100)], failures: fail(4, 100) }),
    )
    expect(rules(out.findings)).toEqual([])
  })

  it("кэш: у прогона без учёта кэша (`cache_hits`) доли нет, а не 0", () => {
    const cache = [{ operation: "a", method: "GET", path: "/a", requests: 1000, hits: 800, sources: { x_cache: 800 } }]
    const out = compare(base({ operations: [op("a", 100)], cache_hits: cache }), base({ operations: [op("a", 100)] }))
    expect(rules(out.findings)).toEqual([])
  })

  it("кэш перестал отвечать", () => {
    const cache = (hits: number) => [
      { operation: "a", method: "GET", path: "/a", requests: 1000, hits, sources: { x_cache: hits } },
    ]
    const out = compare(
      base({ operations: [op("a", 100)], cache_hits: cache(800) }),
      base({ operations: [op("a", 100)], cache_hits: cache(0) }),
    )
    expect(out.findings).toEqual([expect.objectContaining({ rule: "cache_change", operation: "a", base: 0.8, run: 0 })])
  })

  // Строка движка у шага без попаданий (`TestCacheMissesAreARowWithZeroHits`): `hits: 0`, `sources: {}`.
  it("строка движка с нулём попаданий: кэш перестал отвечать, начал отвечать, не отвечал и раньше", () => {
    const row = (hits: number) => [
      { operation: "a", method: "GET", path: "/a", requests: 1000, hits, sources: hits === 0 ? {} : { x_cache: hits } },
    ]
    const found = (was: number, now: number) =>
      compare(
        base({ operations: [op("a", 100)], cache_hits: row(was) }),
        base({ operations: [op("a", 100)], cache_hits: row(now) }),
      ).findings
    expect(found(800, 0)).toEqual([expect.objectContaining({ rule: "cache_change", base: 0.8, run: 0 })])
    expect(found(0, 800)).toEqual([expect.objectContaining({ rule: "cache_change", base: 0, run: 0.8 })])
    expect(found(0, 0)).toEqual([])
  })

  it("хвост вырос, медиана нет — `shape_shift` tail_only как пояснение к росту p95", () => {
    const hist = (tail: number) =>
      histogramOf(
        [
          [20_000, 900],
          [tail, 100],
        ],
        7,
      )
    const out = compare(
      base({ latency_hist: hist(45_000) }),
      base({
        latency_hist: hist(300_000),
        latency_ms: { avg: 1, min: 1, med: 20, p90: 40, p95: 300, p99: 300, max: 300 },
      }),
    )
    expect(out.findings[0]).toMatchObject({ rule: "latency_change", scope: "all", severity: "bad" })
    expect(out.findings).toContainEqual(expect.objectContaining({ rule: "shape_shift", shape: "tail_only" }))
  })

  it("время ушло в ожидание сервиса", () => {
    const timing = (wait: number) => ({
      dial: { med: 5, p95: 10 },
      wait: { med: wait / 2, p95: wait },
      receive: { med: 1, p95: 2 },
    })
    const out = compare(
      base({ timing_ms: timing(90) }),
      base({
        timing_ms: timing(310),
        latency_ms: { avg: 1, min: 1, med: 100, p90: 300, p95: 330, p99: 400, max: 500 },
      }),
    )
    expect(out.findings).toContainEqual(
      expect.objectContaining({ rule: "phase_shift", phase: "wait", base: 90, run: 310 }),
    )
    // База от движка, у которого ожидание включало отправку тела.
    const newer = compare(
      base({ timing_ms: timing(90) }),
      base({
        timing_version: 2,
        timing_ms: timing(310),
        latency_ms: { avg: 1, min: 1, med: 100, p90: 300, p95: 330, p99: 400, max: 500 },
      }),
    )
    expect(newer.findings.map((finding) => finding.rule)).not.toContain("phase_shift")
    expect(newer.factors).toContainEqual({ kind: "other_phases", effect: "blocks", blocks: ["phase"] })
  })
})

const streamOf = (tpot: number, extra: Record<string, unknown> = {}) => ({
  requests: 1000,
  events: 10000,
  output_tokens: 100000,
  first_event_ms: { med: 40, p95: 50, p99: 60 },
  tpot_ms: { med: tpot, p95: tpot, p99: tpot },
  ...extra,
})

describe("runComparisonOf: LLM и голос", () => {
  it("TPOT 20 → 31 мс — `bad`", () => {
    const out = compare(base({ stream: streamOf(20) }), base({ stream: streamOf(31) }))
    expect(out.findings).toContainEqual(
      expect.objectContaining({ rule: "stream_shift", metric: "tpot", severity: "bad", base: 20, run: 31 }),
    )
  })

  it("модель стала обрезать ответы по длине", () => {
    const out = compare(
      base({ stream: streamOf(20, { finish: { stop: 1000 } }) }),
      base({ stream: streamOf(20, { finish: { stop: 750, length: 250 } }) }),
    )
    expect(out.findings).toContainEqual(expect.objectContaining({ rule: "finish_shift", base: 0, run: 0.25 }))
  })

  it("первый текст базы против первого события прогона — разные метрики: не сравниваем", () => {
    const withText = streamOf(20, { first_text_ms: { med: 40, p95: 50, p99: 60 } })
    const late = streamOf(20, { first_event_ms: { med: 200, p95: 400, p99: 500 } })
    expect(rules(compare(base({ stream: withText }), base({ stream: late })).findings)).toEqual([])
    // База без первого текста: её первое событие против первого события прогона.
    expect(compare(base({ stream: streamOf(20) }), base({ stream: late })).findings).toContainEqual(
      expect.objectContaining({ rule: "stream_shift", metric: "first_text", base: 50, run: 400 }),
    )
  })

  it("пауза хода и ходы без звука", () => {
    const voice = (p95: number, noAudio: number) => ({
      turns: 100,
      completed: 100 - noAudio,
      no_audio: noAudio,
      timeout: 0,
      turn_ms: { med: p95 / 2, p95, p99: p95 },
      agent_speech_ms: { med: 1, p95: 1, p99: 1 },
    })
    const out = compare(base({ voice: voice(180, 0) }), base({ voice: voice(400, 10) }))
    expect(rules(out.findings).sort()).toEqual(["voice_shift", "voice_shift"])
  })
})

describe("снимок базы", () => {
  it("лестница, остановленная по SLO: три выдержанных удержания и верх интервала предела", () => {
    const stairs = [50, 100, 150, 200].map((rate) => stage(`s${rate}`, rate, 100))
    const details = previousDetailsOf(
      base({ duration_s: 120, stages: stairs, slo_stop: { stage_id: "s200", breached: ["p95"] } }) as never,
      undefined,
    )
    expect(details.stages?.map((s) => s.rate)).toEqual([50, 100, 150])
    expect(details.limit_fail_rps).toBe(200)
    // Ступень с ошибками выше 1 % не выдержана: в удержания базы она не попадает.
    const broken = [...stairs.slice(0, 3), stage("s200", 200, 100, { failed_rate: 0.2 })]
    expect(
      previousDetailsOf(base({ duration_s: 120, stages: broken }) as never, undefined).stages?.map((s) => s.rate),
    ).toEqual([50, 100, 150])
  })

  it("старая сводка с прежним `previous` парсится, новые правила молчат", () => {
    const old = {
      ...base(),
      previous: {
        run_id: "x",
        created_at: "2026-12-01T00:00:00.000Z",
        explicit: false,
        same_scenario: true,
        same_schedule: true,
        rps_actual: 10,
        failed_rate: 0,
        latency_ms: { med: 1, p95: 100, p99: 2 },
      },
    }
    expect(() => Schema.decodeUnknownSync(SummarySchema)(old)).not.toThrow()
    const run = {
      ...old,
      failures: [{ operation: "a", method: "GET", path: "/a", requests: 1000, failed: 50, reasons: { "503": 50 } }],
    }
    expect(rules(runComparisonOf(run as never, { conditions: undefined })!.findings)).toEqual([])
  })

  it("предельная база (20 удержаний, 64 операции) укладывается в схему", () => {
    const ops = Array.from({ length: 64 }, (_, i) =>
      op(`op${i}`, 100, 1000, { latency_hist: histogramOf([[100_000, 1000]], 7) }),
    )
    const stages = Array.from({ length: 25 }, (_, i) =>
      stage(`s${i}`, 10 + i, 100, {
        latency_hist: histogramOf(
          [
            [1_000, 10],
            [10_000_000, 10],
          ],
          7,
        ),
      }),
    )
    const b = base({
      duration_s: 750,
      operations: ops,
      stages,
      failures: ops.map((o) => ({
        operation: o.operation,
        method: "GET",
        path: o.path,
        requests: 1000,
        failed: 20,
        reasons: Object.fromEntries(Array.from({ length: 12 }, (_, k) => [`${500 + k}`, 1])),
      })),
    })
    const previous = previousOf(b)
    expect(previous.stages).toHaveLength(20)
    expect(Object.keys(previous.failure_reasons!.op0!)).toHaveLength(12)
    expect(() => Schema.decodeUnknownSync(SummarySchema)({ ...base(), previous })).not.toThrow()
    expect(JSON.stringify(previous).length).toBeLessThan(64_000)
  })

  it("выводов больше шести — показывают первые, сначала `bad`", () => {
    const many = Array.from({ length: 10 }, (_, i) => op(`op${i}`, 100))
    const worse = Array.from({ length: 10 }, (_, i) => op(`op${i}`, 200 + i * 10))
    const out = compare(base({ operations: many }), base({ operations: worse }))
    expect(out.findings.length).toBeGreaterThan(SHOWN_FINDINGS)
    expect(out.findings.slice(0, SHOWN_FINDINGS).every((f) => f.severity === "bad")).toBe(true)
  })
})

describe("findingChart: по графику на вывод, без NaN", () => {
  it("каждое правило из тестов выше рисуется числами", async () => {
    const { findingChart } = await import("../shared/analysis/views/diff-chart")
    const stairs = (kneeAt: number) =>
      [50, 100, 150, 200].map((rate, i) =>
        stage(`s${i}`, rate, rate >= kneeAt ? 400 : 100, {
          latency_hist: histogramOf([[rate >= kneeAt ? 400_000 : 90_000, rate * 30]], 7),
        }),
      )
    const timing = (wait: number) => ({
      dial: { med: 5, p95: 10 },
      wait: { med: wait / 2, p95: wait },
      receive: { med: 1, p95: 2 },
    })
    const cases: Array<[AnySummary, AnySummary, AnySummary?]> = [
      [base({ search: search(200, 225) }), base({ search: search(0, 50) }), { held_rps: 200 }],
      [
        base({ duration_s: 120, stages: stairs(150) }),
        base({ duration_s: 120, stages: stairs(100) }),
        { held_rps: 200 },
      ],
      [base({ operations: ops12(180) }), base({ operations: ops12(410) })],
      [
        base({ timing_ms: timing(90) }),
        base({
          timing_ms: timing(310),
          latency_ms: { avg: 1, min: 1, med: 100, p90: 300, p95: 330, p99: 400, max: 500 },
        }),
      ],
      [
        base({ stream: streamOf(20, { finish: { stop: 1000 } }) }),
        base({ stream: streamOf(31, { finish: { stop: 750, length: 250 } }) }),
      ],
      [
        base({
          latency_hist: histogramOf(
            [
              [20_000, 900],
              [45_000, 100],
            ],
            7,
          ),
        }),
        base({
          latency_hist: histogramOf(
            [
              [20_000, 900],
              [300_000, 100],
            ],
            7,
          ),
          latency_ms: { avg: 1, min: 1, med: 20, p90: 40, p95: 300, p99: 300, max: 300 },
        }),
      ],
    ]
    const drawn = new Set<string>()
    for (const [b, run, prev] of cases) {
      const summary = { ...withHists(run), previous: previousOf(b, prev ?? {}) }
      const comparison = runComparisonOf(summary as never, { conditions: undefined })!
      for (const finding of comparison.findings) {
        for (const lang of ["en", "ru"] as const) {
          const chart = findingChart(finding, summary as never, comparison.holds, lang)
          if (chart === undefined) continue
          drawn.add(finding.rule)
          expect(chart).toMatch(/^<svg [^>]*role="img" aria-label="[^"]+"/u)
          expect(chart).not.toMatch(/NaN|undefined|Infinity/u)
          expect(chart).toContain(lang === "ru" ? "стало" : "now")
        }
      }
    }
    expect([...drawn].sort()).toEqual([
      "finish_shift",
      "latency_change",
      "limit_change",
      "phase_shift",
      "shape_shift",
      "stage_latency",
      "stream_shift",
    ])
  })
})

describe("diffBlockHtml: блок только когда есть что сказать", () => {
  it("норма — пусто; запрет без выводов — только факторы, без «ничего не изменилось»; имена экранированы", async () => {
    const { diffBlockHtml } = await import("../shared/analysis/views/diff-block")
    const block = (b: AnySummary, run: AnySummary, prev: AnySummary = {}) => {
      const summary = { ...withHists(run), previous: previousOf(b, prev) }
      return diffBlockHtml(runComparisonOf(summary as never, { conditions: undefined })!, summary as never, "ru")
    }
    // Ничего не изменилось и ничего не запрещено: блока нет (время суток и день недели его не вызывают).
    expect(block(base(), base())).toBe("")
    const blocked = block(
      base(),
      base({ latency_ms: { avg: 1, min: 1, med: 300, p90: 340, p95: 360, p99: 400, max: 500 } }),
      { reasons: ["smoke"] },
    )
    expect(blocked).toContain("не сравнивается: один из прогонов — smoke")
    expect(blocked).not.toContain("Ничего не изменилось")
    expect(blocked).not.toContain("diff-findings")
    // Запрет, который страница назвала сама, без выводов: пусто, даже если рядом остался тег.
    const tagged = { ...base({ latency_ms: { avg: 1, min: 1, med: 300, p90: 340, p95: 360, p99: 400, max: 500 } }) }
    const smokePair = {
      ...withHists(tagged),
      previous: previousOf(base(), {
        reasons: ["smoke"],
        differs: { tags: [{ key: "version", base: "1", run: "2" }] },
      }),
    }
    expect(
      diffBlockHtml(runComparisonOf(smokePair as never, { conditions: undefined })!, smokePair as never, "ru", {
        omitFactor: (f) => f.kind === "not_comparable",
      }),
    ).toBe("")
    const evil = block(base({ operations: [op("<b>x</b>", 100)] }), base({ operations: [op("<b>x</b>", 400)] }))
    expect(evil).toContain("&lt;b&gt;x&lt;/b&gt;")
    expect(evil).not.toContain("<b>x</b>")
  })

  it("правило неизвестное этой версии (ответ нового API) пропускается, а не роняет страницу", async () => {
    const { diffBlockHtml } = await import("../shared/analysis/views/diff-block")
    const { diffLines } = await import("../shared/analysis/views/diff-text")
    const unknown = { rule: "future_rule", severity: "bad" } as unknown as DiffFinding
    expect(diffBlockHtml({ factors: [], findings: [unknown], unchanged: 0, holds: [] }, base() as never, "en")).toBe("")
    expect(diffLines({ factors: [], findings: [unknown], unchanged: 0 })).toEqual([])
  })
})
