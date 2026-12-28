import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import type { CloudRunState } from "../cloud-runner.js"
import { readLoadFolder } from "../folder.js"
import { nextStep } from "../next-step.js"
import { parseRunProfiles, profileCredits } from "../profiles.js"
import { compileExecutionSpec, parseThink, type CompiledExecutionSpec } from "../spec.js"

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

/** A LOAD/ folder with two workflows (weights 3:1) and the given model block. */
function folderWith(model: string) {
  const folder = readFolderWith(model)
  if (Result.isFailure(folder)) throw new Error(JSON.stringify(folder.failure))
  return folder.success
}

/** readLoadFolder of that folder, refusals included. */
function readFolderWith(model: string) {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-closed-"))
  dirs.push(dir)
  writeFileSync(
    join(dir, "README.md"),
    `---
capacitylab: "load-folder/1"
application: "crm.example.com"
arazzo: "crm.arazzo.yaml"
openapi:
  kind: "none"
secrets: []
---
Closed model fixture.
`,
  )
  const workflow = (id: string, path: string) => `  - workflowId: "${id}"
    summary: "${id}"
    steps:
      - stepId: "${id}"
        operationPath: "{$sourceDescriptions.target.url}#/paths/${path}/get"
        successCriteria:
          - condition: "$statusCode == 200"
`
  writeFileSync(
    join(dir, "crm.arazzo.yaml"),
    `arazzo: "1.1.0"
info:
  title: "CRM"
  version: "1"
sourceDescriptions:
  - name: "target"
    url: "./openapi.yaml"
    type: "openapi"
workflows:
${workflow("tickets", "~1tickets")}${workflow("reports", "~1reports")}x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  model: ${model}
  mix:
    tickets: 3
    reports: 1
  objective:
    kind: "none"
  units:
    tickets: {one: "ticket", many: "tickets"}
    reports: {one: "report", many: "reports"}
  correlation:
    loadRunIdHeader: "x-capacitylab-load-run-id"
    profile: "capacitylab_target_telemetry"
    traceContext: "w3c"
`,
  )
  return readLoadFolder(dir)
}

const target = "https://crm.example.com"

test("closed model: users and the ceiling split by weight into closed workflows the engine paces", () => {
  const folder = folderWith("{kind: closed, users: 10, maxRate: 4, think: 1s-3s, rampUp: 30s}")
  const compiled = compileExecutionSpec(folder, { target, durationSeconds: 600 })
  if (Result.isFailure(compiled)) throw new Error(compiled.failure)
  const { plan, closed, workflows, totalDurationSeconds } = compiled.success
  expect(closed).toEqual({ users: 10, maxRate: 4, thinkMinMs: 1000, thinkMaxMs: 3000, rampUpSeconds: 30 })
  expect(totalDurationSeconds).toBe(630)
  const arrivalsOf = (workflow: (typeof plan.workflows)[number]) =>
    workflow.arrivals as Extract<(typeof plan.workflows)[number]["arrivals"], { kind: "closed" }>
  // Each workflow gets one user first, the other 8 go 3:1; the ceiling 4000 milli goes 3:1.
  expect(
    plan.workflows.map((workflow) => [workflow.id, workflow.maxInFlight, arrivalsOf(workflow).maxRateMilli]),
  ).toEqual([
    ["tickets", 7, 3000],
    ["reports", 3, 1000],
  ])
  expect(plan.workflows[0]).toMatchObject({
    arrivals: { kind: "closed", thinkMinMs: 1000, thinkMaxMs: 3000, rampUpSeconds: 30, holdSeconds: 600 },
    phases: [{ id: "stage_1", startsAfterSeconds: 0, durationSeconds: 630, rateMilli: 3000 }],
  })
  expect(workflows.map((workflow) => [workflow.id, workflow.maxVUs, workflow.peakRps])).toEqual([
    ["tickets", 7, 3],
    ["reports", 3, 1],
  ])

  // Flags override the model; without a ramp-up all users start at once.
  const flagged = compileExecutionSpec(folder, {
    target,
    users: 20,
    maxRate: 10,
    rampUpSeconds: 0,
    durationSeconds: 60,
  })
  if (Result.isFailure(flagged)) throw new Error(flagged.failure)
  const first = flagged.success.plan.workflows[0]!
  expect(first).toMatchObject({
    maxInFlight: 15,
    arrivals: { kind: "closed", rampUpSeconds: 0, holdSeconds: 60, maxRateMilli: 7500 },
  })

  // A smoke run stays one iteration per workflow.
  const smoke = compileExecutionSpec(folder, { target, smoke: true })
  if (Result.isFailure(smoke)) throw new Error(smoke.failure)
  expect(smoke.success.closed).toBeUndefined()
  expect(smoke.success.modelKind).toBe("closed")
  expect(smoke.success.plan.workflows[0]).toMatchObject({ arrivals: { kind: "once" } })
})

