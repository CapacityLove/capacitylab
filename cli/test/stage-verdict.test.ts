import { expect, test } from "bun:test"
import { histogramCountAtMost, histogramOf } from "../../shared/analysis/histogram.js"
import { invalidSecondsIn, stageNotDelivered, unsentSlotViolations } from "../../shared/analysis/self-check.js"
import { judgeShare, minSample, wilson } from "../../shared/analysis/share-test.js"
import { stageElapsed } from "../../shared/analysis/stages.js"
import {
  stageVerdict,
  stageVerdicts,
  adaptiveHoldNote,
  type SharedStageSummary,
  type SharedStopCondition,
} from "../../shared/analysis/verdict.js"
import type { CloudRunSummary } from "../cloud-runner.js"
import { evaluateGate } from "../gate.js"

const p95Under800: SharedStopCondition = {
  label: "p95 < 800 ms",
  bounds: [{ metric: "latency", percentile: 95, maxMs: 800 }],
}

/** A stage of `fast` answers at 100 ms and `slow` at 2 s, 60 s at 10 it/s. */
function stage(fast: number, slow = 0, extra: Partial<SharedStageSummary> = {}): SharedStageSummary {
  return {
    id: "s1",
    duration_s: 60,
    start_rps: 10,
    target_rps: 10,
    requests: fast + slow,
    business_operations: fast + slow,
    failed_rate: 0,
    latency_ms: { med: 100, p95: slow > 0 ? 2000 : 100, p99: slow > 0 ? 2000 : 100 },
    latency_hist: histogramOf(
      (
        [
          [100_000, fast],
          [2_000_000, slow],
        ] as const
      ).filter(([, count]) => count > 0),
      7,
    ),
    ...extra,
  }
}

test("Wilson gives the minimum samples: 73 for p95, 381 for p99, same as internal/verdict", () => {
  expect(minSample(0.95)).toBe(73)
  expect(minSample(0.99)).toBe(381)
  expect(wilson(72, 72).lo).toBeLessThan(0.95)
  expect(wilson(73, 73).lo).toBeGreaterThanOrEqual(0.95)
  expect(judgeShare(390, 400, 0.95)).toBe("pass")
  expect(judgeShare(350, 400, 0.95)).toBe("fail")
})

test("377 of 400 within the bound is inconclusive", () => {
  expect(judgeShare(377, 400, 0.95)).toBe("inconclusive")
  expect(stageVerdict(stage(377, 23), { conditions: [p95Under800] }).outcome).toBe("inconclusive")
})

test("72 answers without a violation are too few, 73 pass; 20 answers are too few", () => {
  expect(stageVerdict(stage(72), { conditions: [p95Under800] }).outcome).toBe("too_few")
  expect(stageVerdict(stage(73), { conditions: [p95Under800] }).outcome).toBe("pass")
  expect(stageVerdict(stage(20), { conditions: [p95Under800] }).outcome).toBe("too_few")
  expect(judgeShare(20, 20, 0.95)).toBe("too_few")
})

test("generator self-check thresholds: 5% of seconds, 1% unsent_dispatch", () => {
  // 60 s stage: 3 bad seconds is 5% (still valid), 4 is over.
  expect(stageNotDelivered(stage(600), 60, 3)).toBeUndefined()
  expect(stageNotDelivered(stage(600), 60, 4)).toBeDefined()
  // 1000 planned: 10 not started with a free slot is 1% (still valid), 11 is over.
  expect(stageNotDelivered(stage(990, 0, { planned: 1000, unsent_dispatch: 10 }), 60, 0)).toBeUndefined()
  expect(stageNotDelivered(stage(989, 0, { planned: 1000, unsent_dispatch: 11 }), 60, 0)).toBeDefined()
  // Not delivered comes before every SLO check, even a clean one.
  expect(stageVerdict(stage(600), { invalidSeconds: 4, conditions: [p95Under800] }).outcome).toBe("not_delivered")
  // Invalid seconds come from the timeline: invalid_seconds, else a one-second point's dispatch delay.
  const timeline = [
    { t_s: 0, seconds: 1, dispatch_delay_p99_ms: 6 },
    { t_s: 1, seconds: 1, dispatch_delay_p99_ms: 5, slot_wait_p99_ms: 900 },
    { t_s: 2, seconds: 2, invalid_seconds: 2 },
    { t_s: 60, seconds: 1, invalid_seconds: 1 },
  ]
  expect(invalidSecondsIn({ timeline }, 0, 60)).toBe(3)
})

