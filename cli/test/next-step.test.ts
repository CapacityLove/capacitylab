import { expect, test } from "bun:test"
import type {
  CloudRunState,
  CloudRunSummary,
  CloudStageSummary,
  CloudStepCacheHits,
  CloudStepFailures,
} from "../cloud-runner.js"
import { describeSearchResult, lastHeldStage, nextStep } from "../next-step.js"
import { histogramOf } from "../../shared/analysis/histogram.js"
import { heldTargetRps } from "../../shared/analysis/staircase.js"
import type { CompiledExecutionSpec } from "../spec.js"

const rerun = "capacitylab-load run ./LOAD --target https://shop.example.com"
const base: CloudRunSummary = {
  requests: 100,
  failed_rate: 0,
  schema: "capacitylab.summary/2" as const,
  precision: "exact" as const,
  unsent_dispatch: 0,
  unsent_slot: 0,
  rps_actual: 10,
  duration_s: 60,
  latency_ms: { avg: 1, min: 1, med: 1, p90: 1, p95: 1, p99: 1, max: 1 },
  statuses: { "2xx": 100 },
}
const run = (summary: Partial<CloudRunSummary>): CloudRunState => ({
  id: "run-1",
  status: "done",
  price: 1,
  summary: { ...base, ...summary },
  error: null,
  status_url: "",
  report_url: "",
})
const compiled = (over: Partial<CompiledExecutionSpec>): CompiledExecutionSpec => ({
  plan: {} as CompiledExecutionSpec["plan"],
  secretSlots: {},
  workflows: [{ id: "browse", name: "browse", weight: 1, share: 1, peakRps: 20, maxVUs: 80, steps: 1 }],
  totalDurationSeconds: 60,
  smoke: false,
  ...over,
})
const stage = (id: string, rps: number, ops: number, failed = 0): CloudStageSummary => ({
  id,
  duration_s: 60,
  start_rps: rps,
  target_rps: rps,
  requests: ops,
  business_operations: ops,
  failed_rate: failed,
  latency_ms: { med: 1, p95: 1, p99: 1 },
})

test("smoke → staircase with stop conditions; a failing smoke → fix first", () => {
  expect(nextStep(run({}), compiled({ smoke: true }), rerun)).toContain(`${rerun} --cloud --start-rps 5 --stages`)
  expect(nextStep(run({ failed_rate: 0.5 }), compiled({ smoke: true }), rerun)).toContain("fix the failing steps")
})

test("staircase → confirm 75 % of the last stage that held (also before an SLO stop)", () => {
  const stages = [stage("stage_1", 10, 600), stage("stage_2", 20, 1200), stage("stage_3", 40, 1500, 0.08)]
  expect(lastHeldStage({ ...base, duration_s: 180, stages }, undefined)?.id).toBe("stage_2")
  expect(nextStep(run({ duration_s: 180, stages }), compiled({}), rerun)).toContain(
    `${rerun} --cloud --rps 15 --duration 20m`,
  )
  const stopped = { duration_s: 130, stages, slo_stop: { stage_id: "stage_3", breached: ["x"] } }
  expect(lastHeldStage({ ...base, ...stopped }, undefined)?.id).toBe("stage_2")
  expect(
    nextStep(
      run({ duration_s: 60, stages: [stage("stage_1", 10, 100, 0.2), stage("stage_2", 20, 0)] }),
      compiled({}),
      rerun,
    ),
  ).toContain("starts lower")
})