test("closed model refuses rate flags and too few users; the open model refuses closed flags", () => {
  const closed = folderWith("{kind: closed, users: 10, maxRate: 4}")
  const failure = (folder: typeof closed, options: Parameters<typeof compileExecutionSpec>[1]) => {
    const result = compileExecutionSpec(folder, options)
    return Result.isFailure(result) ? result.failure : ""
  }
  expect(failure(closed, { target, rps: 5 })).toContain("runs users, not a rate")
  expect(failure(closed, { target, stages: [{ targetRps: 5, durationSeconds: 10 }] })).toContain(
    "runs users, not a rate",
  )
  expect(failure(closed, { target, maxVUs: 50 })).toContain("use --users instead of --max-vus")
  expect(failure(closed, { target, users: 1 })).toContain("from 2 (one per workflow in the mix)")
  expect(failure(closed, { target, maxRate: 0.001 })).toContain("too low for 2 workflows")
  const open = folderWith("{kind: open, nominalRate: 5}")
  expect(failure(open, { target, users: 10 })).toContain("need x-capacitylab-load.model.kind: closed")
  expect(failure(closed, { target, smoke: true, users: 20 })).toContain("drop --users, --max-rate and --ramp-up")
  // The document's own values are checked too.
  expect(failure(folderWith("{kind: closed, users: 10, maxRate: 4, think: 5s-1s}"), { target })).toContain(
    "from the shorter pause",
  )
})

test("think pauses: a fixed pause, a range, milliseconds; at most 10 minutes", () => {
  expect(parseThink("2s")).toEqual(Result.succeed({ minMs: 2000, maxMs: 2000 }))
  expect(parseThink("500ms-2s")).toEqual(Result.succeed({ minMs: 500, maxMs: 2000 }))
  expect(Result.isFailure(parseThink("2"))).toBe(true)
  expect(Result.isFailure(parseThink("11m"))).toBe(true)
  expect(Result.isFailure(parseThink("601s"))).toBe(true)
})

