import { expect, test } from "bun:test"
import type { CloudRunState, CloudRunSummary } from "../cloud-runner.js"
import { evaluateGate, renderMarkdown } from "../gate.js"
import { histogramOf } from "../../shared/analysis/histogram.js"

const base: CloudRunSummary = {
  requests: 18000,
  failed_rate: 0.001,
  schema: "capacitylab.summary/2" as const,
  precision: "exact" as const,
  unsent_dispatch: 0,
  unsent_slot: 0,
  rps_actual: 30,
  duration_s: 600,
  latency_ms: { avg: 60, min: 5, med: 50, p90: 100, p95: 120, p99: 200, max: 900 },
  statuses: { "2xx": 17982, "5xx": 18 },
}
/** Answers whose p95 is `p95` ms: 90 % well below, 5 % at it, 5 % above (what the service keeps per run, step, stream). */
const spread = (p95: number, n: number) =>
  histogramOf(
    [
      [p95 * 600, Math.round(n * 0.9)],
      [p95 * 1000, Math.round(n * 0.05)],
      [p95 * 1600, n - Math.round(n * 0.9) - Math.round(n * 0.05)],
    ],
    7,
  )
const withP95 = (p95: number) => ({ latency_ms: { ...base.latency_ms, p95 }, latency_hist: spread(p95, base.requests) })
const previous = {
  run_id: "aaaaaaaa-1111-2222-3333-444444444444",
  requests: 18000,
  created_at: "2026-12-03T10:00:00.000Z",
  explicit: false,
  pinned: true,
  same_scenario: true,
  same_schedule: true,
  rps_actual: 30,
  failed_rate: 0.001,
  latency_ms: { med: 48, p95: 100, p99: 180 },
}

test("the gate passes a clean comparable run and fails on SLO stop, abort, errors and p95 regression", () => {
  const rules = [
    { rule: "delivered", limit: 0.95, value: 1, outcome: "pass" },
    { rule: "errors", limit: 0.01, value: base.failed_rate, outcome: "pass" },
    { rule: "p95_regression", limit: 0.2, outcome: "pass" },
  ] as const
  expect(evaluateGate({ ...base, previous })).toEqual({
    rules,
    passed: true,
    failures: [],
    notes: ["run-to-run spread unknown (fewer than 3 comparable runs): every p95 is allowed the same regression"],
    ending: { reason: "passed" },
  })
  const slow = evaluateGate({ ...base, previous, ...withP95(125) })
  expect(slow.passed).toBe(false)
  expect(slow.failures[0]).toBe(
    "p95 of all requests: 100 ms → 125 ms (+25%, allowed 20%) against run aaaaaaaa, pinned baseline",
  )
  expect(
    evaluateGate({ ...base, previous, ...withP95(125) }, { maxErrorRatio: 0.01, maxP95Regression: 0.3 }).passed,
  ).toBe(true)
  expect(evaluateGate({ ...base, failed_rate: 0.02 }).failures).toEqual(["errors 2% >= 1%"])
  // Zero tolerance: any error fails, none passes.
  expect(evaluateGate({ ...base, failed_rate: 0.001 }, { maxErrorRatio: 0, maxP95Regression: 0.2 }).passed).toBe(false)
  expect(evaluateGate({ ...base, failed_rate: 0 }, { maxErrorRatio: 0, maxP95Regression: 0.2 }).passed).toBe(true)
  expect(
    evaluateGate({ ...base, slo_stop: { stage_id: "stage_2", breached: ["all requests: p95 900 ms >= 800 ms"] } })
      .failures,
  ).toEqual(["stopped on an SLO breach at stage_2: all requests: p95 900 ms >= 800 ms"])
  expect(evaluateGate({ ...base, generator_abort: { exit_code: 108 } }).passed).toBe(false)
  // A run that found no target to measure never passes, whatever its numbers say.
  const unanswered = evaluateGate({ ...base, target_stop: { reason: "no_response" } })
  expect(unanswered.passed).toBe(false)
  expect(unanswered.failures.join(" ")).toContain("the target gave no HTTP response")
  expect(evaluateGate({ ...base, target_stop: { reason: "certificate" } }).failures.join(" ")).toContain(
    "certificate is not valid for its name",
  )
})