test("every stage held → a command for each question: climb higher for the limit, confirm the top for a goal", () => {
  const stages = [stage("stage_1", 10, 600), stage("stage_2", 20, 1200), stage("stage_3", 40, 2400)]
  const held = run({ duration_s: 180, stages })
  const next = nextStep(held, compiled({}), rerun, [], false, 4)!
  expect(next).toContain("every stage held, up to 40 it/s, 10x the document's nominalRate: no limit was reached")
  // The limit question: the exact staircase from the top up to 4x it, the key's ceiling unknown.
  expect(next).toContain('"How much can it take?"')
  expect(next).toContain(
    `${rerun} --cloud --start-rps 40 --stages 57:10s,57:60s,80:10s,80:60s,113:10s,113:60s,160:10s,160:60s --stop-when "p95>800ms,errors>5%"`,
  )
  // The goal question: confirm the top rate itself.
  expect(next).toContain('"Will it hold N times today\'s traffic?" with 40 it/s as that target')
  expect(next).toContain(`${rerun} --cloud --rps 40 --duration 20m`)
  expect(next.indexOf("--start-rps 40")).toBeLessThan(next.indexOf("--rps 40 --duration 20m"))
  expect(next).not.toContain("75 %")
  // Within the key's ceiling for one run: up to 10x the top, but never past the ceiling.
  expect(nextStep(held, compiled({}), rerun, [], false, undefined, 100)).toContain(
    "--stages 50:10s,50:60s,63:10s,63:60s,80:10s,80:60s,100:10s,100:60s",
  )
  expect(nextStep(held, compiled({}), rerun, [], false, undefined, 100)).toContain(
    "within the key's 100 it/s for one run",
  )
  expect(nextStep(held, compiled({}), rerun, [], false, undefined, 10_000)).toContain(",400:10s,400:60s ")
  // The top is already the key's ceiling: no staircase, ask for a higher max_rps.
  const capped = nextStep(held, compiled({}), rerun, [], false, undefined, 40)!
  expect(capped).toContain("already the key's ceiling for one run (40 it/s)")
  expect(capped).not.toContain("--start-rps")
  // The run's own stop conditions come again; a search profile keeps its own stop.
  const own = nextStep(
    run({ duration_s: 360, stages: [stage("stage_1", 10, 600), { ...stage("stage_2", 20, 2400), duration_s: 120 }] }),
    compiled({
      stopConditions: {
        windowSeconds: 30,
        conditions: [
          { label: "all requests", bounds: [{ metric: "latency", percentile: 99, maxMs: 1500 }], errorRatio: 0.02 },
        ],
      },
    }),
    rerun,
  )!
  expect(own).toContain(
    '--start-rps 20 --stages 28:10s,28:60s,40:10s,40:60s,57:10s,57:60s,80:10s,80:60s --stop-when "p99>1500ms,errors>2%" --stop-window 30s',
  )
  // Long holds shrink so the new staircase is no longer than the run (it fit the key's duration).
  const long = nextStep(
    run({
      duration_s: 600,
      stages: [
        { ...stage("stage_1", 10, 3000), duration_s: 300 },
        { ...stage("stage_2", 20, 6000), duration_s: 300 },
      ],
    }),
    compiled({}),
    rerun,
  )!
  expect(long).toContain("--stages 28:10s,28:140s,40:10s,40:140s,57:10s,57:140s,80:10s,80:140s ")
  const scoped = nextStep(
    held,
    compiled({
      stopConditions: {
        windowSeconds: 20,
        conditions: [{ label: "checkout", bounds: [], errorRatio: 0.01, workflows: ["checkout"] }],
      },
    }),
    rerun,
  )!
  expect(scoped).toContain("160:10s,160:60s\n")
  expect(scoped).not.toContain("--stop-when")
  // Every bound of the run is in the next command: tpot was lost next to first_tool.
  const streams = compiled({
    stopConditions: {
      windowSeconds: 20,
      conditions: [
        {
          label: "SLO",
          bounds: [
            { metric: "first_tool", percentile: 95, maxMs: 3000 },
            { metric: "tpot", percentile: 95, maxMs: 50 },
          ],
          errorRatio: 0.01,
        },
      ],
    },
  })
  const hist = histogramOf([[1000, 2400]], 4)
  const stream = { tpot_hist: hist, first_tool_hist: hist, no_first_tool: 0 } as unknown as CloudStageSummary["stream"]
  const measured = run({
    duration_s: 180,
    stages: [...stages.slice(0, 2), { ...stages[2]!, latency_hist: hist, stream }],
  })
  expect(nextStep(measured, streams, rerun)).toContain('--stop-when "first_tool_p95>3000ms,tpot_p95>50ms,errors>1%"')
  // Nothing measured the SLO on the top stage: not "held", and no higher search (#780).
  expect(nextStep(held, streams, rerun)).toContain("too little data to judge the SLO")
  const profiled = nextStep(held, compiled({}), rerun, ["search"])!
  expect(profiled).toContain(`${rerun} --cloud --profile search --start-rps 40 --stages 57:10s,57:60s,`)
  expect(profiled).toContain('update x-capacitylab-load.runs.search to {start: 40, stages: "57:10s,57:60s,')
})