test("closed-model profiles: users, maxRate, rampUp; priced by the machine's minutes over ramp-up and hold", () => {
  const scope = { workflows: ["tickets"], operations: ["get_tickets"] }
  const parsed = parseRunProfiles(
    { operators: { users: 40, maxRate: 20, rampUp: "1m", duration: "20m" } },
    scope,
    "/runs",
  )
  if (Result.isFailure(parsed)) throw new Error(JSON.stringify(parsed.failure))
  const operators = parsed.success["operators"]!
  expect(operators).toEqual({ name: "operators", users: 40, maxRate: 20, rampUpSeconds: 60, durationSeconds: 1200 })
  // 21 minutes of a performance-1x machine (20 it/s).
  expect(profileCredits(operators, 5)).toBe(21)
  // Without its own rampUp, a profile uses the model's: 30 minutes; setup and teardown add a minute each.
  const { rampUpSeconds: _, ...noRamp } = operators
  expect(profileCredits(noRamp, 5, 600)).toBe(30)
  expect(profileCredits(noRamp, 5, 600, 120)).toBe(32)
  // The machine follows the peak rate (the engine's table), not users or length: 2x past 750 it/s, 4x past 1 500.
  expect(profileCredits({ ...noRamp, durationSeconds: 1801 }, 5)).toBe(31)
  expect(profileCredits({ ...noRamp, users: 2000 }, 5)).toBe(20)
  expect(profileCredits({ ...noRamp, maxRate: 751 }, 5)).toBe(20 * 2)
  expect(profileCredits({ ...noRamp, maxRate: 1501 }, 5)).toBe(20 * 4)
  // An open profile: its peak rate; maxVUs does not change the machine.
  expect(profileCredits({ name: "c", rps: 30, durationSeconds: 600 }, 5)).toBe(10)
  expect(profileCredits({ name: "s", rps: 30, durationSeconds: 10_800 }, 5)).toBe(180)
  expect(
    profileCredits(
      {
        name: "st",
        startRps: 0,
        stages: [
          { targetRps: 100, durationSeconds: 300 },
          { targetRps: 900, durationSeconds: 300 },
        ],
      },
      5,
    ),
  ).toBe(10 * 2)
  expect(profileCredits({ name: "v", rps: 30, durationSeconds: 60, maxVUs: 2500 }, 5)).toBe(1)
  expect(profileCredits({ name: "d" }, 5)).toBe(1)
  // Several regions: each pays its own machine's minutes, at least one credit.
  expect(profileCredits({ name: "c", rps: 30, durationSeconds: 600 }, 5, 0, 0, [0.6, 0.3, 0.1])).toBe(30)
  expect(profileCredits({ name: "big", rps: 2000, durationSeconds: 600 }, 5, 0, 0, [0.5, 0.5])).toBe(40)
  // A search runs on the generator engine: its bound (12 stages × (120 + 1) s + 6 pauses × 30 s = 1632 s → 28 minutes) plus the
  // engine's drain, on the machine the service sizes by the engine's load at `to`.
  const find = {
    name: "find",
    search: { fromRps: 20, toRps: 800, precision: 0.1, holdMinSeconds: 20, holdMaxSeconds: 120 },
  }
  const engine = (load: Partial<{ perIterationRate: number; requestRate: number; sessions: number }>, drainS = 0) => ({
    load: { perIterationRate: 0, requestRate: 800, sessions: 0, ...load },
    drainS,
    machines: 1,
  })
  expect(profileCredits(find, 5)).toBe(28 * 2)
  expect(profileCredits(find, 5, 0, 0, [1], engine({}))).toBe(28 * 2)
  expect(profileCredits(find, 5, 0, 0, [1], engine({ requestRate: 1600 }))).toBe(28 * 4)
  expect(profileCredits(find, 5, 0, 0, [1], engine({ requestRate: 700 }))).toBe(28)
  // connections: per-iteration (a plan sent through the API): 100 it/s is two thirds of a 2x, twice a 1x.
  expect(profileCredits(find, 5, 0, 0, [1], engine({ requestRate: 100, perIterationRate: 100 }))).toBe(28 * 2)
  // WebSocket or SSE sessions past what a 1x holds in half its memory (~19 000 of 55 KB).
  expect(profileCredits(find, 5, 0, 0, [1], engine({ requestRate: 10, sessions: 20_000 }))).toBe(28 * 2)
  // A drain of 60 s (session holds, timeouts) lengthens the machine's minutes: 1692 s → 29 minutes.
  expect(profileCredits(find, 5, 0, 0, [1], engine({}, 60))).toBe(29 * 2)
  const pointers = (raw: unknown) => {
    const result = parseRunProfiles(raw, scope, "/runs")
    return Result.isFailure(result) ? result.failure.map((issue) => issue.pointer) : []
  }
  expect(pointers({ bad: { users: 10, rps: 5 } })).toEqual(["/runs/bad"])
  expect(pointers({ bad: { users: 0 } })).toEqual(["/runs/bad/users"])
  expect(pointers({ bad: { maxRate: -1 } })).toEqual(["/runs/bad/maxRate"])
})