test("a slow target does not make the generator 'not deliver': slot waits and unsent_slot go to the SLO", () => {
  const slow = stage(300, 300, {
    planned: 1000,
    unsent_dispatch: 0,
    unsent_slot: 400,
    slot_wait_p99_ms: 5000,
    dispatch_delay_p99_ms: 0.8,
  })
  const timeline = Array.from({ length: 60 }, (_, t) => ({
    t_s: t,
    seconds: 1,
    dispatch_delay_p99_ms: 0.8,
    slot_wait_p99_ms: 5000,
    invalid_seconds: 0,
  }))
  const verdict = stageVerdicts({ stages: [slow, { ...slow, id: "s2" }], duration_s: 120, timeline }, [p95Under800])
  expect(verdict.rows[0]!.outcome).toBe("fail")
  expect(verdict.rows[0]!.notDelivered).toBeUndefined()
  expect(verdict.rows[0]!.conditions[0]!.n).toBe(1000)
})

test("unsent_slot is one violation for the first step, the iteration and all requests, none for steps 2..N", () => {
  expect(unsentSlotViolations(10, { stepIndex: 0 })).toBe(10)
  expect(unsentSlotViolations(10, { stepIndex: 1 })).toBe(0)
  expect(unsentSlotViolations(10, { stepIndex: 2 })).toBe(0)
  expect(unsentSlotViolations(10, "iteration")).toBe(10)
  expect(unsentSlotViolations(10, "all_requests")).toBe(10)

  const fast = histogramOf([[100_000, 100]], 7)
  const threeSteps = stage(300, 0, {
    unsent_slot: 10,
    steps: [
      {
        operation: "login",
        requests: 100,
        failed: 0,
        latency_ms: { med: 100, p95: 100 },
        latency_hist: fast,
        intended_hist: fast,
      },
      { operation: "browse", requests: 100, failed: 0, latency_ms: { med: 100, p95: 100 }, latency_hist: fast },
      { operation: "buy", requests: 100, failed: 0, latency_ms: { med: 100, p95: 100 }, latency_hist: fast },
    ],
  })
  const perStep = stageVerdict(threeSteps, { conditions: [{ ...p95Under800, operations: ["login", "browse", "buy"] }] })
  expect(perStep.conditions.map((c) => [c.label, c.good, c.n])).toEqual([
    ["p95 < 800 ms (login)", 100, 110],
    ["p95 < 800 ms (browse)", 100, 100],
    ["p95 < 800 ms (buy)", 100, 100],
  ])
  const overall = stageVerdict(threeSteps, { conditions: [p95Under800] })
  expect(overall.conditions.map((c) => [c.good, c.n])).toEqual([[300, 310]])
  // Unsent ticks never count as errors.
  const errors = stageVerdict(threeSteps, { conditions: [{ label: "errors < 5%", bounds: [], errorRatio: 0.05 }] })
  expect(errors.conditions.map((c) => [c.good, c.n])).toEqual([[300, 300]])
})

test("a ramp that passed on its way to a rate that then failed does not prove it", () => {
  const stages = [
    { ...stage(600), id: "a", start_rps: 12, target_rps: 12 },
    { ...stage(600), id: "b", start_rps: 12, target_rps: 15 },
    { ...stage(300, 300), id: "c", start_rps: 15, target_rps: 15 },
  ]
  expect(stageVerdicts({ stages, duration_s: 180 }, [p95Under800]).lastPass?.stage.id).toBe("a")
})

test("lastPass is the highest pass below the first fail; inconclusive and too few do not move it", () => {
  const stages = [
    { ...stage(600), id: "a", target_rps: 10 },
    { ...stage(570, 30), id: "b", target_rps: 20 },
    { ...stage(600), id: "c", target_rps: 30 },
    { ...stage(300, 300), id: "d", target_rps: 40 },
    { ...stage(600), id: "e", target_rps: 50 },
  ]
  const verdicts = stageVerdicts({ stages, duration_s: 300 }, [p95Under800])
  expect(verdicts.rows.map((row) => row.outcome)).toEqual(["pass", "inconclusive", "pass", "fail", "pass"])
  expect(verdicts.lastPass?.stage.id).toBe("c")
  expect(verdicts.firstFail?.stage.id).toBe("d")
  // Without an SLO the old rule decides: a held stage passes, one that started too few iterations fails.
  const old = stageVerdicts({ stages, duration_s: 300 })
  expect(old.rows.map((row) => row.outcome)).toEqual(["pass", "fail", "fail", "fail", "fail"])
  expect(old.rows.every((row) => row.conditions.length === 0)).toBe(true)
})

