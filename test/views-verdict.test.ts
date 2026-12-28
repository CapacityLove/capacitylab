import { describe, expect, it } from "vitest"
import { verdictOf } from "../shared/analysis/views/verdict"
import { formatDay, formatRecent, formatSpan } from "../shared/views/time"
import { formatNumber, formatShare, formatTps } from "../shared/views/units"
import { spreadLabels } from "../src/ui/svg"

const stage = (id: string, rate: number, p95: number, failed = 0) => ({
  id,
  duration_s: 10,
  start_rps: rate,
  target_rps: rate,
  requests: rate * 10,
  business_operations: rate * 10,
  planned: rate * 10,
  failed_rate: failed,
  latency_ms: { med: 1, p95, p99: p95 },
})

describe("вердикт кабинета", () => {
  it("предел между выдержанной и упавшей ступенью; все выдержаны; первая не выдержала; без ступеней — null", () => {
    expect(
      verdictOf(
        { duration_s: 30, stages: [stage("a", 10, 100), stage("b", 20, 150), stage("c", 30, 900, 0.12)] },
        undefined,
      ),
    ).toEqual({
      kind: "limit",
      held: 20,
      p95: 150,
      failed: 30,
      errors: 0.12,
      delivered: null,
    })
    expect(verdictOf({ duration_s: 20, stages: [stage("a", 10, 100), stage("b", 20, 150)] }, undefined)).toEqual({
      kind: "holds",
      held: 20,
      p95: 150,
      notRun: 0,
    })
    expect(verdictOf({ duration_s: 10, stages: [stage("a", 10, 900, 0.5)] }, undefined)).toMatchObject({
      kind: "below",
      failed: 10,
      errors: 0.5,
    })
    expect(verdictOf({ duration_s: 10, stages: [] }, undefined)).toBeNull()
  })

  it("остановка по SLO — выдержано до ступени остановки, как в отчёте", () => {
    const stages = [stage("a", 10, 100), stage("b", 20, 150), stage("c", 30, 5000)]
    expect(
      verdictOf(
        { duration_s: 30, stages, slo_stop: { stage_id: "c", breached: ["p95 5000 ms > 1000 ms"] } as never },
        undefined,
      ),
    ).toEqual({
      kind: "slo",
      stopped: true,
      held: 20,
      p95: 150,
      stoppedAt: 30,
      breached: ["p95 5000 ms > 1000 ms"],
    })
  })

  it("ничего не выдержано не на первой ступени — не «первая ступень»", () => {
    const ramp = { ...stage("ramp", 20, 100), start_rps: 10 }
    const hold = stage("hold", 20, 900, 0.2)
    expect(verdictOf({ duration_s: 20, stages: [ramp, hold] }, undefined)).toMatchObject({
      kind: "below",
      first: false,
    })
  })

  it("поиск — его ответ", () => {
    expect(
      verdictOf(
        {
          duration_s: 60,
          search: {
            from: 10,
            to: 100,
            precision: 0.05,
            last_pass: 40,
            first_fail: 42,
            end: "precision",
            decisions: [],
          } as never,
        },
        undefined,
      ),
    ).toMatchObject({
      kind: "search",
      end: "precision",
      pass: 40,
      p95: null,
      fail: 42,
    })
  })

  it("поиск — p95 на пределе берётся у ступени, выдержавшей last_pass", () => {
    const decisions = [
      { stage: "s1", rps: 40, outcome: "pass", start_s: 0, duration_s: 10 },
      { stage: "s2", rps: 42, outcome: "fail", start_s: 10, duration_s: 10 },
    ]
    const stages = [stage("s1", 40, 180), stage("s2", 42, 900, 0.1)]
    expect(
      verdictOf(
        {
          duration_s: 20,
          stages,
          search: {
            from: 10,
            to: 100,
            precision: 0.05,
            last_pass: 40,
            first_fail: 42,
            end: "precision",
            decisions,
          } as never,
        },
        undefined,
      ),
    ).toMatchObject({
      kind: "search",
      pass: 40,
      p95: 180,
    })
  })
})

describe("форматы кабинета", () => {
  it("числа и доли по-русски", () => {
    expect(formatNumber(3960, "ru")).toBe("3 960")
    expect(formatTps(16.5, "ru")).toBe("16,5")
    expect(formatTps(123.4, "ru")).toBe("123")
    expect(formatShare(0.004, "ru")).toBe("0,4 %")
    expect(formatShare(0, "ru")).toBe("0")
    expect(formatShare(0.019, "en")).toBe("1.9%")
  })

  it("дата шапки и строки поиска", () => {
    const at = Date.UTC(2026, 11, 10, 14, 20)
    expect(formatDay(at, "UTC", "ru")).toBe("10 дек")
    expect(formatSpan(at, at + 4 * 60_000, "UTC", "ru")).toBe("10 дек, 14:20–14:24")
    expect(formatSpan(at, undefined, "UTC", "en")).toBe("Dec 10, 14:20")
    expect(formatRecent(at, "UTC", "ru", at + 60_000)).toBe("сегодня 14:20")
    expect(formatRecent(at, "UTC", "ru", at + 86_400_000)).toBe("вчера 14:20")
    expect(formatRecent(at, "UTC", "ru", at + 3 * 86_400_000)).toBe("10 дек")
    expect(formatRecent(at, "UTC", "ru", Date.UTC(2027, 0, 5))).toBe("10 дек 2026")
  })
})

describe("подписи отрезков у оси", () => {
  it("ушедшие ниже оси поднимаются, зазор сохраняется", () => {
    expect(spreadLabels([95, 96, 97], 10, 100)).toEqual([80, 90, 100])
  })
})

describe("диапазон недели расписания", () => {
  it("один месяц — «7–13 декабря», по-английски «Dec 7–13»", async () => {
    const { rangeLabel } = await import("../src/ui/schedule")
    const days = Array.from({ length: 7 }, (_, i) => ({ date: `2026-12-${String(7 + i).padStart(2, "0")}` }))
    expect(rangeLabel("ru", { days } as never)).toBe("7–13 декабря")
    expect(rangeLabel("en", { days } as never)).toBe("Dec 7–13")
  })
})