test("next step after a closed run: errors → fewer users; at the ceiling → raise it; held → more users", () => {
  const compiled = {
    spec: {},
    secretSlots: {},
    workflows: [],
    totalDurationSeconds: 600,
    smoke: false,
    modelKind: "closed",
    closed: { users: 40, maxRate: 20, thinkMinMs: 0, thinkMaxMs: 0, rampUpSeconds: 0 },
  } as unknown as CompiledExecutionSpec
  const run = (summary: Record<string, unknown>) =>
    ({
      id: "r",
      status: "done",
      price: 12,
      error: null,
      status_url: "",
      report_url: "",
      summary: {
        requests: 6000,
        failed_rate: 0,
        schema: "capacitylab.summary/2" as const,
        precision: "exact" as const,
        unsent_dispatch: 0,
        unsent_slot: 0,
        rps_actual: 10,
        duration_s: 600,
        business_operations: 6000,
        latency_ms: { avg: 1, min: 1, med: 1, p90: 1, p95: 240, p99: 1, max: 1 },
        statuses: {},
        ...summary,
      },
    }) as unknown as CloudRunState
  const rerun = "capacitylab-load run ./LOAD --target https://crm.example.com"
  expect(nextStep(run({ failed_rate: 0.05 }), compiled, rerun)).toContain("--users 20 --duration 10m")
  expect(nextStep(run({ business_operations: 11_800 }), compiled, rerun)).toContain("--max-rate 40")
  const held = nextStep(run({}), compiled, rerun)!
  expect(held).toContain("40 users held (p95 240 ms, about 10 it/s)")
  expect(held).toContain("--users 80 --duration 10m")
  // Suggestions stay within the limits: at least one user per workflow, at most 2,500.
  const few = {
    ...compiled,
    workflows: [{}, {}],
    closed: { ...(compiled.closed as object), users: 3 },
  } as unknown as CompiledExecutionSpec
  expect(nextStep(run({ failed_rate: 0.05 }), few, rerun)).toContain("--users 2 --duration 10m")
  const many = {
    ...compiled,
    closed: { ...(compiled.closed as object), users: 2000, maxRate: 1000 },
  } as unknown as CompiledExecutionSpec
  expect(nextStep(run({}), many, rerun)).toContain("--users 2500 --duration 10m")
  const smoke = nextStep(
    run({ requests: 2 }),
    { ...compiled, smoke: true, closed: undefined } as CompiledExecutionSpec,
    rerun,
  )
  expect(smoke).toContain(`${rerun} --cloud --duration 10m`)
})

test("model.arrivals: poisson marks every open workflow of the plan; uniform and no field leave it out", () => {
  const plan = (model: string, options: Parameters<typeof compileExecutionSpec>[1] = { target }) => {
    const compiled = compileExecutionSpec(folderWith(model), options)
    if (Result.isFailure(compiled)) throw new Error(compiled.failure)
    return compiled.success
  }
  const poisson = plan("{kind: open, nominalRate: 8, arrivals: poisson}")
  expect(poisson.plan.workflows.map((workflow) => workflow.arrivals)).toEqual([
    { kind: "open", intervals: "poisson" },
    { kind: "open", intervals: "poisson" },
  ])
  // Same rate, schedule and bounds as uniform: only the spacing differs.
  const uniform = plan("{kind: open, nominalRate: 8, arrivals: uniform}")
  expect(uniform.plan.workflows.map((workflow) => workflow.arrivals)).toEqual([{ kind: "open" }, { kind: "open" }])
  expect(
    poisson.plan.workflows.map(({ phases, maxInFlight }) => ({
      phases,
      maxInFlight,
    })),
  ).toEqual(
    uniform.plan.workflows.map(({ phases, maxInFlight }) => ({
      phases,
      maxInFlight,
    })),
  )
  // A smoke run is one iteration: nothing to space.
  expect(
    plan("{kind: open, nominalRate: 8, arrivals: poisson}", { target, smoke: true }).plan.workflows.map(
      (w) => w.arrivals,
    ),
  ).toEqual([{ kind: "once" }, { kind: "once" }])
})

test("model.arrivals: the closed model refuses it with a reason, and only uniform or poisson are known", () => {
  const refusal = (model: string) => {
    const folder = readFolderWith(model)
    return Result.isFailure(folder) ? JSON.stringify(folder.failure) : ""
  }
  expect(refusal("{kind: closed, users: 10, maxRate: 4, arrivals: poisson}")).toContain(
    "a closed model's users start each iteration after the previous one",
  )
  expect(refusal("{kind: open, nominalRate: 8, arrivals: bursty}")).not.toBe("")
})
