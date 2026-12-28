import "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { runViewOf } from "../src/api/cabinet"
import type { RunRow } from "../src/db"
import type { Summary } from "../src/schema"
import { BASE_ID, display, livePartsOfRun, noParts, RUN_ID, runRowOf, summaryWithBase, T0 } from "./run-view-fixture"

// Что показывает страница прогона в четырёх видах: живой, итог, private_reports и публичная ссылка.
const ORIGIN = { api: "https://edge.test", app: "https://edge.test" }
type RunAndSummary = [run: RunRow, summary: Summary | null]
const without = (over: Parameters<typeof runRowOf>[0] = {}): RunAndSummary => [runRowOf(over), null]
const finished = (over: Parameters<typeof runRowOf>[0] = {}): RunAndSummary => [
  runRowOf({ status: "done", finishedAt: T0 + 31_000, ...over }),
  summaryWithBase() as unknown as Summary,
]
const seriesNames = (view: ReturnType<typeof runViewOf>) => view.series?.layers.map((layer) => layer.name)

describe("модель страницы прогона", () => {
  it("живой: факт, ход, подсказка и ряды из снимков; итога, анализа и отчёта нет", () => {
    const view = runViewOf(...without(), ORIGIN, livePartsOfRun(), display())
    expect(view).toMatchObject({
      status: "running",
      state: "live",
      label: "R7",
      price: "$0.05",
      private: false,
      progress: 0.4,
      hasReport: false,
      hasStageSteps: false,
    })
    expect(view.live).toMatchObject({ rps: 10, requests: 100, inFlight: 3, failedRate: 0.01, transactions: 50 })
    expect(view.fact.length).toBe(5)
    expect(view.latency).toMatchObject({ med: [], p99: expect.arrayContaining([{ t: 4, v: 60 }]) })
    expect(view.operations).toMatchObject([
      { operation: "op_search", name: "Поиск", method: "GET", path: "/search", p95: 90 },
      { operation: "op_home", name: "Главная", method: "GET", path: "/home", p95: 40 },
    ])
    expect(seriesNames(view)).toEqual(["Просмотр"])
    expect(Object.keys(view.seriesCuts ?? {})).toEqual(["transactions", "operations", "handles"])
    expect(view.signals).toEqual({ queue_buildup: { stage_id: "s5" } })
    expect(view.scenario).toBeDefined()
    expect(view).toHaveProperty("hint")
    for (const field of ["result", "insights", "diff", "finishedAt", "shareBase", "baselineId"])
      expect(view, field).not.toHaveProperty(field)
    expect([view.stages, view.stageLoad, view.stageLatency.series]).toEqual([[], [], []])
  })

  it("до первых точек: только план, без хода и рядов", () => {
    const view = runViewOf(...without({ status: "starting", claimedAt: null }), ORIGIN, noParts, display())
    expect(view).toMatchObject({ status: "starting", state: "plan", fact: [], operations: [], hasReport: false })
    expect(view.plan.length).toBeGreaterThan(0)
    expect(view.scenario).toBeDefined()
    for (const field of ["live", "latency", "series", "seriesCuts", "hint", "result", "startedAt"])
      expect(view, field).not.toHaveProperty(field)
  })

  it("итог: вердикт, анализ, сравнение с базой, ступени и отчёт; хода нет", () => {
    const view = runViewOf(...finished(), ORIGIN, livePartsOfRun(), display())
    expect(view).toMatchObject({
      status: "done",
      state: "final",
      label: "R7",
      price: "$0.05",
      hasReport: true,
      hasStageSteps: true,
      finishedAt: T0 + 31_000,
      baselineId: BASE_ID,
    })
    expect(view.result).toMatchObject({ requests: 450, failedRate: 0 })
    expect(view.insights?.length).toBeGreaterThan(0)
    expect(view.diff).toMatchObject({ baseId: BASE_ID, baseLabel: BASE_ID.slice(0, 8) })
    expect(view.stages.map((s) => s.id)).toEqual(["s5", "s10"])
    expect(view.stageLoad).toEqual([
      { id: "s5", rate: 5 },
      { id: "s10", rate: 10 },
    ])
    expect(view.stageLatency).toMatchObject({
      stages: ["s5", "s10"],
      series: [
        { name: "Поиск", handle: "GET /search", values: [100, 300] },
        { name: "Главная", handle: "GET /home", values: [50, 55] },
      ],
    })
    expect(view.operations.map((row) => row.name)).toEqual(["Поиск", "Главная"])
    expect(seriesNames(view)).toEqual(["Просмотр"])
    for (const field of ["live", "hint", "progress", "shareBase"]) expect(view, field).not.toHaveProperty(field)
  })

  it.each([
    ["идёт", without({ spec: { private_reports: true } }), "running"],
    ["закончился", finished({ spec: { private_reports: true, baseline_run_id: BASE_ID } }), "done"],
  ] as const)("private_reports, прогон %s: ни плана, ни измерений, ни графа", (_, row, status) => {
    const view = runViewOf(...row, ORIGIN, livePartsOfRun(), display())
    expect(view).toMatchObject({
      status,
      private: true,
      label: "R7",
      price: "$0.05",
      tags: ["release"],
      plan: [],
      fact: [],
      stages: [],
      stageLoad: [],
      operations: [],
      hasReport: false,
      hasStageSteps: false,
    })
    expect(view.stageLatency).toEqual({ stages: [], series: [] })
    for (const field of [
      "result",
      "insights",
      "diff",
      "live",
      "latency",
      "series",
      "seriesCuts",
      "game",
      "hint",
      "scenario",
      "shareBase",
    ])
      expect(view, field).not.toHaveProperty(field)
  })

  it("публичная ссылка: итог без номера, цены, базы и сравнения", () => {
    const own = runViewOf(...finished({ spec: { baseline_run_id: BASE_ID } }), ORIGIN, noParts, display())
    const shared = runViewOf(
      ...finished({ spec: { baseline_run_id: BASE_ID } }),
      ORIGIN,
      noParts,
      display(),
      "/s/token",
    )
    const { diff, baselineId, ...visible } = own
    expect(diff).toBeDefined()
    expect(baselineId).toBe(BASE_ID)
    expect(shared).toEqual({ ...visible, label: RUN_ID.slice(0, 8), price: "", shareBase: "/s/token" })
    expect(shared).not.toHaveProperty("diff")
    expect(shared).not.toHaveProperty("baselineId")
  })

  it("публичная ссылка: отчёт есть, когда есть сводка, а не когда прогон закрыт", () => {
    const view = (row: RunAndSummary) => runViewOf(...row, ORIGIN, noParts, display(), "/s/token").hasReport
    expect(view(finished({ status: "stopped" }))).toBe(true)
    expect(view(without({ status: "done" }))).toBe(false)
    expect(view(finished({ spec: { private_reports: true } }))).toBe(false)
  })
})