test("turn_pXX counts no_audio and timeout over the bound and needs Wilson minimum answers", () => {
  const voice = (good: number, slow: number, noAudio: number, timeout: number) => ({
    turns: good + slow + noAudio + timeout,
    completed: good + slow,
    no_audio: noAudio,
    timeout,
    turn_ms: { med: 500, p95: 1800, p99: 2200 },
    turn_hist: histogramOf(
      [
        [500_000, good],
        [1800_000, slow],
      ].filter(([, c]) => (c as number) > 0) as any,
      7,
    ),
    agent_speech_ms: { med: 1000, p95: 2000, p99: 2500 },
  })
  const cond: SharedStopCondition = { label: "turn_p95<1s", bounds: [{ metric: "turn", percentile: 95, maxMs: 1000 }] }
  const mixed = stage(100, 0, { voice: voice(70, 10, 20, 0) })
  expect(stageVerdict(mixed, { conditions: [cond] }).outcome).toBe("fail")
  const few = stage(42, 0, { voice: voice(40, 0, 2, 0) })
  expect(stageVerdict(few, { conditions: [cond] }).outcome).toBe("too_few")
  const ok = stage(100, 0, { voice: voice(100, 0, 0, 0) })
  expect(stageVerdict(ok, { conditions: [cond] }).outcome).toBe("pass")
})

test("first_text and first_tool judge only streams with the metric: tool-only and final turns do not fail each other", () => {
  const firstTextHist = histogramOf([[1000_000, 100]], 7)
  const firstToolHist = histogramOf([[1500_000, 80]], 7)
  const loopStage = stage(180, 0, {
    stream: {
      requests: 180,
      events: 1800,
      output_tokens: 9000,
      first_event_ms: { med: 200, p95: 400, p99: 500 },
      first_event_hist: histogramOf([[200_000, 180]], 7),
      no_first_event: 0,
      first_text_ms: { med: 1000, p95: 1000, p99: 1000 },
      first_text_hist: firstTextHist,
      no_first_text: 80,
      first_tool_ms: { med: 1500, p95: 1500, p99: 1500 },
      first_tool_hist: firstToolHist,
      no_first_tool: 100,
      tool_calls: 80,
      input_tokens: 3600,
    },
  })
  const conditions: SharedStopCondition[] = [
    { label: "first_text_p95<1.5s", bounds: [{ metric: "first_text", percentile: 95, maxMs: 1500 }] },
    { label: "first_tool_p95<3s", bounds: [{ metric: "first_tool", percentile: 95, maxMs: 3000 }] },
  ]
  const verdict = stageVerdict(loopStage, { conditions })
  expect(verdict.outcome).toBe("pass")
  expect(verdict.conditions.map((c) => [c.label, c.outcome, c.n])).toEqual([
    ["first_text_p95<1.5s", "pass", 100],
    ["first_tool_p95<3s", "pass", 80],
  ])
  // 60 text and 40 tool streams are both below 73 for p95: qualifying streams only, too few answers.
  const small = stage(100, 0, {
    stream: {
      ...loopStage.stream!,
      requests: 100,
      no_first_text: 40,
      first_text_hist: histogramOf([[1000_000, 60]], 7),
      no_first_tool: 60,
      first_tool_hist: histogramOf([[1500_000, 40]], 7),
    },
  })
  const smallVerdict = stageVerdict(small, { conditions })
  expect(smallVerdict.conditions.map((c) => [c.outcome, c.n])).toEqual([
    ["too_few", 60],
    ["too_few", 40],
  ])
  // 40 text streams < 73 for p95: too few answers, not pass/fail.
  const few = stage(100, 0, {
    stream: {
      requests: 100,
      events: 100,
      output_tokens: 100,
      first_event_ms: { med: 100, p95: 100, p99: 100 },
      first_event_hist: histogramOf([[100_000, 100]], 7),
      no_first_event: 0,
      first_text_ms: { med: 1000, p95: 1000, p99: 1000 },
      first_text_hist: histogramOf([[1000_000, 40]], 7),
      no_first_text: 60,
      no_first_tool: 100,
      tool_calls: 0,
    },
  })
  expect(stageVerdict(few, { conditions: [conditions[0]!] }).outcome).toBe("too_few")
  // Breach on tool turns fails first_tool.
  const slowTool = stage(100, 0, {
    stream: {
      ...few.stream!,
      first_tool_ms: { med: 4000, p95: 4000, p99: 4000 },
      first_tool_hist: histogramOf([[4000_000, 80]], 7),
      no_first_tool: 20,
    },
  })
  expect(stageVerdict(slowTool, { conditions: [conditions[1]!] }).outcome).toBe("fail")
  // Old summary without new fields: no invented violation, and no pass either (#691).
  const old = stageVerdict(stage(600, 0), { conditions: [conditions[0]!] })
  expect(old.outcome).toBe("unmeasured")
  expect(old.conditions.map((c) => [c.label, c.outcome])).toEqual([["first_text_p95<1.5s", "unmeasured"]])
})

