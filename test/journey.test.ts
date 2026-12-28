import { describe, expect, it } from "vitest"
import { journeyOf } from "../shared/views/journey"
import { initialsOf } from "../src/ui/nav"

const states = (input: Parameters<typeof journeyOf>[0]) => journeyOf(input)?.map((s) => `${s.step}:${s.state}`)

describe("путь до первого прогона", () => {
  it("каждый шаг: готов, текущий, ещё нет", () => {
    expect(states({ firstUsedAt: null, lastPlanDigest: null, smokeDone: false, runDone: false })).toEqual([
      "connect:current",
      "plan:todo",
      "smoke:todo",
      "run:todo",
    ])
    expect(states({ firstUsedAt: 1, lastPlanDigest: null, smokeDone: false, runDone: false })).toEqual([
      "connect:done",
      "plan:current",
      "smoke:todo",
      "run:todo",
    ])
    expect(states({ firstUsedAt: 1, lastPlanDigest: "d", smokeDone: false, runDone: false })).toEqual([
      "connect:done",
      "plan:done",
      "smoke:current",
      "run:todo",
    ])
    expect(states({ firstUsedAt: 1, lastPlanDigest: "d", smokeDone: true, runDone: false })).toEqual([
      "connect:done",
      "plan:done",
      "smoke:done",
      "run:current",
    ])
    // Готовый поздний шаг не делает текущим ранний неготовый: текущий — первый неготовый.
    expect(states({ firstUsedAt: null, lastPlanDigest: null, smokeDone: true, runDone: false })).toEqual([
      "connect:current",
      "plan:todo",
      "smoke:done",
      "run:todo",
    ])
  })

  it("после завершённого не-smoke прогона пути нет", () => {
    expect(journeyOf({ firstUsedAt: 1, lastPlanDigest: "d", smokeDone: true, runDone: true })).toBeNull()
    expect(journeyOf({ firstUsedAt: null, lastPlanDigest: null, smokeDone: false, runDone: true })).toBeNull()
  })

  it("инициалы — из почты", () => {
    expect(initialsOf("dmitry@example.com")).toBe("DM")
  })
})
