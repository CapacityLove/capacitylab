import { describe, expect, it } from "vitest"
import { optionOf } from "../src/ui/chart-option"
import { chartSvg } from "../src/ui/echart"
import { RecentItems } from "../src/ui/nav"

describe("cabinet-run-ui", () => {
  it("One stage: p95 per operation as horizontal bars, slowest on top", () => {
    const option = optionOf(
      {
        type: "stages",
        categories: ["stage_1"],
        y: "p95",
        series: [
          { name: "login", values: [120] },
          { name: "don_check", values: [480] },
          { name: "idle", values: [null] },
        ],
      },
      { lang: "en" },
    ) as { yAxis: { type: string; data: string[] }; series: Array<{ type: string }> }
    expect(option.yAxis.type).toBe("category")
    // Категории снизу вверх: самая долгая — последняя (сверху).
    expect(option.yAxis.data).toEqual(["login", "don_check"])
    expect(option.series[0]!.type).toBe("bar")
    const svg = chartSvg(
      optionOf(
        {
          type: "stages",
          categories: ["stage_1"],
          y: "p95",
          series: [
            { name: "login", values: [120] },
            { name: "don_check", values: [480] },
          ],
        },
        { lang: "en", ssr: true },
      ),
    )
    expect(svg).toContain("480 ms")
  })

  it("Several stages keep the line chart", () => {
    const option = optionOf(
      { type: "stages", categories: ["s1", "s2"], y: "p95", series: [{ name: "login", values: [1, 2] }] },
      { lang: "en" },
    ) as { xAxis: { data: string[] }; series: Array<{ type: string }> }
    expect(option.xAxis.data).toEqual(["s1", "s2"])
    expect(option.series[0]!.type).toBe("line")
  })

  it("Current run in Recent gets aria-current", () => {
    const html = String(
      RecentItems({
        current: "/account/runs/b",
        items: [
          { href: "/account/runs/a", label: "a", status: "done" },
          { href: "/account/runs/b", label: "b", status: "done" },
        ],
      }),
    )
    expect(html.match(/aria-current="page"/g)?.length).toBe(1)
    expect(html).toMatch(/href="\/account\/runs\/b"[^>]*aria-current="page"/)
  })
})

describe("cabinet-run-ui: time-of-day axis", () => {
  // 2026-12-14 12:33:00 UTC = 16:33 Asia/Yerevan (+04).
  const start = Date.UTC(2026, 11, 14, 12, 33, 0)
  const spec = {
    type: "time" as const,
    y: ["RPS"] as const,
    series: [
      {
        name: "plan",
        role: "plan" as const,
        data: [
          [0, 1],
          [1020, 1],
        ] as const,
      },
    ],
  }
  it("Clock: time axis from the start, labels hh:mm and tooltip hh:mm:ss in the page zone", () => {
    const option = optionOf(spec, { lang: "en", clock: { start, tz: "Asia/Yerevan" } }) as {
      xAxis: {
        type: string
        min: number
        max: number
        axisLabel: { formatter: (v: number) => string }
        axisPointer: { label: { formatter: (p: { value: number }) => string } }
      }
    }
    expect(option.xAxis.type).toBe("time")
    expect(option.xAxis.min).toBe(start)
    expect(option.xAxis.max).toBe(start + 1020_000)
    expect(option.xAxis.axisLabel.formatter(start + 120_000)).toBe("16:35")
    expect(option.xAxis.axisPointer.label.formatter({ value: start + 30_000 })).toBe("16:33:30")
  })
  it("Without clock: seconds from start", () => {
    const option = optionOf(spec, { lang: "en" }) as { xAxis: { type: string; min: number } }
    expect(option.xAxis.type).toBe("value")
    expect(option.xAxis.min).toBe(0)
  })
  it("SSR SVG shows the zone time on the axis", () => {
    const svg = chartSvg(optionOf(spec, { lang: "en", clock: { start, tz: "Asia/Yerevan" }, ssr: true }))
    expect(svg.startsWith("<svg")).toBe(true)
    expect(svg).toContain("viewBox")
    expect(svg).toMatch(/16:\d\d/)
  })
})