test("no baseline or a different LOAD/ or schedule is a note, not a failure", () => {
  expect(evaluateGate(base)).toMatchObject({ passed: true, notes: [expect.stringContaining("no baseline yet")] })
  const changed = evaluateGate({ ...base, previous: { ...previous, same_scenario: false }, ...withP95(300) })
  expect(changed.passed).toBe(true)
  expect(changed.notes[0]).toContain("LOAD/ changed")
  // The Markdown says the same: no "worse" p95 against a changed LOAD/, only why it was not compared.
  const run = {
    id: "bbbbbbbb-1111",
    status: "done",
    summary: { ...base, previous: { ...previous, same_scenario: false }, ...withP95(300) },
    report_url: null,
  } as unknown as CloudRunState
  const markdown = renderMarkdown(run, changed)
  expect(markdown).not.toContain("- worse: p95")
  expect(markdown).toContain("Not compared: LOAD/ changed: latency and the limit are not compared")
})

test("Markdown summary: verdict, baseline vs this run, failing steps and the report link", () => {
  const run: CloudRunState = {
    id: "bbbbbbbb-1111-2222-3333-444444444444",
    status: "done",
    price: 18,
    error: null,
    status_url: "https://api.test/runs/b",
    report_url: "https://api.test/reports/b",
    summary: {
      ...base,
      previous,
      ...withP95(125),
      failures: [
        {
          operation: "order",
          method: "POST",
          path: "/api/orders",
          requests: 6000,
          failed: 18,
          reasons: { "502": 12, timeout: 6 },
        },
      ],
    },
  }
  const markdown = renderMarkdown(run, evaluateGate(run.summary!))
  expect(markdown).toContain("### CapacityLab gate: failed (run bbbbbbbb)")
  expect(markdown).toContain("- Failure: p95 of all requests: 100 ms → 125 ms (+25%, allowed 20%) against run aaaaaaaa")
  // The gate and "What changed" are one comparison: the failure is the same finding the summary calls worse.
  expect(markdown).toContain("- worse: p95 of all requests: 100 ms → 125 ms (+25%, allowed 20%)")
  expect(markdown).toContain("| | Baseline (run aaaaaaaa, pinned baseline) | This run | Change |")
  expect(markdown).toContain("| p95 | 100 ms | 125 ms | +25% |")
  expect(markdown).toContain("- `POST /api/orders` (order): 18 of 6000 — 502 ×12, timeout ×6")
  expect(markdown).toContain("[Report](https://api.test/reports/b)")
  expect(renderMarkdown({ ...run, summary: { ...base } })).toContain("### CapacityLab run bbbbbbbb")
  // A search that failed no stage only gives a lower bound: the limit row says so instead of a percentage.
  const held = {
    ...run.summary!,
    previous: { ...previous, held_rps: 190 },
    search: { from: 10, to: 100, precision: 0.1, last_pass: 100, end: "holds_to" as const, decisions: [] },
  }
  expect(renderMarkdown({ ...run, summary: held })).toContain(
    "| Limit, it/s | 190 | ≥ 100 | lower bound, not compared |",
  )
})