test("constant rate → soak for 3 h; soak done → re-test advice; errors → search lower; abort → report", () => {
  expect(nextStep(run({}), compiled({ totalDurationSeconds: 60 }), rerun)).toContain(
    `${rerun} --cloud --rps 20 --duration 20m`,
  )
  expect(nextStep(run({}), compiled({ totalDurationSeconds: 1200 }), rerun)).toContain(
    `${rerun} --cloud --rps 20 --duration 3h --detach`,
  )
  // After the soak: keep a gated release run in LOAD/, or, once kept, re-test with the same command.
  const done = nextStep(run({}), compiled({ totalDurationSeconds: 10_800 }), rerun)
  expect(done).toContain("x-capacitylab-load.runs.release: {rps: 20, duration: 10m, gate: true}")
  expect(done).toContain("docs/workload-profile.md")
  // CI is offered only with the user's consent: every run there is charged.
  expect(done).toContain("in CI if your user agrees (every run is charged")
  expect(nextStep(run({}), compiled({ totalDurationSeconds: 10_800 }), rerun, ["release"])).toContain(
    "re-test with the same command",
  )
  expect(nextStep(run({}), compiled({ totalDurationSeconds: 10_800 }), rerun, ["release"])).toContain(
    "docs/workload-profile.md",
  )
  expect(nextStep(run({ failed_rate: 0.05 }), compiled({}), rerun)).toContain("search again with a staircase below it")
  expect(nextStep(run({ target_stop: { reason: "no_response" } }), compiled({}), rerun)).toContain(
    "bring the target up, or fix its address",
  )
  expect(nextStep(run({ target_stop: { reason: "certificate" } }), compiled({}), rerun)).toContain(
    "fix the target's certificate or DNS record",
  )
  expect(
    nextStep(
      run({ generator_abort: { exit_code: 1, reason: "files_limit: the run needs 20064 open files" } }),
      compiled({}),
      rerun,
    ),
  ).toContain("raise the open files limit")
  expect(nextStep(run({ generator_abort: { exit_code: 108 } }), compiled({}), rerun)).toContain(
    "capacitylab-load feedback",
  )
})

test("comparison line: before → after with percentages, the limit first, caveats when not comparable", async () => {
  const { describeComparison } = await import("../next-step.js")
  expect(describeComparison(base, undefined)).toBeUndefined()
  const previous = {
    run_id: "56ba4ec0-c1cd-421c-974c-8eb9f0becc14",
    created_at: "2026-12-03T15:31:46.913Z",
    explicit: false,
    same_scenario: true,
    same_schedule: true,
    rps_actual: 10,
    failed_rate: 0,
    latency_ms: { med: 136, p95: 348, p99: 449 },
    held_rps: 50,
  }
  const stages = [stage("stage_1", 50, 3000), stage("stage_2", 75, 4500), stage("stage_3", 100, 3000, 0.08)]
  const line = describeComparison(
    {
      ...base,
      duration_s: 180,
      stages,
      latency_ms: { ...base.latency_ms, med: 120, p95: 290, p99: 449 },
      previous,
    },
    undefined,
  )
  expect(line).toBe(
    "Compared with run 56ba4ec0 (2026-12-03 15:31 UTC): limit 50 -> 75 it/s (+50%), p50 136 -> 120 ms (-12%), p95 348 -> 290 ms (-17%), p99 449 -> 449 ms (0%), errors 0.00% -> 0.00%",
  )
  expect(
    describeComparison({ ...base, previous: { ...previous, same_scenario: false, explicit: true } }, undefined),
  ).toContain(", baseline): ")
  expect(describeComparison({ ...base, previous: { ...previous, same_scenario: false } }, undefined)).toContain(
    "[approximate: LOAD/ changed since]",
  )
  // A search that failed no stage (holds_to) only gives a lower bound: no percentage on either side.
  const search = { from: 10, to: 100, precision: 0.1, last_pass: 100, end: "holds_to" as const, decisions: [] }
  const atLeast = describeComparison({ ...base, search, previous: { ...previous, held_rps: 190 } }, undefined)
  expect(atLeast).toContain("limit 190 -> ≥ 100 it/s (lower bound, not compared), p50")
  expect(atLeast).not.toContain("-47%")
  const fromBound = describeComparison(
    {
      ...base,
      search: { ...search, first_fail: 220, last_pass: 200, end: "precision" as const },
      previous: { ...previous, held_rps: 100, held_lower_bound: true },
    },
    undefined,
  )
  expect(fromBound).toContain("limit ≥ 100 -> 200 it/s (lower bound, not compared)")
})

