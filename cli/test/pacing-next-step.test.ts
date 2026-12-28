import { expect, test } from "bun:test"
import type { CloudRunState, CloudRunSummary } from "../cloud-runner.js"
import { describeRunFindings, nextStep, rerunCommand } from "../next-step.js"
import { histogramOf } from "../../shared/analysis/histogram.js"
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
  summary: { ...base, ...summary } as CloudRunSummary,
  error: null,
  status_url: "",
  report_url: "",
})
const compiled = (over: Partial<CompiledExecutionSpec> = {}): CompiledExecutionSpec =>
  ({
    plan: {} as CompiledExecutionSpec["plan"],
    secretSlots: {},
    workflows: [{ id: "browse", name: "browse", weight: 1, share: 1, peakRps: 20, maxVUs: 80, steps: 1 }],
    totalDurationSeconds: 600,
    smoke: false,
    ...over,
  }) as CompiledExecutionSpec

test("recovery timeout narrows the next search around last_pass", () => {
  const summary = run({
    duration_s: 120,
    search: {
      from: 10,
      to: 100,
      precision: 0.1,
      end: "precision",
      last_pass: 40,
      first_fail: 50,
      decisions: [
        { stage: "s1", start_s: 0, rps: 10, outcome: "fail", next_rps: 20, pause_s: 30, recovery_timeout: true },
      ],
    },
  })
  const step = nextStep(summary, compiled(), rerun)!
  expect(step).toContain("recovery_timeout")
  expect(step).toContain("--search 28..65")
})

test("low connection reuse warns before raising RPS", () => {
  const summary = run({
    requests: 2000,
    new_conns: 900,
    timeline: [
      {
        t_s: 0,
        seconds: 10,
        sent: 2000,
        failed: 0,
        rps: 200,
        med_ms: 10,
        p99_ms: 20,
        in_flight: 50,
        latency_hist: histogramOf([[10_000, 2000]], 4),
      },
    ],
  } as never)
  const step = nextStep(summary, compiled({ totalDurationSeconds: 60 }), rerun)!
  expect(step).toContain("keep-alive")
  expect(step).toContain("do not raise RPS")
})

test("drift ETA recommends a leak profile or confirming soak", () => {
  const noise = [-15, -7, 0, 7, 15]
  const timeline = Array.from({ length: 119 }, (_, i) => {
    const t = 5 + i * 5
    const ms = 100 + (120 / 600) * t + noise[i % noise.length]!
    return {
      t_s: t,
      seconds: 5,
      sent: 100,
      failed: 0,
      rps: 20,
      med_ms: ms,
      p99_ms: ms,
      in_flight: 5,
      latency_hist: histogramOf([[ms * 1000, 100]], 4),
    }
  })
  const summary = run({
    duration_s: 600,
    timeline,
    latency_hist: histogramOf([[300_000, 100]], 4),
  } as never)
  const step = nextStep(
    summary,
    compiled({
      stopConditions: {
        windowSeconds: 20,
        conditions: [{ label: "SLO", bounds: [{ metric: "latency", percentile: 95, maxMs: 500 }] }],
      },
    }),
    rerun,
  )!
  expect(step).toContain("profile")
  expect(step).toMatch(/--duration [0-9]+m/)
})

test("the terminal surfaces bimodal and coordinated omission informationally", () => {
  const bimodal = histogramOf(
    [
      [15_000, 1560],
      [240_000, 440],
    ],
    7,
  )
  const summary = run({
    requests: 2000,
    operations: [
      {
        operation: "GET /item",
        method: "GET",
        path: "/item",
        requests: 2000,
        latency_ms: { med: 15, p95: 240, p99: 250 },
        latency_hist: bimodal,
        intended_hist: histogramOf([[400_000, 2000]], 7),
      },
    ],
  } as never)
  const lines = describeRunFindings(summary.summary!, {}).join("\n")
  expect(lines).toContain("GET /item: two modes")
  expect(lines).toContain("Coordinated omission")
})

// Every suggested command is one the CLI takes for this model.
const plan = (search: object) => ({ search, workflows: [] }) as unknown as CompiledExecutionSpec["plan"]
const closed = { users: 40, maxRate: 20, thinkMinMs: 0, thinkMaxMs: 0, rampUpSeconds: 0 }
const latencySlo = {
  windowSeconds: 20,
  conditions: [{ bounds: [{ metric: "latency", percentile: 95, maxMs: 500 }] }],
} as never

test("a drift towards the SLO: a closed run repeats its users, an open one its rate", () => {
  const noise = [-15, -7, 0, 7, 15]
  const drifting = run({
    duration_s: 600,
    timeline: Array.from({ length: 118 }, (_, i) => {
      const ms = 100 + 0.2 * (i * 5 + 5) + noise[i % noise.length]!
      return {
        t_s: i * 5 + 5,
        seconds: 5,
        sent: 50,
        p95_ms: ms,
        p99_ms: ms,
        latency_hist: histogramOf([[Math.round(ms * 1000), 50]], 7),
      }
    }) as never,
  })
  const open = nextStep(drifting, compiled({ stopConditions: latencySlo }), rerun)!
  expect(open).toContain("reaches the SLO")
  expect(open).toMatch(/--rps [\d.]+ --duration \d+m/u)
  const users = nextStep(drifting, compiled({ stopConditions: latencySlo, closed, modelKind: "closed" }), rerun)!
  expect(users).toContain("reaches the SLO")
  expect(users).toMatch(/--max-rate 20 --users 40 --duration \d+m/u)
  expect(users).not.toContain("--rps")
})

test("a closed run's ramp-up goes with its users, never with a smoke", () => {
  const ramped = compiled({ closed: { ...closed, rampUpSeconds: 90 }, modelKind: "closed" })
  const more = nextStep(run({ duration_s: 600, business_operations: 3000 }), ramped, rerun)!
  expect(more).toContain("--max-rate 20 --users 80 --ramp-up 90s --duration 10m")
  // --smoke takes neither users nor a ramp-up (cli/spec.ts, resolveClosedRun).
  const failed = nextStep(run({ setup: { ok: false } as never }), ramped, rerun)!
  expect(failed).toContain("--smoke")
  expect(failed).not.toContain("--ramp-up")
})

test("a narrowed search of rooms asks for whole rooms", () => {
  const search = {
    unit: "rooms" as const,
    from: 1,
    to: 32,
    precision: 0.1,
    end: "precision" as const,
    last_pass: 11,
    first_fail: 16,
    decisions: [
      {
        stage: "s1",
        start_s: 0,
        rps: 11,
        outcome: "pass" as const,
        next_rps: 16,
        pause_s: 30,
        recovery_timeout: true as const,
      },
    ],
  }
  const step = nextStep(run({ duration_s: 120, search }), compiled({ plan: plan({ unit: "rooms" }) }), rerun)!
  expect(step).toContain("recovery_timeout")
  expect(step).toContain("--search 7..21")
})

test("the repeated command keeps where the run went and how it was sent", () => {
  const command = rerunCommand("./my LOAD", {
    target: ["https://shop.example.com"],
    apiUrl: "https://edge.example.com",
    secretsFile: ".env",
    regions: { fra: 60, iad: 40 },
    insecure: true,
    otel: true,
    allowOverlap: true,
  })
  expect(command).toBe(
    "capacitylab-load run './my LOAD' --target https://shop.example.com --regions fra:60,iad:40 --secrets-file .env --api-url https://edge.example.com --insecure --otel --allow-overlap",
  )
  expect(rerunCommand("LOAD", { target: [], region: "fra" })).toBe("capacitylab-load run LOAD --region fra")
})