test("each step and workflow is compared with its baseline; its own measured spread widens what it may lose", () => {
  const operations = [
    {
      operation: "checkout",
      method: "POST",
      path: "/api/orders",
      requests: 600,
      latency_ms: { med: 90, p95: 300, p99: 500 },
      latency_hist: spread(300, 600),
    },
    {
      operation: "browse",
      method: "GET",
      path: "/api/catalog",
      requests: 6000,
      latency_ms: { med: 10, p95: 40, p99: 60 },
      latency_hist: spread(40, 6000),
    },
  ]
  const workflows = [
    {
      workflow: "buy",
      iterations: 600,
      duration_ms: { med: 200, p95: 520, p99: 800 },
      duration_hist: spread(520, 600),
    },
  ]
  const withBase = {
    ...previous,
    operations_p95: { checkout: 200, browse: 39 },
    operations_requests: { checkout: 600, browse: 6000 },
    workflows_p95: { buy: 500 },
    workflows_iterations: { buy: 600 },
  }
  // checkout lost 50 % while the overall p95 held: the per-step check catches it.
  const caught = evaluateGate({ ...base, previous: withBase, operations, workflows })
  expect(caught.failures).toEqual([
    "p95 of checkout: 200 ms → 300 ms (+50%, allowed 20%) against run aaaaaaaa, pinned baseline",
  ])
  // A noisy step (its p95 varied 40 % between comparable runs) may lose 20 % + 40 %.
  const noisy = evaluateGate({
    ...base,
    previous: withBase,
    operations,
    workflows,
    noise: { runs: 4, p95: 0.05, operations: { checkout: 0.4, browse: 0.03 }, workflows: { buy: 0.1 } },
  })
  expect(noisy).toMatchObject({ passed: true, failures: [], notes: [], ending: { reason: "passed" } })
  const tooSlow = evaluateGate({
    ...base,
    previous: withBase,
    operations: [{ ...operations[0]!, latency_ms: { med: 90, p95: 330, p99: 500 }, latency_hist: spread(330, 600) }],
    noise: { runs: 4, p95: 0.05, operations: { checkout: 0.4 }, workflows: {} },
  })
  expect(tooSlow.failures[0]).toContain("p95 of checkout: 200 ms → 330 ms (+65%, allowed 60%)")
  // A workflow is judged with the baseline's own iteration count: few iterations in the baseline is a note.
  const slowFlow = [
    { ...workflows[0]!, duration_ms: { med: 200, p95: 800, p99: 900 }, duration_hist: spread(800, 600) },
  ]
  expect(evaluateGate({ ...base, previous: withBase, workflows: slowFlow }).failures).toEqual([
    "p95 of workflow buy: 500 ms → 800 ms (+60%, allowed 20%) against run aaaaaaaa, pinned baseline",
  ])
  const thinBase = evaluateGate({
    ...base,
    previous: { ...withBase, workflows_iterations: { buy: 40 } },
    workflows: slowFlow,
  })
  expect(thinBase.passed).toBe(true)
  expect(thinBase.notes).toContainEqual("too few answers to compare a p95 with the baseline (needs 73): buy (40)")
})

test("a p95 past the allowance that its own sample cannot confirm does not fail the gate", () => {
  // 100 answers on each side: 125 ms against 100 ms with most answers still within 120 ms is noise of the baseline's p95.
  const near = histogramOf(
    [
      [60_000, 94],
      [119_000, 1],
      [125_000, 5],
    ],
    7,
  )
  const gate = evaluateGate({
    ...base,
    requests: 100,
    latency_ms: { ...base.latency_ms, p95: 125 },
    latency_hist: near,
    previous: { ...previous, requests: 100 },
  })
  expect(gate.passed).toBe(true)
  // Without the run's histogram (an older generator) the change cannot be confirmed: a note, not a failure.
  const bare = evaluateGate({ ...base, previous, latency_ms: { ...base.latency_ms, p95: 200 } })
  expect(bare.passed).toBe(true)
  expect(bare.notes).toContainEqual("no histogram to confirm a p95 change (a run by an older generator): all requests")
})

test("a run whose setup failed fails the gate: the load did not run", () => {
  const result = evaluateGate({ ...base, setup: { ok: false, step: "create", status: 500 } })
  expect(result.passed).toBe(false)
  expect(result.failures).toContain("setup failed at step create: the load did not run")
})

test("a baseline from another region is not a latency baseline: the gate does not judge p95 against it", () => {
  const slower = { ...base, previous, ...withP95(125) }
  // The same regression against a baseline from the same region fails the gate.
  expect(evaluateGate(slower).passed).toBe(false)
  const moved = evaluateGate({ ...slower, previous: { ...previous, other_region: "fra" } })
  expect(moved.passed).toBe(true)
  expect(moved.notes.join(" ")).toContain("the baseline ran from another region (fra)")
})

test("a run that delivered no load does not pass: no requests, dropped iterations, a lost region", () => {
  expect(evaluateGate({ ...base, requests: 0, failed_rate: 0 }).failures).toEqual([
    "the run sent no requests: nothing was measured",
  ])
  const dropped = evaluateGate({ ...base, business_operations: 18000, unsent_slot: 9000 })
  expect(dropped.failures[0]).toContain("could not start 33.33% of the planned iterations (9000 not started)")
  // A handful of dropped iterations is not a failure: the same 95 % a stage needs.
  expect(evaluateGate({ ...base, business_operations: 18000, unsent_slot: 50 }).passed).toBe(true)
  const lost = evaluateGate({
    ...base,
    regions: [
      { region: "fra", weight: 60, share: 0.6, requests: 18000 },
      { region: "iad", weight: 40, share: 0.4, lost: true },
    ],
  })
  expect(lost.failures).toEqual(["no result from iad: the load was incomplete"])
})