test("a step output over its limit: the step, the output, its size and the limit, in the load and in setup", async () => {
  const { describeFailures } = await import("../next-step.js")
  const output_limit = { step: "categories", output: "list", bytes: 72 * 1024, limit: 4096 }
  const row = { operation: "listCategories", method: "GET", path: "/categories", requests: 1, failed: 1 }
  const reason = "output `list` of step `categories` is 72 KB, the limit is 4 KB: select fewer fields"
  const failures: CloudStepFailures[] = [{ ...row, reasons: { check: 1 }, output_limit }]
  expect(describeFailures({ ...base, failures })).toContain(`1 of 1 failed - check x1\n    ${reason}\n`)
  const justOver = [{ ...failures[0]!, output_limit: { ...output_limit, bytes: 4097 } }]
  expect(describeFailures({ ...base, failures: justOver })).toContain("is 4.1 KB, the limit is 4 KB")
  const setup = { ok: false, step: "categories", status: 200, output_limit }
  expect(nextStep(run({ setup }), compiled({ smoke: true }), rerun)).toContain(
    `it failed at step categories with HTTP 200, ${reason}`,
  )
})

test("failures by step: top steps, what the reasons mean; mostly 4xx → fix the scenario, not a limit", async () => {
  const { describeFailures } = await import("../next-step.js")
  expect(describeFailures(base)).toBeUndefined()
  const failures: CloudStepFailures[] = [
    { operation: "getMe", method: "GET", path: "/api/me", requests: 10880, failed: 10499, reasons: { "401": 10499 } },
    {
      operation: "listItems",
      method: "GET",
      path: "/api/items",
      requests: 21783,
      failed: 12,
      reasons: { "502": 10, timeout: 2 },
    },
  ]
  const text = describeFailures({ ...base, failures })
  expect(text).toContain("  GET /api/me (getMe): 10499 of 10880 failed - 401 x10499")
  expect(text).toContain("  GET /api/items (listItems): 12 of 21783 failed - 502 x10, timeout x2")
  expect(text).toContain("  401: the target refused the credentials")
  expect(text).toContain("  502: the target fails under load")

  const scenario = nextStep(run({ failed_rate: 0.32, failures }), compiled({ totalDurationSeconds: 600 }), rerun)
  expect(scenario).toContain("10499 of 10511 failed requests come from the scenario")
  expect(scenario).toContain("most: 401 on GET /api/me (getMe)")
  expect(scenario).toContain(`${rerun} --cloud --smoke`)
  // Mostly 5xx and timeouts: a real limit, the staircase advice stays.
  const overload: CloudStepFailures[] = [
    {
      operation: "listItems",
      method: "GET",
      path: "/api/items",
      requests: 1000,
      failed: 90,
      reasons: { "503": 80, "404": 10 },
    },
  ]
  expect(nextStep(run({ failed_rate: 0.09, failures: overload }), compiled({}), rerun)).toContain(
    "search again with a staircase below it",
  )
  // A staircase that held a stage found a limit: 409s above it are load, the confirmation stays.
  const conflicts: CloudStepFailures[] = [
    { operation: "order", method: "POST", path: "/api/orders", requests: 3000, failed: 240, reasons: { "409": 240 } },
  ]
  const stages = [stage("stage_1", 10, 600), stage("stage_2", 20, 1200, 0.08)]
  expect(
    nextStep(run({ failed_rate: 0.05, duration_s: 120, stages, failures: conflicts }), compiled({}), rerun),
  ).toContain(`${rerun} --cloud --rps 7.5 --duration 20m`)
  // A failing smoke keeps its own advice; the breakdown above it names the steps.
  expect(nextStep(run({ failed_rate: 0.5, failures }), compiled({ smoke: true }), rerun)).toContain(
    "fix the failing steps",
  )
  // Below 1 % errors the breakdown is printed but does not change the program.
  expect(nextStep(run({ failed_rate: 0.001, failures }), compiled({ totalDurationSeconds: 60 }), rerun)).toContain(
    "--duration 20m",
  )
})

