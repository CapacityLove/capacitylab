import { describe, expect, it } from "vitest"
import { factCurve, planCurve, runStateOf, stageMarks } from "../shared/analysis/views/run"

const stage = (id: string, rate: number, started: number, planned?: number) => ({
  id,
  duration_s: 60,
  start_rps: rate,
  target_rps: rate,
  requests: started * 2,
  business_operations: started,
  failed_rate: 0,
  latency_ms: { med: 10, p95: 20, p99: 30 },
  ...(planned === undefined ? {} : { planned }),
})

describe("модель вида прогона", () => {
  it("план 5→10 итераций/s по 60 s и два запроса на итерацию — ступени 10 и 20 запросов/s", () => {
    const spec = {
      rps: 10,
      duration_s: 120,
      workflows: [{ id: "buy", steps: 2 }],
      schedule: [
        {
          id: "buy",
          phases: [
            { startsAfterSeconds: 0, durationSeconds: 60, startRateMilli: 5000, rateMilli: 5000 },
            { startsAfterSeconds: 60, durationSeconds: 60, startRateMilli: 10000, rateMilli: 10000 },
          ],
        },
      ],
    }
    expect(planCurve(spec)).toEqual([
      { t: 0, v: 10 },
      { t: 60, v: 10 },
      { t: 60, v: 20 },
      { t: 120, v: 20 },
    ])
  })

  it("два workflow складываются, рампа остаётся рампой", () => {
    const spec = {
      rps: 3,
      duration_s: 10,
      workflows: [
        { id: "a", steps: 1 },
        { id: "b", steps: 3, background: true as const },
      ],
      schedule: [
        { id: "a", phases: [{ startsAfterSeconds: 0, durationSeconds: 10, startRateMilli: 0, rateMilli: 2000 }] },
        { id: "b", phases: [{ startsAfterSeconds: 0, durationSeconds: 10, startRateMilli: 1000, rateMilli: 1000 }] },
      ],
    }
    expect(planCurve(spec)).toEqual([
      { t: 0, v: 3 },
      { t: 10, v: 5 },
    ])
  })

  it("без расписания — ступени сводки, без них — ровная частота", () => {
    const base = { rps: 4, duration_s: 30, workflows: [{ id: "a", steps: 2 }] }
    expect(planCurve(base, { stages: [stage("s1", 5, 300), stage("s2", 10, 600)] })).toEqual([
      { t: 0, v: 10 },
      { t: 60, v: 10 },
      { t: 60, v: 20 },
      { t: 120, v: 20 },
    ])
    expect(planCurve(base, null)).toEqual([
      { t: 0, v: 8 },
      { t: 30, v: 8 },
    ])
  })

  it("недобор: 420 из 600 — да, 300 из 300 — нет", () => {
    const marks = stageMarks({ duration_s: 120, stages: [stage("s1", 5, 300, 300), stage("s2", 10, 420, 600)] })
    expect(marks.map((m) => [m.id, m.shortfall])).toEqual([
      ["s1", false],
      ["s2", true],
    ])
    expect(marks[1]).toMatchObject({ from: 60, to: 120 })
  })

  it("состояние страницы и факт из timeline", () => {
    expect(runStateOf("starting", false)).toBe("plan")
    expect(runStateOf("running", false)).toBe("plan")
    expect(runStateOf("running", true)).toBe("live")
    expect(runStateOf("stopped", false)).toBe("final")
    expect(
      factCurve({
        duration_s: 1,
        rps_actual: 9,
        timeline: [{ t_s: 1, seconds: 1, sent: 9, failed: 0, rps: 9, med_ms: 5, p99_ms: 9, in_flight: 1 }],
      }),
    ).toEqual([{ t: 1, v: 9 }])
    expect(factCurve(null)).toEqual([])
    // Сводка без timeline (прежний генератор): факт — ступенька на шедшую ступень, без ступеней — средняя частота.
    const stage = (id: string, requests: number) => ({
      id,
      duration_s: 20,
      start_rps: 5,
      target_rps: 5,
      requests,
      business_operations: requests,
      failed_rate: 0,
      latency_ms: { med: 1, p95: 2, p99: 3 },
    })
    expect(
      factCurve({ duration_s: 50, rps_actual: 0, stages: [stage("a", 100), stage("b", 200), stage("c", 0)] }),
    ).toEqual([
      { t: 0, v: 5 },
      { t: 20, v: 5 },
      { t: 20, v: 10 },
      { t: 40, v: 10 },
      { t: 40, v: 0 },
      { t: 50, v: 0 },
    ])
    expect(factCurve({ duration_s: 30, rps_actual: 12 })).toEqual([
      { t: 0, v: 12 },
      { t: 30, v: 12 },
    ])
  })
})