test("single-stage gate judges first_event_pXX overall and per operations via wholeRunStage", () => {
  const fastHist = histogramOf([[300_000, 200]], 7)
  const slowHist = histogramOf([[2_600_000, 200]], 7)
  const streamSummary: CloudRunSummary = {
    ...base,
    requests: 200,
    failed_rate: 0,
    stream: {
      requests: 200,
      events: 4000,
      output_tokens: 4000,
      first_event_ms: { med: 2600, p95: 2600, p99: 2600 },
      first_event_hist: slowHist,
      no_first_event: 0,
    },
  }
  const failed = evaluateGate(streamSummary, undefined, [
    { label: "first_event_p95<2s", bounds: [{ metric: "first_event", percentile: 95, maxMs: 2000 }] },
  ])
  expect(failed.passed).toBe(false)
  expect(failed.ending.reason).toBe("gate_failed")
  expect(failed.failures[0]).toContain("first_event_p95<2s")

  const passed = evaluateGate(
    {
      ...streamSummary,
      stream: {
        ...streamSummary.stream!,
        first_event_ms: { med: 300, p95: 300, p99: 300 },
        first_event_hist: fastHist,
      },
    },
    undefined,
    [{ label: "first_event_p95<2s", bounds: [{ metric: "first_event", percentile: 95, maxMs: 2000 }] }],
  )
  expect(passed.passed).toBe(true)
  expect(passed.ending.reason).toBe("passed")

  // Per-operation SLO on single-stage run: suggest passes, chat fails.
  const multiStep: CloudRunSummary = {
    ...base,
    requests: 400,
    failed_rate: 0,
    operations: [
      {
        operation: "suggest",
        method: "POST",
        path: "/suggest",
        requests: 200,
        latency_ms: { med: 1000, p95: 1500, p99: 2000 },
        stream: {
          requests: 200,
          events: 1000,
          output_tokens: 1000,
          first_event_ms: { med: 300, p95: 300, p99: 300 },
          first_event_hist: fastHist,
          no_first_event: 0,
        },
      },
      {
        operation: "chat",
        method: "POST",
        path: "/chat",
        requests: 200,
        latency_ms: { med: 6000, p95: 8000, p99: 9000 },
        stream: {
          requests: 200,
          events: 4000,
          output_tokens: 4000,
          first_event_ms: { med: 2600, p95: 2600, p99: 2600 },
          first_event_hist: slowHist,
          no_first_event: 0,
        },
      },
    ],
  }
  const perOp = evaluateGate(multiStep, undefined, [
    { label: "suggest", bounds: [{ metric: "first_event", percentile: 95, maxMs: 500 }], operations: ["suggest"] },
    { label: "chat", bounds: [{ metric: "first_event", percentile: 95, maxMs: 2000 }], operations: ["chat"] },
  ])
  expect(perOp.passed).toBe(false)
  expect(perOp.ending.reason).toBe("gate_failed")
  expect(perOp.failures[0]).toContain("chat (chat)")
  expect(perOp.failures[0]).not.toContain("suggest (suggest)")
})