test("cache hits by step: which cache answered; more than half of all responses → the run measured the cache, smoke too", async () => {
  const { describeCacheHits } = await import("../next-step.js")
  expect(describeCacheHits(base)).toBeUndefined()
  const cacheHits: CloudStepCacheHits[] = [
    {
      operation: "listItems",
      method: "GET",
      path: "/api/items",
      requests: 1000,
      hits: 840,
      sources: { cloudflare: 830, age: 10 },
    },
    { operation: "home", method: "GET", path: "/", requests: 100, hits: 100, sources: { x_cache: 100 } },
  ]
  const summary = { requests: 1500, cache_hits: cacheHits }
  const text = describeCacheHits({ ...base, ...summary })!
  expect(text).toContain("  GET /api/items (listItems): 840 of 1000 (84%) from Cloudflare (cf-cache-status)")
  expect(text).toContain("  GET / (home): 100 of 100 (100%) from a proxy or CDN (x-cache)")
  expect(text).toContain("Most responses came from a cache: this run measured the cache, not the backend.")

  const measuredCache = nextStep(run(summary), compiled({ totalDurationSeconds: 600 }), rerun)
  expect(measuredCache).toContain(
    "940 of 1500 responses came from a cache (most: Cloudflare (cf-cache-status) on GET /api/items (listItems))",
  )
  expect(measuredCache).toContain(`${rerun} --cloud --smoke`)
  // A cache that never answered (hits: 0) is no cache answer: nothing to print, and no line among real hits.
  const miss: CloudStepCacheHits = {
    operation: "cart",
    method: "GET",
    path: "/cart",
    requests: 100,
    hits: 0,
    sources: {},
  }
  expect(describeCacheHits({ ...base, requests: 100, cache_hits: [miss] })).toBeUndefined()
  expect(nextStep(run({ requests: 100, cache_hits: [miss] }), compiled({ totalDurationSeconds: 60 }), rerun)).toContain(
    "--duration 20m",
  )
  expect(describeCacheHits({ ...base, requests: 1500, cache_hits: [...cacheHits, miss] })).toBe(text)
  // Under half: the breakdown is printed, the program goes on.
  const some = { requests: 5000, cache_hits: cacheHits }
  expect(describeCacheHits({ ...base, ...some })).toContain(
    "These responses did not reach the backend; the rest of the run did.",
  )
  expect(nextStep(run(some), compiled({ totalDurationSeconds: 60 }), rerun)).toContain("--duration 20m")
  // Exactly half is not "most".
  expect(
    nextStep(run({ requests: 1880, cache_hits: cacheHits }), compiled({ totalDurationSeconds: 60 }), rerun),
  ).toContain("--duration 20m")
  // A smoke answered from a cache says so too, instead of sending a staircase at the cache.
  expect(nextStep(run(summary), compiled({ smoke: true }), rerun)).toContain(
    "This run measured the cache, not the backend",
  )
})

test("program steps are kept in LOAD/ as run profiles: suggested when missing, used when present", () => {
  expect(nextStep(run({}), compiled({ smoke: true }), rerun, ["search"])).toBe(
    `find the limit with the document's staircase:\n  ${rerun} --cloud --profile search`,
  )
  expect(nextStep(run({}), compiled({ smoke: true }), rerun)).toContain(
    "Keep it in LOAD/ as x-capacitylab-load.runs.search:",
  )
  const stages = [stage("stage_1", 10, 600), stage("stage_2", 20, 1200), stage("stage_3", 40, 1500, 0.08)]
  const confirm = nextStep(run({ duration_s: 180, stages }), compiled({}), rerun)
  expect(confirm).toContain(
    "Keep it in LOAD/ as x-capacitylab-load.runs.confirm: {rps: 15, duration: 20m}, then run --profile confirm",
  )
  expect(nextStep(run({ duration_s: 180, stages }), compiled({}), rerun, ["confirm"])).toContain(
    "(or update x-capacitylab-load.runs.confirm to {rps: 15, duration: 20m} and run --profile confirm)",
  )
  expect(nextStep(run({}), compiled({ totalDurationSeconds: 1200 }), rerun)).toContain(
    "runs.soak: {rps: 20, duration: 3h}",
  )
})

test("a gated run is a release re-test; the search suggestion keeps its stop conditions", () => {
  const gated = nextStep(run({}), compiled({ totalDurationSeconds: 600 }), rerun, ["release"], true)
  expect(gated).toContain("this was a release re-test")
  expect(gated).toContain("add it to CI only if your user agrees: every run is charged")
  expect(nextStep(run({}), compiled({ smoke: true }), rerun)).toContain("stop: {when: [{p95: 800ms, errors: 5%}]}")
})

