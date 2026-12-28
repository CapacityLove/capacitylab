import { expect, test } from "bun:test"
import type { PlanProgram } from "../../shared/load-plan.js"
import { rescaleConstantPlan, splitByWeight } from "../../shared/open-plan.js"

test("VU по workflow в сумме ровно потолок: 6 равных workflow на 2500 и 3 на --max-vus 500", () => {
  expect(splitByWeight(2500, [1, 1, 1, 1, 1, 1]).reduce((a, b) => a + b, 0)).toBe(2500)
  expect(splitByWeight(500, [1, 1, 1]).reduce((a, b) => a + b, 0)).toBe(500)
  expect(splitByWeight(10, [1, 1, 1]).every((n) => n >= 3)).toBe(true)
})

test("пересчёт шага программы тоже не превышает потолок VU", () => {
  const workflow = (id: string) => ({
    id,
    role: "load" as const,
    maxInFlight: 1,
    arrivals: { kind: "open" as const },
    drainSeconds: 10,
    program: { id, name: id, steps: [{ stepId: "s", operationId: "op" }] } as unknown as PlanProgram,
    phases: [
      {
        id: "stage_1",
        startsAfterSeconds: 0,
        durationSeconds: 60,
        startRateMilli: 1000,
        rateMilli: 1000,
      },
    ],
  })
  const plan = { workflows: [workflow("a"), workflow("b"), workflow("c")] }
  const scaled = rescaleConstantPlan(plan, 100, { a: 1, b: 1, c: 1 }, 500)
  expect(scaled.workflows.reduce((sum, w) => sum + w.maxInFlight, 0)).toBe(500)
})