test("run-comparison: TPOT, first text, WebSocket reply and the voice turn join the p95 check", () => {
  const stream = (tpot: number) => ({
    requests: 1000,
    events: 10000,
    output_tokens: 100000,
    first_event_ms: { med: 40, p95: 50, p99: 60 },
    first_event_hist: spread(50, 1000),
    tpot_ms: { med: tpot, p95: tpot, p99: tpot },
    tpot_hist: spread(tpot, 1000),
  })
  const baseStream = {
    requests: 1000,
    first_text_ms: { med: 40, p95: 50, p99: 60 },
    tpot_ms: { med: 20, p95: 20, p99: 20 },
    tpot_streams: 1000,
  }
  const gate = evaluateGate({ ...base, stream: stream(31), previous: { ...previous, stream: baseStream } })
  expect(gate.ending.reason).toBe("gate_failed")
  expect(gate.failures).toEqual([
    "p95 of TPOT: 20 ms → 31 ms (+55%, allowed 20%) against run aaaaaaaa, pinned baseline",
  ])
  expect(evaluateGate({ ...base, stream: stream(22), previous: { ...previous, stream: baseStream } }).passed).toBe(true)
  // The baseline measured the first text; this run only the first event (an SSE without a text field): different metrics.
  const lateEvent = {
    ...stream(20),
    first_event_ms: { med: 200, p95: 400, p99: 500 },
    first_event_hist: spread(400, 1000),
  }
  expect(evaluateGate({ ...base, stream: lateEvent, previous: { ...previous, stream: baseStream } }).passed).toBe(true)
  // A baseline without the first text compares its first event with this run's first event.
  const eventBase = { ...baseStream, first_event: true as const }
  expect(
    evaluateGate({ ...base, stream: lateEvent, previous: { ...previous, stream: eventBase } }).failures[0],
  ).toContain("p95 of first text: 50 ms → 400 ms")
  const voice = (p95: number) => ({
    turns: 100,
    completed: 100,
    no_audio: 0,
    timeout: 0,
    turn_ms: { med: p95 / 2, p95, p99: p95 },
    turn_hist: spread(p95, 100),
    agent_speech_ms: { med: 1, p95: 1, p99: 1 },
  })
  const slowTurn = evaluateGate({
    ...base,
    voice: voice(400),
    previous: { ...previous, voice: { turns: 100, no_audio: 0, timeout: 0, turn_ms: { med: 90, p95: 180, p99: 200 } } },
  })
  expect(slowTurn.failures[0]).toContain("p95 of the voice turn pause: 180 ms → 400 ms")
})

test("run-comparison: fewer than 73 answers behind a p95 is a note, not a failure", () => {
  const ops = (p95: number, requests: number) => [
    {
      operation: "pay",
      method: "POST",
      path: "/pay",
      requests,
      latency_ms: { med: p95 / 2, p95, p99: p95 },
      latency_hist: spread(p95, requests),
    },
  ]
  const gate = evaluateGate({
    ...base,
    operations: ops(400, 40),
    previous: { ...previous, operations_p95: { pay: 100 }, operations_requests: { pay: 900 } },
  })
  expect(gate.passed).toBe(true)
  expect(gate.notes).toContainEqual("too few answers to compare a p95 with the baseline (needs 73): pay (40)")
})

test("run-comparison: a capacity search fails the gate when its limit drops beyond max(precision, 10%)", () => {
  const search = (lastPass: number, failed: "fail" | "inconclusive" = "fail") => ({
    from: 50,
    to: 400,
    precision: 0.1,
    last_pass: lastPass,
    first_fail: lastPass + 25,
    end: "precision" as const,
    decisions: [
      { stage: "s1", start_s: 0, rps: lastPass, outcome: "pass" as const },
      { stage: "s2", start_s: 60, rps: lastPass + 25, outcome: failed },
    ],
  })
  const pinnedSearch = { ...previous, held_rps: 200 }
  const lost = evaluateGate({ ...base, search: search(150), previous: pinnedSearch })
  expect(lost.ending.reason).toBe("gate_failed")
  expect(lost.failures).toEqual(["limit 200 it/s → 150 it/s (−25%) against run aaaaaaaa, pinned baseline"])
  expect(evaluateGate({ ...base, search: search(190), previous: pinnedSearch }).passed).toBe(true)
  // A baseline stopped by its SLO still has a limit (that is how a staircase finds it); a smoke baseline says nothing at all.
  expect(
    evaluateGate({ ...base, search: search(150), previous: { ...pinnedSearch, reasons: ["slo_stop"] } }).ending.reason,
  ).toBe("gate_failed")
  // With the upper end of the baseline's interval: a drop counts only when this run failed where the baseline held.
  expect(
    evaluateGate({ ...base, search: search(190), previous: { ...pinnedSearch, limit_fail_rps: 225 } }).passed,
  ).toBe(true)
  expect(
    evaluateGate({ ...base, search: search(150), previous: { ...pinnedSearch, limit_fail_rps: 225 } }).ending.reason,
  ).toBe("gate_failed")
  // An inconclusive stage is not a failure: the run did not show it fails where the baseline held.
  expect(
    evaluateGate({
      ...base,
      search: search(150, "inconclusive"),
      previous: { ...pinnedSearch, limit_fail_rps: 225, stepped: true },
    }).passed,
  ).toBe(true)
  expect(
    evaluateGate({ ...base, search: search(150), previous: { ...pinnedSearch, reasons: ["smoke"] } }).notes.join(" "),
  ).toContain("not comparable: one of the runs is a smoke run")
  // Другой регион запрещает задержку, но не предел: gate поиска сравнивает предел и не пишет «not compared».
  const moved = evaluateGate({ ...base, search: search(150), previous: { ...pinnedSearch, other_region: "iad" } })
  expect(moved.ending.reason).toBe("gate_failed")
  expect(moved.notes.join(" ")).not.toContain("not compared")
})

