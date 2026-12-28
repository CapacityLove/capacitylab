import { describe, expect, it } from "vitest"
import {
  axisTip,
  latencyLine,
  MAX_POINTS,
  stepPoints,
  wheelZoom,
  optionOf,
  pickVariant,
  thin,
  viewOf,
  xyOf,
  type ChartsData,
} from "../src/ui/chart-option"
import { chartSvg, ChartsData as ChartsScript, EChart } from "../src/ui/echart"
import { runChartsData } from "../src/ui/run-charts"
import type { RunView } from "../src/ui/run"

const pts = (k: number) => [0, 10, 20].map((t) => ({ t, v: k + t / 10 }))
const series = (tag: string) => ({
  plan: pts(10),
  layers: [
    { name: `${tag}-a`, color: "#7EB26D", values: pts(4) },
    { name: "__other", color: "#888888", values: pts(1) },
  ],
  total: pts(5),
  latency: [
    {
      name: "op",
      color: "#EAB839",
      values: [
        { t: 0, v: 10 },
        { t: 100, v: 12 },
      ],
    },
  ],
  marks: [{ t: 10, label: "16 games" }],
  handles: true,
})
const view = {
  tz: "Asia/Yerevan",
  startedAt: Date.UTC(2026, 11, 14, 12, 33),
  plan: pts(10),
  fact: pts(9),
  stages: [],
  state: "running",
  units: "tps",
  view: { load: "time", latency: "stages", cut: "operations", loadCut: "transactions", loadView: "stack" },
  hasStageSteps: true,
  stageLoad: [
    { id: "s1", rate: 5 },
    { id: "s2", rate: 10 },
  ],
  stageLatency: { stages: ["s1", "s2"], series: [{ id: "op", name: "op", handle: "GET /op", values: [10, null] }] },
  series: series("transactions"),
  seriesCuts: { transactions: series("transactions"), operations: series("operations"), handles: series("handles") },
} as unknown as RunView

describe("run-charts: данные всех вариантов одним JSON", () => {
  const data = runChartsData("en", view)
  const at = (id: string, v: Record<string, string>) => pickVariant(data.charts[id], { ...data.view, ...v })?.spec

  it("«Нагрузка»: разрезы транзакции/операции/ручки, ось ступеней; стопка и линии — из одних данных", () => {
    const names = (v: Record<string, string>) => {
      const s = at("load", v)
      return s?.type === "time" ? s.series.map((x) => x.name) : s?.type
    }
    expect(names({ loadCut: "transactions" })).toEqual(["transactions-a", "Other", "plan", "actual, total"])
    expect(names({ loadCut: "operations" })![0]).toBe("operations-a")
    expect(names({ loadCut: "handles" })![0]).toBe("handles-a")
    expect(names({ load: "stages" })).toBe("stages")
    const spec = at("load", {})!
    const stacked = optionOf(spec, { lang: "en", stacked: true }) as {
      series: Array<{ stack?: string; areaStyle?: unknown }>
    }
    const lines = optionOf(spec, { lang: "en", stacked: false }) as { series: Array<{ stack?: string }> }
    expect(stacked.series.filter((s) => s.stack === "load")).toHaveLength(2)
    expect(lines.series.filter((s) => s.stack !== undefined)).toHaveLength(0)
  })

  it("«Время ответа»: ступени × разрез и во времени с границами ступеней", () => {
    const stages = at("latency", {})!
    expect(stages.type === "stages" && stages.series![0]!.name).toBe("op")
    const handles = at("latency", { cut: "handles" })!
    expect(handles.type === "stages" && handles.series![0]!.name).toBe("GET /op")
    const time = at("latency", { latency: "time" })!
    expect(time.type === "time" && time.marks).toEqual([{ t: 10, label: "16 games" }])
    // Пауза длиннее 30 s — разрыв линии точкой null.
    expect(time.type === "time" && time.series[0]!.data).toEqual([
      [0, 10],
      [100, null],
      [100, 12],
    ])
    expect(
      latencyLine([
        { t: 0, v: 1 },
        { t: 5, v: 2 },
      ]),
    ).toEqual([
      [0, 1],
      [5, 2],
    ])
  })

  it("вид из адреса: параметр или значение по умолчанию", () => {
    expect(viewOf(data, "?load_cut=handles&view=lines")).toMatchObject({
      loadCut: "handles",
      loadView: "lines",
      latency: "stages",
    })
    expect(viewOf({ ...data, view: { ...data.view!, loadCut: "handles" } }, "")).toMatchObject({
      loadCut: "transactions",
    })
  })

  it("каждый вариант рисуется SSR-SVG; JSON экранирует <", () => {
    for (const variants of Object.values(data.charts))
      for (const v of variants)
        expect(chartSvg(optionOf(v.spec, { lang: "en", clock: data.clock!, ssr: true }))).toMatch(/^<svg[^]*<\/svg>$/)
    const evil: ChartsData = {
      lang: "en",
      charts: {
        x: [{ when: {}, spec: { type: "time", y: ["y"], series: [{ name: "</script><b>", data: [[0, 1]] }] } }],
      },
    }
    const html = String(<ChartsScript data={evil} />)
    expect(html).not.toContain("</script><b>")
    expect(html).toContain('<script type="module" src="/charts.js">')
    expect(String(<ChartsScript data={evil} live={false} />)).toBe("")
    expect(String(<EChart id="x" data={evil} variants={evil.charts.x} />)).toContain("data-ignore-morph")
    expect(String(<EChart id="y" data={evil} variants={[]} />)).toContain("hidden")
  })

  it("клиент: ползунок и подсказка только в живом графике", () => {
    const spec = at("load", {})!
    const live = optionOf(spec, { lang: "en", clock: data.clock! }) as {
      dataZoom?: unknown[]
      tooltip?: { trigger: string }
    }
    const ssr = optionOf(spec, { lang: "en", clock: data.clock!, ssr: true }) as {
      dataZoom?: unknown[]
      tooltip?: unknown
    }
    expect(live.dataZoom).toHaveLength(1)
    expect(live.tooltip?.trigger).toBe("axis")
    expect(ssr.dataZoom).toBeUndefined()
    expect(ssr.tooltip).toBeUndefined()
  })
})