const quarters = (...p95: number[]): CloudRunSummary["soak_quarters"] =>
  p95.map((value, index) => ({
    quarter: (["q1", "q2", "q3", "q4"] as const)[index]!,
    requests: 9000,
    failed_rate: 0,
    latency_ms: { med: value / 2, p95: value, p99: value * 1.2 },
  }))

test("a soak whose p95 drifted up did not pass: find the leak, repeat the same soak, keep its profile", () => {
  const drifted = run({ duration_s: 10_800, soak_quarters: quarters(192, 240, 290, 326) })
  const soak = compiled({ totalDurationSeconds: 10_800 })
  for (const profiles of [[], ["release"]]) {
    const next = nextStep(drifted, soak, rerun, profiles)!
    expect(next).toContain("the soak did not pass: p95 drifted up from 192 ms (q1) to 326 ms (q4)")
    expect(next).toContain("memory, connections, caches, growing tables")
    expect(next).toContain(`${rerun} --cloud --rps 20 --duration 3h --detach`)
    expect(next).not.toContain("program is complete for now")
    expect(next).not.toContain("release")
  }
  expect(nextStep(drifted, soak, rerun)).toContain(
    "Keep it in LOAD/ as x-capacitylab-load.runs.soak: {rps: 20, duration: 3h}",
  )
  expect(nextStep(drifted, soak, rerun, ["soak"])).toContain(
    "(or update x-capacitylab-load.runs.soak to {rps: 20, duration: 3h} and run --profile soak)",
  )
  // A closed-model soak repeats the same population.
  const closed = compiled({
    totalDurationSeconds: 7200,
    closed: { users: 200, maxRate: 50, thinkMinMs: 1000, thinkMaxMs: 3000, rampUpSeconds: 0 },
    modelKind: "closed",
  })
  expect(nextStep(drifted, closed, rerun)).toContain(
    `${rerun} --cloud --max-rate 50 --users 200 --duration 2h --detach`,
  )
  // A drifting 20-minute confirmation is not a pass either; no drift, no change.
  const confirm = nextStep(
    run({ duration_s: 1200, soak_quarters: quarters(100, 130, 150, 170) }),
    compiled({ totalDurationSeconds: 1200 }),
    rerun,
  )!
  expect(confirm).toContain(`this run did not pass`)
  expect(confirm).toContain(`${rerun} --cloud --rps 20 --duration 20m`)
  expect(confirm).not.toContain("--detach")
  expect(nextStep(run({ duration_s: 10_800, soak_quarters: quarters(192, 195, 190, 198) }), soak, rerun)).toContain(
    "program is complete for now",
  )
  // Errors still lead: a soak that failed is "did not hold", not a drift.
  expect(
    nextStep(run({ duration_s: 10_800, failed_rate: 0.05, soak_quarters: quarters(192, 240, 290, 326) }), soak, rerun),
  ).toContain("did not hold")
})

test("status --wait: a drifted run names the same soak again; a failed or short run gets no next step", async () => {
  const { statusNextStep } = await import("../next-step.js")
  const target = { origin: "https://shop.example.com", rps: 20, duration_s: 10_800 }
  const next = statusNextStep({ ...run({ duration_s: 10_800, soak_quarters: quarters(192, 240, 290, 326) }), target })!
  expect(next).toContain("the soak did not pass: p95 drifted up from 192 ms (q1) to 326 ms (q4)")
  expect(next).toContain(
    "capacitylab-load run <LOAD> --target https://shop.example.com --cloud --rps 20 --duration 3h --detach",
  )
  expect(
    statusNextStep({
      ...run({ duration_s: 10_800, failed_rate: 0.05, soak_quarters: quarters(192, 240, 290, 326) }),
      target,
    }),
  ).toBeUndefined()
  expect(statusNextStep({ ...run({}), target: { ...target, duration_s: 60 } })).toBeUndefined()
})