test("run-comparison: a new error reason is printed in the Markdown summary but does not fail the gate on its own", () => {
  const summary: CloudRunSummary = {
    ...base,
    failed_rate: 0.0056,
    operations: [
      {
        operation: "checkout",
        method: "GET",
        path: "/checkout",
        requests: 18000,
        latency_ms: { med: 50, p95: 100, p99: 150 },
      },
    ],
    failures: [
      {
        operation: "checkout",
        method: "GET",
        path: "/checkout",
        requests: 18000,
        failed: 100,
        reasons: { "503": 100 },
      },
    ],
    previous: { ...previous, operations_requests: { checkout: 18000 }, operations_p95: { checkout: 100 } },
  }
  const gate = evaluateGate(summary)
  expect(gate.passed).toBe(true)
  const run = { id: "bbbbbbbb-1111", status: "done", summary, report_url: null } as unknown as CloudRunState
  expect(renderMarkdown(run, gate)).toContain("- worse: new error reason in checkout: 503 ×100 (0.6%)")
})

test("an SLO on WebSocket replies or voice turns is judged on a run without stages, not skipped", () => {
  const zero = { med: 0, p95: 0, p99: 0 }
  const websocket = (hist?: ReturnType<typeof histogramOf>) => ({
    sessions: 1000,
    dropped: 0,
    messages: 1000,
    connect_ms: zero,
    reply_ms: { med: 3000, p95: 3000, p99: 3000 },
    session_ms: { avg: 0, med: 0, p95: 0 },
    ...(hist === undefined ? {} : { reply_hist: hist }),
  })
  const reply = [{ label: "reply", bounds: [{ metric: "reply", percentile: 95, maxMs: 500 }] }] as const
  const slow = histogramOf([[3_000_000, 1000]], 7)
  const judged = evaluateGate({ ...base, websocket: websocket(slow) }, undefined, reply)
  expect(judged).toMatchObject({ passed: false, ending: { reason: "gate_failed", legacy: 3 } })
  expect(judged.failures).toEqual(["SLO not met: reply: 0 of 1000 within it"])
  expect(evaluateGate({ ...base, websocket: websocket(histogramOf([[1000, 1000]], 7)) }, undefined, reply).passed).toBe(
    true,
  )
  // No histogram of replies, or no WebSocket at all: nothing to judge by, and that is not a pass.
  for (const summary of [{ ...base, websocket: websocket() }, base]) {
    const missing = evaluateGate(summary, undefined, reply)
    expect(missing).toMatchObject({ passed: false, ending: { reason: "not_measured", legacy: 1 } })
    expect(missing.failures).toEqual([
      "SLO not measured: the run has no data for reply: check that its steps are sent and answered",
    ])
  }
  // The requests failed and nothing was measured: a fail that says why.
  expect(
    evaluateGate({ ...base, failed_rate: 0.02 }, { maxErrorRatio: 0.05, maxP95Regression: 0.2 }, reply),
  ).toMatchObject({
    ending: { reason: "gate_failed", legacy: 3 },
    failures: ["SLO not met: 2% of the requests failed, so there is no data for reply"],
  })
  const voice = {
    turns: 1000,
    completed: 1000,
    no_audio: 0,
    timeout: 0,
    turn_ms: { med: 9000, p95: 9000, p99: 9000 },
    turn_hist: histogramOf([[9_000_000, 1000]], 7),
    agent_speech_ms: zero,
  }
  expect(
    evaluateGate({ ...base, voice }, undefined, [
      { label: "turn", bounds: [{ metric: "turn", percentile: 95, maxMs: 2000 }] },
    ]).failures,
  ).toEqual(["SLO not met: turn: 0 of 1000 within it"])
})
