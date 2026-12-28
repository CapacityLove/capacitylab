import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { handle } from "../src/app"
import { Bars, CapacityChart, DeltaChip, Spark } from "../src/ui/charts"
import { ChartsData, EChart } from "../src/ui/echart"
import { langOf } from "../src/ui/i18n"
import { Layout, page } from "../src/ui/layout"
import { linear, niceTicks } from "../src/ui/svg"
import { fakeLauncher, ORIGIN } from "./helpers"

/** Значения всех атрибутов data-* документа. */
async function dataAttributes(html: string): Promise<string[]> {
  const values: string[] = []
  await new HTMLRewriter()
    .on("*", {
      element: (el) => {
        for (const [name, value] of el.attributes)
          if (name?.startsWith("data-") && value !== undefined) values.push(value)
      },
    })
    .transform(new Response(html))
    .text()
  return values
}

describe("каркас кабинета", () => {
  it("шкала: круглые деления, ноль снизу, план пунктиром", () => {
    expect(niceTicks(0, 37)).toEqual([0, 10, 20, 30, 40])
    expect(niceTicks(0, 1.3)).toEqual([0, 0.5, 1, 1.5])
    expect(niceTicks(12, 88)).toEqual([0, 20, 40, 60, 80, 100])
    const y = linear([5, 37], 200, 0, { zero: true })
    expect(y.at(0)).toBe(200)
    expect(y.at(40)).toBe(0)
  })

  it("/account/ui отдаёт все компоненты на фикстурах", async () => {
    const fake = fakeLauncher()
    const response = await handle(
      new Request(`${ORIGIN}/account/ui`, { headers: { "accept-language": "ru-RU,ru;q=0.9" } }),
      env,
      fake,
      undefined,
      fake.prove,
    )
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/html")
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'")
    const html = await response.text()
    expect(html.startsWith("<!doctype html>")).toBe(true)
    expect(html).toContain('<html lang="ru">')
    expect(html).toContain('<link rel="stylesheet" href="/ui.css"/>')
    for (const part of ["EChart", "CapacityChart", "Bars", "Spark", "DeltaChip"]) expect(html).toContain(part)
    expect(html.match(/<svg/g)!.length).toBeGreaterThanOrEqual(4)
  })

  it("текст клиента экранируется и не попадает в data-*", async () => {
    const evil = `x"><script>alert(1)</script>@post('/account/delete')`
    const html = page(
      <Layout lang="en" title={evil}>
        <p>{evil}</p>
        <ChartsData
          data={{
            lang: "en",
            charts: {
              load: [
                {
                  when: {},
                  spec: {
                    type: "time",
                    y: [evil],
                    series: [
                      {
                        name: evil,
                        data: [
                          [0, 1],
                          [1, 2],
                        ],
                      },
                      { name: "b", data: [[0, 2]] },
                    ],
                  },
                },
              ],
            },
          }}
        />
        <EChart
          id="load"
          data={{ lang: "en", charts: {} }}
          variants={[
            {
              when: {},
              spec: {
                type: "time",
                y: [evil],
                series: [
                  {
                    name: evil,
                    data: [
                      [0, 1],
                      [1, 2],
                    ],
                  },
                  { name: "b", data: [[0, 2]] },
                ],
              },
            },
          ]}
        />
        <CapacityChart
          lang="en"
          series={[
            {
              name: evil,
              points: [
                { rate: 1, value: 10 },
                { rate: 2, value: 12 },
              ],
            },
          ]}
        />
        <Bars items={[{ label: evil, share: 1, color: `red;background:url(${evil})` }]} />
        <Spark values={[1, 2, 3]} />
        <DeltaChip pct={5} />
      </Layout>,
    )
    expect(html).not.toContain("<script>alert(1)</script>")
    expect(html).not.toContain("url(x")
    for (const value of await dataAttributes(html)) expect(value).not.toContain("@post")
  })

  it("язык: cookie важнее Accept-Language", () => {
    expect(langOf(new Request(ORIGIN, { headers: { "accept-language": "ru" } }))).toBe("ru")
    expect(langOf(new Request(ORIGIN, { headers: { "accept-language": "ru", cookie: "lang=en" } }))).toBe("en")
    expect(langOf(new Request(ORIGIN))).toBe("en")
  })

  it("DeltaChip и Spark на краях", () => {
    expect(String(<DeltaChip pct={null} />)).toContain("—")
    expect(String(<DeltaChip pct={12.6} />)).toContain("+13%")
    expect(String(<Spark values={[5]} />)).not.toContain("polyline")
  })
})
