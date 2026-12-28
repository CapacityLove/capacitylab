import { describe, expect, it } from "vitest"
import {
  colorOf,
  formatRate,
  OPERATION_GREY,
  OPERATION_PALETTE,
  rateUnitOf,
  scenarioOf,
  usd,
} from "../shared/views/units"

// cabinet-layout, задача 3: палитра операций, единицы нагрузки, доллары.

describe("палитра и единицы", () => {
  it("цвет операции один и тот же в плане, прогоне и сравнении одного сценария", () => {
    const operations = [
      { id: "op_home", name: "Главная", workflow: "browse" },
      { id: "op_search", name: "Поиск", workflow: "browse" },
      { id: "op_buy", name: "Купить", workflow: "buy" },
    ]
    // План — операции из предпросмотра, прогон — из runs.spec, сравнение — из spec базы: порядок тот же.
    const plan = scenarioOf(operations)
    const run = scenarioOf([...operations])
    const compare = scenarioOf(operations.map(({ id }) => ({ id })))
    for (const op of operations) {
      expect(colorOf(op.id, run)).toBe(colorOf(op.id, plan))
      expect(colorOf(op.id, compare)).toBe(colorOf(op.id, plan))
    }
    expect(new Set(operations.map((op) => colorOf(op.id, plan))).size).toBe(3)
  })

  it("32 операции разного цвета без серого, дальше — по кругу; неизвестная — серая", () => {
    const scenario = scenarioOf(Array.from({ length: 34 }, (_, i) => ({ id: `op${i}` })))
    const colors = scenario.map((op) => colorOf(op, scenario))
    expect(new Set(colors.slice(0, 32)).size).toBe(32)
    expect(colors.slice(0, 32)).toEqual([...OPERATION_PALETTE])
    expect(colors).not.toContain(OPERATION_GREY)
    expect(colors.slice(32)).toEqual(OPERATION_PALETTE.slice(0, 2))
    expect(colorOf("missing", scenario)).toBe(OPERATION_GREY)
  })

  it("40 итераций в секунду в TPM — «2 400 TPM»; по умолчанию TPS", () => {
    expect(formatRate(40, "tpm", "ru").replace(/\s/gu, " ")).toBe("2 400 TPM")
    expect(formatRate(40, "tpm", "en")).toBe("2,400 TPM")
    expect(formatRate(2.5, "tps", "en")).toBe("2.5 TPS")
    expect(formatRate(1, "tph", "en")).toBe("3,600 TPH")
    expect(rateUnitOf("tph")).toBe("tph")
    expect(rateUnitOf("rps")).toBe("tps")
    expect(rateUnitOf(undefined)).toBe("tps")
  })

  it("smoke за 1 кредит — $0.05; 120 кредитов — $6.00", () => {
    expect(usd(1)).toBe("$0.05")
    expect(usd(120)).toBe("$6.00")
    expect(usd(3)).toBe("$0.15")
  })
})