test("status --wait: a soak that held completes the program, as run does: re-test releases with the gated release profile", async () => {
  const { statusNextStep } = await import("../next-step.js")
  const target = { origin: "https://shop.example.com", rps: 20, duration_s: 10_800 }
  const steady = run({ duration_s: 10_800, soak_quarters: quarters(192, 195, 190, 198) })
  const next = statusNextStep({ ...steady, target })!
  const fromRun = nextStep(steady, compiled({ totalDurationSeconds: 10_800 }), rerun)!
  for (const text of [next, fromRun]) {
    expect(text).toContain("the program is complete for now. Re-test every release with a short run and a gate")
    expect(text).toContain("in CI if your user agrees (every run is charged; https://capacitylab.dev/docs/ci.md)")
    expect(text).toContain("x-capacitylab-load.runs.release: {rps: 20, duration: 10m, gate: true}")
    expect(text).toContain("before a planned peak")
  }
  expect(next).toContain("capacitylab-load run <LOAD> --target https://shop.example.com --cloud --profile release")
  // A soak without soak_quarters (too few requests to compare quarters) held all the same.
  expect(statusNextStep({ ...run({ duration_s: 3600 }), target: { ...target, rps: 2.5, duration_s: 3600 } })).toContain(
    "{rps: 2.5, duration: 10m, gate: true}",
  )
  // Not a soak, not steady, not a rate to repeat, or not the backend: no next step.
  expect(statusNextStep({ ...run({ duration_s: 1200 }), target: { ...target, duration_s: 1200 } })).toBeUndefined()
  expect(statusNextStep({ ...run({ duration_s: 10_800, failed_rate: 0.05 }), target })).toBeUndefined()
  expect(statusNextStep({ ...steady, status: "failed", target })).toBeUndefined()
  expect(statusNextStep({ ...steady, target: { ...target, closed: { users: 200 } } })).toBeUndefined()
  expect(statusNextStep({ ...steady, target: { ...target, smoke: true } })).toBeUndefined()
  const stages = [stage("stage_1", 10, 600), stage("stage_2", 20, 1200)]
  expect(statusNextStep({ ...run({ duration_s: 10_800, stages }), target })).toBeUndefined()
  const cached: CloudStepCacheHits = {
    method: "GET",
    path: "/",
    operation: "home",
    requests: 100,
    hits: 90,
    sources: { cdn: 90 },
  }
  expect(statusNextStep({ ...run({ duration_s: 10_800, cache_hits: [cached] }), target })).toBeUndefined()
  // Without the rate in the run's target the profile names a placeholder, not a guess.
  expect(statusNextStep({ ...steady, target: { origin: target.origin, duration_s: 10_800 } })).toContain(
    "{rps: <the soak's rate>, duration: 10m, gate: true}",
  )
})

test("a capacity search: the limit is last_pass even when the stages go out of order; next step by its end", () => {
  // 10 pass, 20 pass, 40 fail, 30 pass: the limit is 30, not 20 (the last pass before the first fail).
  const decisions = [
    { stage: "s1", start_s: 0, rps: 10, outcome: "pass" as const, next_rps: 20 },
    { stage: "s2", start_s: 21, rps: 20, outcome: "pass" as const, next_rps: 40 },
    { stage: "s3", start_s: 42, rps: 40, outcome: "fail" as const, next_rps: 30, pause_s: 10 },
    { stage: "s4", start_s: 70, rps: 30, outcome: "pass" as const },
  ]
  const stages = [stage("s1", 10, 600), stage("s2", 20, 1200), stage("s3", 40, 2400, 0.3), stage("s4", 30, 1800)]
  const search = {
    from: 10,
    to: 80,
    precision: 0.5,
    last_pass: 30,
    first_fail: 40,
    end: "precision" as const,
    decisions,
  }
  const summary = { ...base, duration_s: 300, stages, search }
  expect(lastHeldStage(summary, undefined)?.id).toBe("s4")
  expect(heldTargetRps(summary, undefined)).toBe(30)
  const searchPlan = {
    search: { fromMilli: 10_000, toMilli: 80_000, precision: 0.5 },
    adaptiveHold: { minSeconds: 20 },
    workflows: [{ role: "load", phases: [{ durationSeconds: 60 }] }],
  }
  const searched = compiled({
    plan: searchPlan as unknown as CompiledExecutionSpec["plan"],
    stopConditions: {
      windowSeconds: 20,
      conditions: [{ label: "SLO", bounds: [{ metric: "latency", percentile: 95, maxMs: 800 }] }],
    },
  })
  expect(nextStep(run(summary), searched, rerun)).toContain(`${rerun} --cloud --rps 22.5 --duration 20m`)

  const held = { ...summary, search: { ...search, first_fail: undefined, last_pass: 80, end: "holds_to" as const } }
  const next = nextStep(run(held), searched, rerun, ["search"])
  expect(next).toContain(`${rerun} --cloud --search 80..160 --slo "p95<800ms" --precision 50% --hold 20s..60s`)
  expect(next).toContain(
    "Keep it in LOAD/ as x-capacitylab-load.runs.find: {search: {from: 80, to: 160}}, then run --profile find",
  )
  expect(nextStep(run(held), searched, rerun, ["search", "find"])).toContain(
    "(or update x-capacitylab-load.runs.find to {search: {from: 80, to: 160}} and run --profile find)",
  )
  expect(next).not.toContain("runs.search")
  expect(next).not.toContain("--stages")
  expect(
    nextStep(
      run({ ...summary, search: { ...search, last_pass: undefined, end: "below_from" as const } }),
      searched,
      rerun,
    ),
  ).toContain("--search 2.5..10")
  // The first stage stayed inconclusive (unstable) by hold.max: longer stages, not a lower from.
  const unstableFirst = {
    ...summary,
    stages: [{ ...stages[0]!, adaptive_hold: { end: "unstable" as const, min_s: 20, max_s: 120 } }],
    search: {
      ...search,
      last_pass: undefined,
      first_fail: undefined,
      end: "below_from" as const,
      decisions: [{ ...decisions[0]!, outcome: "inconclusive" as const, next_rps: undefined }],
    },
  }
  const longer = nextStep(run(unstableFirst), searched, rerun)
  expect(longer).toContain("its p95 did not settle (a noisy target), not a fail")
  expect(longer).toContain(`${rerun} --cloud --search 10..80 --slo "p95<800ms" --precision 50% --hold 20s..240s`)
})