describe("run-charts: ручки и длинные прогоны", () => {
  it("две операции на одну ручку — две серии с разными id", () => {
    const v = {
      ...view,
      stageLatency: {
        stages: ["s1", "s2"],
        series: [
          { id: "a", name: "a", handle: "GET /x", values: [1, 2] },
          { id: "b", name: "b", handle: "GET /x", values: [3, 4] },
        ],
      },
    } as unknown as RunView
    const spec = pickVariant(runChartsData("en", v).charts.latency, { ...v.view, cut: "handles" })!.spec
    const option = optionOf(spec, { lang: "en" }) as { series: Array<{ id: string; name: string }> }
    expect(option.series.map((s) => s.name)).toEqual(["GET /x", "GET /x"])
    expect(new Set(option.series.map((s) => s.id)).size).toBe(2)
    const time = optionOf(
      {
        type: "time",
        y: ["y"],
        series: [
          { name: "GET /x", data: [[0, 1]] },
          { name: "GET /x", data: [[0, 2]] },
        ],
      },
      { lang: "en" },
    ) as { series: Array<{ id: string }> }
    expect(new Set(time.series.map((s) => s.id)).size).toBe(2)
  })

  it("длинный ряд прореживается до MAX_POINTS, разрывы и последняя точка остаются", () => {
    const points = Array.from({ length: 10_000 }, (_, t) => ({ t, v: t === 5001 ? null : t }))
    const xy = xyOf(points)
    expect(xy.length).toBeLessThanOrEqual(MAX_POINTS + 2)
    expect(xy).toContainEqual([5001, null])
    expect(xy.at(-1)).toEqual([9999, 9999])
    expect(
      thin([
        [0, 1],
        [1, 2],
      ] as const),
    ).toHaveLength(2)
  })
})

describe("echarts-fixes: колесо и дубли подсказки", () => {
  const rooms = Array.from({ length: 4 }, (_, i) => [
    { t: i * 2, v: i + 1 },
    { t: i * 2 + 2, v: i + 1 },
  ]).flat()
  const game = {
    ...view,
    series: undefined,
    seriesCuts: undefined,
    game: { rooms, moves: pts(1), messages: pts(2) },
  } as unknown as RunView
  it("комнаты: одна серия «rooms in play», на момент — одна точка", () => {
    const spec = pickVariant(runChartsData("en", game).charts.load, game.view as never)!.spec
    const option = optionOf(spec, { lang: "en", clock: { start: 0, tz: "UTC" } }) as {
      series: Array<{ name?: string; data: Array<[number, number]> }>
    }
    const named = option.series.filter((s) => s.name === "rooms in play")
    expect(named).toHaveLength(1)
    const ts = named[0]!.data.map((p) => p[0])
    expect(new Set(ts).size).toBe(ts.length)
    expect(
      stepPoints([
        [0, 1],
        [2, 1],
        [2, 2],
        [4, 2],
      ]),
    ).toEqual([
      [0, 1],
      [2, 2],
      [4, 2],
    ])
  })
  it("подсказка: одна строка на ряд; одна строка", () => {
    const tip = axisTip((v) => `t${v}`)([
      { seriesIndex: 0, seriesName: "plan", marker: "", value: [15, 10], axisValue: 15, axisValueLabel: "" },
      { seriesIndex: 0, seriesName: "plan", marker: "", value: [15, 20], axisValue: 15, axisValueLabel: "" },
    ])
    expect(tip.match(/plan/g)).toHaveLength(1)
    expect(tip).toContain("20")
    expect(tip.startsWith("t15")).toBe(true)
  })
})

describe("echarts-wheel: колесо прокручивает страницу", () => {
  it("в option нет dataZoom inside, только слайдер", () => {
    const option = optionOf({ type: "time", y: ["y"], series: [{ name: "a", data: [[0, 1]] }] }, { lang: "en" }) as {
      dataZoom: Array<{ type: string }>
    }
    expect(option.dataZoom.map((d) => d.type)).toEqual(["slider"])
  })
  it("Ctrl+колесо: окно сужается вокруг курсора и не выходит за 0…100", () => {
    const zoomIn = wheelZoom(0, 100, 0.25, -300)
    expect(zoomIn.end - zoomIn.start).toBeLessThan(100)
    expect(zoomIn.start + (zoomIn.end - zoomIn.start) * 0.25).toBeCloseTo(25)
    const out = wheelZoom(0, 100, 0.5, 1000)
    expect(out).toEqual({ start: 0, end: 100 })
    expect(wheelZoom(90, 100, 1, 500).end).toBeLessThanOrEqual(100)
  })
})
