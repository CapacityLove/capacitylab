// Разница сценариев и поиск сдвига (`report.scenario-diff`, `report.trends`): чистые правила.
import { describe, expect, it } from "bun:test"
import { scenarioDiffOf, scenarioLines, scenarioOutline } from "../../shared/analysis/scenario.js"
import { shiftOf } from "../../shared/analysis/shift.js"
import { trendLines } from "../../shared/analysis/trend.js"
import type { LoadPlan } from "../../shared/load-plan.js"
import { plan as fixture } from "../../test/plan-fixture.js"

const diff = (a: unknown, b: unknown, secrets: Record<string, string> = {}) =>
  scenarioDiffOf(scenarioOutline(a as LoadPlan, secrets), scenarioOutline(b as LoadPlan, secrets))

describe("the difference of two scenarios", () => {
  it("is empty for another order of keys", () => {
    const reversed = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(reversed)
        : typeof value === "object" && value !== null
          ? Object.fromEntries(
              Object.entries(value)
                .reverse()
                .map(([key, item]) => [key, reversed(item)]),
            )
          : value
    expect(diff(fixture(), reversed(fixture()))).toEqual({ changed: false, items: [], total: 0 })
  })

  it("names an added step, a new rate and what a step sends", () => {
    const base = fixture({ headers: { accept: "a" } })
    const run = structuredClone(fixture({ headers: { accept: "b" } }))
    run.operations.push({ ...run.operations[0]!, id: "op_promo", path: "/promo" })
    run.workflows[0]!.program.steps.push({ stepId: "apply-promo", operationId: "op_promo" })
    run.workflows[0]!.phases[0]!.rateMilli = 30_000
    const found = diff(base, run)
    expect(scenarioLines(found)).toEqual([
      "The scenario changed: a difference may come from the test itself.",
      "  ~ browse/phases/stage_1/rate: 20 → 30",
      "  ~ browse/cart/request/headers/accept: a → b",
      "  + browse/apply-promo",
    ])
  })

  it("never shows a secret, a private header or a row of a table", () => {
    const base = fixture({ body: { note: "x" }, headers: { authorization: "Basic abc" } })
    const run = {
      ...fixture({ body: { note: "key-12345 inside" }, headers: { authorization: "Basic def" } }),
      data: { users: [{ email: "ann@example.com" }] },
    }
    const text = JSON.stringify([
      diff(base, run, { SHOP_KEY: "key-12345" }),
      scenarioOutline(run as never, { SHOP_KEY: "key-12345" }),
    ])
    for (const hidden of ["key-12345", "Basic", "ann@"]) expect(text).not.toContain(hidden)
    expect(text).toContain("{SHOP_KEY} inside")
  })

  it("hides a private value that is named beside it", () => {
    const plan = structuredClone(fixture({}))
    const parameters = [
      { in: "header", name: "Authorization", value: "Basic abc" },
      { in: "cookie", name: "session_token", value: ["t-1", "t-2"] },
      { in: "header", name: "X-Api-Key", value: "{$inputs.key}" },
      { in: "query", name: "page", value: "seven" },
    ]
    plan.workflows[0]!.program.steps[0] = { ...plan.workflows[0]!.program.steps[0]!, parameters } as never
    const text = JSON.stringify(scenarioOutline(plan as never))
    for (const hidden of ["Basic", "t-1", "t-2"]) expect(text).not.toContain(hidden)
    expect(text).toContain("{$inputs.key}")
    expect(text).toContain("seven")
  })

  it("keeps 50 lines and the count", () => {
    const many = (n: number) =>
      fixture({ headers: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`h${i}`, `${n}`])) })
    const found = diff(many(1), many(2))
    expect([found.items.length, found.total]).toEqual([50, 60])
    expect(scenarioLines(found).at(-1)).toBe("  … 10 more")
  })
})

/** Нормальный шум с зерном: ряд повторяется от запуска к запуску. */
const noise = (seed: number) => {
  let state = seed
  const uniform = () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return (state + 0.5) / 2 ** 32
  }
  return () => Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform())
}

describe("the shift of a series", () => {
  it("names the run a jump of 20 % starts at, within one", () => {
    let near = 0
    for (let seed = 1; seed <= 200; seed++) {
      const next = noise(seed)
      const found = shiftOf(Array.from({ length: 20 }, (_, i) => (i >= 11 ? 120 : 100) * (1 + 0.05 * next())))
      if (found?.shift !== undefined && Math.abs(found.shift.index - 11) <= 1) near++
    }
    expect(near).toBeGreaterThanOrEqual(190)
  })

  it("sees none in series without a jump, at most 5 % by mistake", () => {
    for (const length of [8, 12, 20, 100]) {
      let mistaken = 0
      for (let seed = 1; seed <= 1000; seed++) {
        const next = noise(seed * 7)
        if (shiftOf(Array.from({ length }, () => 100 * (1 + 0.05 * next())))?.shift !== undefined) mistaken++
      }
      expect({ length, few: mistaken <= 50 }).toEqual({ length, few: true })
    }
  })

  it("needs eight points, and equal ones have no shift", () => {
    expect(shiftOf([1, 1, 1, 9, 9, 9, 9])).toBeUndefined()
    expect(shiftOf(Array.from({ length: 8 }, () => 5))).toEqual({ noise: 0 })
  })

  it("prints the verdict with the tags of the run", () => {
    const point = (run_id: string, value: number, tags: string[] = []) => ({
      ...{ run_id, value, tags, at: "2026-01-12T02:00:00.000Z", comparable: true, baseline: false },
    })
    expect(
      trendLines({
        ...{ metric: "p95", noise: 0.07, needed: 8, shift: { run_id: "run_k", before: 184, after: 231 } },
        points: [point("run_a", 184), point("run_k", 231, ["v1.8.0"])],
      }).at(-1),
    ).toBe("Shift: from 184 ms to 231 ms (+26 %) since run_k, v1.8.0, 2026-01-12. The noise of the series is ±7.0 %.")
  })
})
