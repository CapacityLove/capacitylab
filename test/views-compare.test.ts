import { describe, expect, it } from "vitest"
import { capacityPoints, compareWarnings, operationChanges } from "../shared/analysis/views/compare"
import { spreadLabels } from "../src/ui/svg"

const op = (operation: string, p95: number) => ({
  operation,
  method: "GET",
  path: `/${operation}`,
  requests: 100,
  latency_ms: { med: p95 / 2, p95, p99: p95 * 1.5 },
})
const stage = (id: string, rate: number, p95: number) => ({
  id,
  duration_s: 10,
  start_rps: rate,
  target_rps: rate,
  requests: rate * 10,
  business_operations: rate * 10,
  failed_rate: 0,
  latency_ms: { med: 1, p95, p99: p95 },
})

describe("модель сравнения", () => {
  it("ступени 5/10/20 — три точки кривой ёмкости", () => {
    expect(
      capacityPoints({ duration_s: 30, stages: [stage("a", 5, 100), stage("b", 10, 120), stage("c", 20, 300)] }),
    ).toEqual([
      { rate: 5, value: 100 },
      { rate: 10, value: 120 },
      { rate: 20, value: 300 },
    ])
    // Ступень, которая не шла (прогон кончился раньше), на кривую не попадает.
    expect(
      capacityPoints({ duration_s: 15, stages: [stage("a", 5, 100), stage("b", 10, 120), stage("c", 20, 300)] }).length,
    ).toBe(2)
  })

  it("медленно деградирующая операция — выше, спарклайн из восьми точек; операции без пары — пустая сторона", () => {
    const search = [200, 220, 240, 260, 280, 300, 320, 340]
    const history = search.map((p95, i) => ({ operations: [op("Поиск", p95), op("Главная", 100 + (i % 2))] }))
    const rows = operationChanges(
      history[6]!,
      { operations: [op("Поиск", 340), op("Главная", 101), op("Корзина", 50)] },
      history,
    )
    expect(rows[0]!.operation).toBe("Поиск")
    expect(rows[0]!.spark).toEqual(search)
    expect(Math.round(rows[0]!.pct!)).toBe(6)
    expect(rows.find((r) => r.operation === "Корзина")).toMatchObject({ base: null, run: 50, pct: null })
    expect(rows.at(-1)!.operation).toBe("Корзина")
  })

  it("p99 и ошибки: кривая и операции по выбранной метрике", () => {
    const failing = {
      ...stage("a", 10, 100),
      failed_rate: 0.02,
      steps: [{ operation: "Поиск", requests: 100, failed: 5, latency_ms: { med: 1, p95: 1 } }],
    }
    expect(capacityPoints({ duration_s: 10, stages: [failing] }, "errors")).toEqual([{ rate: 10, value: 2 }])
    expect(capacityPoints({ duration_s: 10, stages: [stage("a", 10, 100)] }, "p99")).toEqual([{ rate: 10, value: 100 }])
    const rows = operationChanges(
      { stages: [failing] },
      {
        stages: [
          { ...failing, steps: [{ operation: "Поиск", requests: 100, failed: 10, latency_ms: { med: 1, p95: 1 } }] },
        ],
      },
      [],
      "errors",
    )
    expect(rows).toMatchObject([{ operation: "Поиск", base: 5, run: 10, pct: 100 }])
    expect(
      operationChanges({ operations: [op("Поиск", 100)] }, { operations: [op("Поиск", 200)] }, [], "p99")[0],
    ).toMatchObject({ base: 150, run: 300 })
    // Ошибки: рост 0 → 20 % выше, чем 1 → 1,1 %, хотя у первого нет процента изменения.
    const steps = (rows: Array<[string, number]>) => ({
      stages: [
        {
          ...stage("a", 10, 1),
          steps: rows.map(([operation, failed]) => ({
            operation,
            requests: 1000,
            failed,
            latency_ms: { med: 1, p95: 1 },
          })),
        },
      ],
    })
    const order = operationChanges(
      steps([
        ["a", 10],
        ["b", 0],
      ]),
      steps([
        ["a", 11],
        ["b", 200],
      ]),
      [],
      "errors",
    ).map((r) => r.operation)
    expect(order).toEqual(["b", "a"])
  })

  it("предупреждения: другой хост, smoke, пересечение, другой сценарий", () => {
    const side = { label: "R1", targetOrigin: "https://a.example", digest: "d1", smoke: false }
    expect(compareWarnings(side, { ...side, label: "R2" })).toEqual([])
    expect(
      compareWarnings(side, {
        label: "R2",
        targetOrigin: "https://b.example",
        digest: "d2",
        smoke: true,
        overlapped: true,
      }).map((w) => w.kind),
    ).toEqual(["other_host", "smoke", "overlapped", "other_scenario"])
  })
})

describe("подписи отрезков", () => {
  it("близкие подписи раздвигаются, порядок сохраняется", () => {
    expect(spreadLabels([50, 51, 52, 100], 13)).toEqual([50, 63, 76, 100])
    expect(spreadLabels([52, 50], 13)).toEqual([63, 50])
  })
})