const run: CloudRunSummary = {
  schema: "capacitylab.summary/2",
  precision: "exact",
  requests: 600,
  failed_rate: 0,
  unsent_dispatch: 0,
  unsent_slot: 0,
  rps_actual: 10,
  duration_s: 60,
  latency_ms: { avg: 100, min: 90, med: 100, p90: 100, p95: 100, p99: 100, max: 120 },
  statuses: { "2xx": 600 },
  latency_hist: histogramOf([[100_000, 600]], 7),
}

test("gate reasons: not delivered is the generator, too few and inconclusive are not measured, a fail fails", () => {
  expect(evaluateGate(run, undefined, [p95Under800]).ending.reason).toBe("passed")
  expect(evaluateGate({ ...run, planned: 600, unsent_dispatch: 20 }, undefined, [p95Under800]).ending.reason).toBe(
    "generator_failed",
  )
  // Without an SLO the generator's own check still counts.
  expect(evaluateGate({ ...run, planned: 600, unsent_dispatch: 20 }).ending).toEqual({
    reason: "generator_failed",
    legacy: 1,
  })
  expect(
    evaluateGate({ ...run, requests: 20, latency_hist: histogramOf([[100_000, 20]], 7) }, undefined, [p95Under800])
      .ending.reason,
  ).toBe("not_measured")
  const near = evaluateGate(
    {
      ...run,
      requests: 400,
      latency_hist: histogramOf(
        [
          [100_000, 377],
          [2_000_000, 23],
        ],
        7,
      ),
    },
    undefined,
    [p95Under800],
  )
  expect(near.ending).toEqual({ reason: "not_measured", legacy: 3 })
  expect(near.failures).toContain(
    "SLO not confirmed: p95 < 800 ms: 377 of 400 within it; the limit is near, run longer to decide",
  )
  expect(
    evaluateGate(
      {
        ...run,
        requests: 400,
        latency_hist: histogramOf(
          [
            [100_000, 300],
            [2_000_000, 100],
          ],
          7,
        ),
      },
      undefined,
      [p95Under800],
    ).ending.reason,
  ).toBe("gate_failed")
  // A converted summary (no planned, no self-check) keeps the old gate: nothing new fails it.
  expect(evaluateGate({ ...run, latency_hist: undefined }).ending.reason).toBe("passed")
})

test("a converted (coarse) summary or one without the self-check never gets 'not delivered' from its dispatch delay", () => {
  const timeline = Array.from({ length: 60 }, (_, t) => ({ t_s: t, seconds: 1, dispatch_delay_p99_ms: 50 }))
  const stages = [stage(600), { ...stage(600), id: "s2" }]
  expect(invalidSecondsIn({ timeline, precision: "coarse" }, 0, 60)).toBe(0)
  expect(invalidSecondsIn({ timeline, precision: "exact" }, 0, 60)).toBe(0)
  expect(
    stageVerdicts({ stages, duration_s: 120, timeline, precision: "coarse" }, [p95Under800]).rows[0]!.outcome,
  ).toBe("pass")
  // With the self-check (a generator field) the same one-second points count.
  const health = { lag_p99_ms: 1, sched_p99_max_ms: 1, cpu_pct_max: 30, rss_max_mb: 100, invalid_seconds: 60 }
  expect(invalidSecondsIn({ timeline, precision: "exact", generator: health }, 0, 60)).toBe(60)
  expect(stageVerdicts({ stages, duration_s: 120, timeline, generator: health }, [p95Under800]).rows[0]!.outcome).toBe(
    "not_delivered",
  )
})

