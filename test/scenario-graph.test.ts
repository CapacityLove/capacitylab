import { describe, expect, it } from "vitest"
import { planLoadOf, scenarioGraphOf, type ScenarioPlan } from "../shared/views/scenario"
import { SAMPLE_PLAN } from "../src/ui/sample"
import { PlanLoad, ScenarioGraph, workflowColor } from "../src/ui/scenario"
import { colorOf } from "../shared/views/units"

// scenario-funnel, задача 2: ScenarioGraph и PlanLoad на фикстурах.

describe("ScenarioGraph", () => {
  it("вход с TPS, транзакции с долей цветом, шаги с RPS; неизвестная доля — пустая точка и пунктир", () => {
    const scenario = scenarioGraphOf(SAMPLE_PLAN)
    const svg = String(ScenarioGraph({ lang: "ru", scenario, nameOf: (op) => op }))
    expect(svg).toContain(">20 TPS<")
    expect(svg).toContain(
      `fill="${workflowColor(0)}" font-weight="600" paint-order="stroke" stroke="var(--background)" stroke-width="4" stroke-linejoin="round">Browse · 70% · 14 TPS<`,
    )
    expect(svg).toContain("Buy · 30% · 6 TPS")
    expect(svg).toContain(
      `fill="${colorOf(
        "home",
        scenario.operations.map((o) => o.operation),
      )}"`,
    )
    expect(svg).toContain('fill="none" stroke="')
    expect(svg).toContain('stroke-dasharray="4 3"')
    expect(svg).toContain("доля после smoke")
  })

  it("имена шагов экранируются", () => {
    const plan: ScenarioPlan = {
      workflows: [
        {
          id: "w",
          role: "load",
          arrivals: { kind: "open" },
          phases: [{ startRateMilli: 1000, rateMilli: 1000 }],
          program: { name: "<b>W</b>", steps: [{ stepId: "s", operationId: "op" }] },
        },
      ],
    }
    const scenario = scenarioGraphOf(plan)
    const svg = String(ScenarioGraph({ lang: "en", scenario, nameOf: () => `<script>alert(1)</script>` }))
    expect(svg).not.toContain("<script>")
    expect(svg).not.toContain("<b>W</b>")
    expect(svg).toContain("&lt;script&gt;")
  })
})

describe("PlanLoad", () => {
  it("ступени стопкой операций с итогом; транзакции — TPS", () => {
    const scenario = scenarioGraphOf(SAMPLE_PLAN)
    const stages = planLoadOf(SAMPLE_PLAN, scenario)
    expect(stages.map((s) => s.id)).toEqual(["s1", "s2"])
    expect(stages[0]!.workflows).toEqual([
      { id: "browse", rate: 7 },
      { id: "buy", rate: 3 },
    ])
    expect(stages[0]!.operations.find((o) => o.operation === "home")).toEqual({
      operation: "home",
      rate: 10,
      unknown: false,
    })
    expect(stages[0]!.operations.find((o) => o.operation === "pay")?.unknown).toBe(true)
    const operations = String(PlanLoad({ lang: "ru", stages, scenario, mode: "operations", nameOf: (op) => op }))
    expect(operations).toContain(">RPS<")
    expect(operations).toContain('fill-opacity="0.45"')
    const transactions = String(PlanLoad({ lang: "ru", stages, scenario, mode: "transactions", nameOf: (op) => op }))
    expect(transactions).toContain(">TPS<")
    expect(transactions).toContain(">10<")
    expect(transactions).toContain(">20<")
  })
})