test("a search that ended too_few on a stage shorter than the SLO's sample is not sent lower (live check 5a2ac063)", () => {
  // --search 10..100 --hold 20s..40s --slo "p95<800ms,errors<1%": 10 it/s × 35 s = 350 answers < 381.
  const searchPlan = {
    search: { fromMilli: 10_000, toMilli: 100_000, precision: 0.1 },
    adaptiveHold: { minSeconds: 20 },
    workflows: [{ role: "load", phases: [{ durationSeconds: 40 }] }],
  }
  const searched = compiled({
    plan: searchPlan as unknown as CompiledExecutionSpec["plan"],
    stopConditions: {
      windowSeconds: 20,
      conditions: [{ label: "SLO", bounds: [{ metric: "latency", percentile: 95, maxMs: 800 }], errorRatio: 0.01 }],
    },
  })
  const s1 = {
    ...stage("s1", 10, 400),
    duration_s: 40,
    adaptive_hold: { end: "hold_max" as const, min_s: 20, max_s: 40 },
  }
  const search = {
    from: 10,
    to: 100,
    precision: 0.1,
    end: "too_few" as const,
    decisions: [{ stage: "s1", start_s: 0, rps: 10, outcome: "too_few" as const }],
  }
  const next = nextStep(run({ ...base, duration_s: 40, stages: [s1], search }), searched, rerun)!
  expect(next).toContain(
    "the stages were too short for the SLO's sample (errors<1% needs at least 381 answers per stage)",
  )
  expect(next).toContain(`${rerun} --cloud --search 11..100 --slo "p95<800ms,errors<1%" --hold 20s..40s`)
  expect(next).toContain(`${rerun} --cloud --search 10..100 --slo "p95<800ms,errors<1%" --hold 20s..44s`)
  expect(next).not.toContain("search lower")
  expect(next).not.toContain("2.5..10")
})

test("describeSearchResult (both CLIs) names a stage too short for the SLO's sample when given the stages and the SLO", () => {
  const s1 = {
    ...stage("s1", 10, 400),
    duration_s: 40,
    adaptive_hold: { end: "hold_max" as const, min_s: 20, max_s: 40 },
  }
  const search = {
    from: 10,
    to: 100,
    precision: 0.1,
    end: "too_few" as const,
    decisions: [{ stage: "s1", start_s: 0, rps: 10, outcome: "too_few" as const }],
  }
  const conditions = [
    { label: "SLO", bounds: [{ metric: "latency" as const, percentile: 95 as const, maxMs: 800 }], errorRatio: 0.01 },
  ]
  expect(describeSearchResult({ ...base, duration_s: 40, stages: [s1], search } as never, conditions)).toContain(
    "stage s1 at 10 it/s was too short for the SLO's sample",
  )
})