test("the count within a bound interpolates on the log scale inside the threshold bucket and floors", () => {
  // scale 0: bucket 6 is (64, 128] µs. 0.096 ms = 96 µs: log(96/64)/log(2) = 0.585 of the bucket.
  const coarse = { scale: 0, offset: 6, counts: [100, 50], zero: 3 }
  expect(histogramCountAtMost(coarse, 0.096)).toBe(3 + 58)
  expect(histogramCountAtMost(coarse, 0.128)).toBe(103)
  expect(histogramCountAtMost(coarse, 0.064)).toBe(3)
  expect(histogramCountAtMost(coarse, 1)).toBe(153)
  expect(histogramCountAtMost(coarse, 0)).toBe(3)
  // scale 7: everything well below the bound counts whole.
  expect(
    histogramCountAtMost(
      histogramOf(
        [
          [100_000, 377],
          [2_000_000, 23],
        ],
        7,
      ),
      800,
    ),
  ).toBe(377)
})

test("an inconclusive SLO is not masked by another SLO's too few answers", () => {
  const near = stage(377, 23)
  const verdict = stageVerdict(near, {
    conditions: [p95Under800, { label: "errors < 0.1%", bounds: [], errorRatio: 0.001 }],
  })
  expect(verdict.conditions.map((c) => c.outcome)).toEqual(["inconclusive", "too_few"])
  expect(verdict.outcome).toBe("inconclusive")
  expect(
    evaluateGate({ ...run, requests: 400, latency_hist: near.latency_hist }, undefined, [
      p95Under800,
      { label: "errors < 0.1%", bounds: [], errorRatio: 0.001 },
    ]).ending.reason,
  ).toBe("not_measured")
})

test("short smoke gates with an SLO are not measured: an error limit needs 381 requests at 1%", () => {
  const smoke = { ...run, requests: 300, latency_hist: histogramOf([[100_000, 300]], 7) }
  const result = evaluateGate(smoke, undefined, [{ label: "errors < 1%", bounds: [], errorRatio: 0.01 }])
  expect(result.ending.reason).toBe("not_measured")
  expect(result.failures[0]).toContain("too few answers")
})

test("a stage of --adaptive-hold that passed without stability at hold.max is inconclusive (unstable)", () => {
  const unstable = stage(400, 0, { adaptive_hold: { end: "unstable", min_s: 20, max_s: 60 } })
  const early = stage(400, 0, { id: "s2", duration_s: 21, adaptive_hold: { end: "pass", min_s: 20, max_s: 60 } })
  const { rows, lastPass } = stageVerdicts({ stages: [unstable, early], duration_s: 81 }, [p95Under800])
  expect(rows.map((row) => [row.outcome, row.unstable])).toEqual([
    ["inconclusive", true],
    ["pass", undefined],
  ])
  expect(lastPass?.stage).toBe(early)
  expect(adaptiveHoldNote(early)).toBe("closed at 21 s of 60: stable pass")
  expect(adaptiveHoldNote(stage(1))).toBe("")
})

test("a stage the run never reached (planned 0 at a rate) did not run: no 'too few answers' row", () => {
  const ran = stage(400, 0, { planned: 600 })
  const never = stage(0, 0, { id: "s2", duration_s: 60, requests: 0, business_operations: 0, planned: 0 })
  // The run ended 1 s into where s2 would have started: before, its 1 s counted as a run stage.
  const { rows } = stageVerdicts({ stages: [ran, never], duration_s: 61 }, [p95Under800])
  expect(rows.map((row) => row.stage.id)).toEqual(["s1"])
  expect(stageElapsed([ran, never], 61)).toEqual([60, 0])
})

test("a stage too slow for a single tick (0.01 rps for 60 s) still ran", () => {
  const rare = stage(0, 0, {
    duration_s: 60,
    start_rps: 0.01,
    target_rps: 0.01,
    requests: 0,
    business_operations: 0,
    planned: 0,
  })
  expect(stageElapsed([rare], 60)).toEqual([60])
})

test("a short stage with 1 late second of 10 is delivered; 3 of 10 are not", () => {
  const short = stage(100, 0, { duration_s: 10 })
  expect(stageVerdict(short, { invalidSeconds: 1, conditions: [p95Under800] }).outcome).toBe("pass")
  expect(stageVerdict(short, { invalidSeconds: 3, conditions: [p95Under800] }).outcome).toBe("not_delivered")
})

test("a stage without a latency histogram and with p95 = 0 was not measured: it never passes", () => {
  const { latency_hist: _, ...bare } = stage(600)
  const verdict = (p95: number) =>
    stageVerdict({ ...bare, latency_ms: { med: p95, p95, p99: p95 } }, { conditions: [p95Under800] }).outcome
  expect(verdict(0)).toBe("unmeasured")
  // A summary of an earlier engine: only the percentile.
  expect(verdict(100)).toBe("pass")
})
