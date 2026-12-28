import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { initLoadFolder } from "../init.js"
import { buildCompileOptions, type CompileFlags } from "../run-options.js"
import {
  parseSearchHold,
  parseSearchPrecision,
  parseSearchRange,
  parseSlo,
  searchFromRefusal,
  searchSeconds,
  searchStages,
} from "../search.js"
import { compileExecutionSpec, profileEngineOf, searchShareRefusal } from "../spec.js"
import { evaluateGate } from "../gate.js"
import { searchAnswer, searchDecisionLines } from "../../shared/analysis/search-answer.js"
import { stageVerdicts } from "../../shared/analysis/verdict.js"
import { searchBoundSeconds, searchStageCount } from "../../shared/load-plan.js"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const SLO = `  slo:
    aggregate:
      latency: {percentile: p95, maxMs: 800}
      errorRatio: 0.01
`

/** The starter folder with its staircase profile replaced by `runs` and an optional document SLO. */
function folderWith(runs: string, slo = SLO) {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-search-"))
  dirs.push(dir)
  initLoadFolder(dir, { application: "staging.example.com" })
  const path = join(dir, "scenario.arazzo.yaml")
  const text = readFileSync(path, "utf8")
  writeFileSync(path, `${text.slice(0, text.indexOf("  runs:"))}${slo}${runs}`, "utf8")
  return readLoadFolder(dir)
}

const search = { fromRps: 10, toRps: 2000, precision: 0.1, holdMinSeconds: 20, holdMaxSeconds: 120 }

describe("capacity search", () => {
  test("parses --search, --precision, --hold and --slo", () => {
    expect(Result.getOrThrow(parseSearchRange("10..2000"))).toEqual({ fromRps: 10, toRps: 2000 })
    expect(Result.isFailure(parseSearchRange("20..10"))).toBe(true)
    expect(Result.isFailure(parseSearchRange("0..10"))).toBe(true)
    expect(Result.getOrThrow(parseSearchPrecision("5%"))).toBe(0.05)
    expect(Result.getOrThrow(parseSearchPrecision(0.2))).toBe(0.2)
    expect(Result.isFailure(parseSearchPrecision("60%"))).toBe(true)
    expect(Result.isFailure(parseSearchPrecision("1"))).toBe(true)
    expect(Result.getOrThrow(parseSearchHold("30s..2m"))).toEqual({ holdMinSeconds: 30, holdMaxSeconds: 120 })
    expect(Result.isFailure(parseSearchHold("20s..15s"))).toBe(true)
    expect(Result.isFailure(parseSearchHold("60s..40s"))).toBe(true)
    expect(Result.getOrThrow(parseSlo("p95<800ms,errors<1%"))).toEqual({
      bounds: [{ metric: "latency", percentile: 95, maxMs: 800 }],
      errorRatio: 0.01,
    })
    expect(Result.isFailure(parseSlo("p95>800ms"))).toBe(true)
    // generator-engine, Objectives can judge WebSocket replies: reply_pXX beside pXX.
    expect(Result.getOrThrow(parseSlo("reply_p95<300ms,p95<800ms"))).toEqual({
      bounds: [
        { metric: "reply", percentile: 95, maxMs: 300 },
        { metric: "latency", percentile: 95, maxMs: 800 },
      ],
    })
    expect(Result.isFailure(parseSlo("reply_p95<0ms"))).toBe(true)
    // generator-engine, Objectives and gates can judge SSE first-event latency: first_event_pXX beside pXX and errors.
    expect(Result.getOrThrow(parseSlo("first_event_p95<2s,errors<5%"))).toEqual({
      bounds: [{ metric: "first_event", percentile: 95, maxMs: 2000 }],
      errorRatio: 0.05,
    })
    expect(Result.getOrThrow(parseSlo("first_event_p50<400ms,p95<30s"))).toEqual({
      bounds: [
        { metric: "first_event", percentile: 50, maxMs: 400 },
        { metric: "latency", percentile: 95, maxMs: 30000 },
      ],
    })
    expect(Result.isFailure(parseSlo("first_event_p95>2s"))).toBe(true)
    expect(Result.isFailure(parseSlo("first_event_p95<0ms"))).toBe(true)
    expect(Result.isFailure(parseSlo("first_event_p95<2s,first_event_p99<5s"))).toBe(true)
    expect(Result.getOrThrow(parseSlo("turn_p95<2s,errors<5%"))).toEqual({
      bounds: [{ metric: "turn", percentile: 95, maxMs: 2000 }],
      errorRatio: 0.05,
    })
    expect(Result.isFailure(parseSlo("turn_p95<0ms"))).toBe(true)
    // ai-agent-sse: first_text / first_tool beside first_event.
    expect(Result.getOrThrow(parseSlo("first_text_p95<1s,first_tool_p95<3s,errors<5%"))).toEqual({
      bounds: [
        { metric: "first_text", percentile: 95, maxMs: 1000 },
        { metric: "first_tool", percentile: 95, maxMs: 3000 },
      ],
      errorRatio: 0.05,
    })
    expect(Result.isFailure(parseSlo("first_text_p95<1s,first_text_p99<2s"))).toBe(true)
    expect(Result.isFailure(parseSlo("first_tool_p95<0ms"))).toBe(true)
  })

  test("the bound is the engine's: 10..2000 at 10% with hold.max 120s is 14 stages, ~31 minutes", () => {
    expect(searchStages(search)).toBe(14)
    expect(searchSeconds(search)).toBe(14 * 121 + 6 * 30)
    // An exact power of two adds no doubling; precision 0.5 one halving.
    expect(searchStageCount({ fromMilli: 10_000, toMilli: 80_000, precision: 0.5 })).toBe(3 + 1 + 2)
    expect(searchBoundSeconds({ fromMilli: 1000, toMilli: 1000, precision: 0.25 }, 20)).toBe(4 * 31)
  })

  test("check refuses a first stage too short for a verdict and names the from or hold.max that would do", () => {
    const stop = {
      windowSeconds: 20,
      conditions: [{ label: "SLO", bounds: [{ metric: "latency" as const, percentile: 95 as const, maxMs: 800 }] }],
    }
    expect(searchFromRefusal(search, stop)).toBeUndefined()
    const slow = searchFromRefusal({ ...search, fromRps: 2, holdMaxSeconds: 60 }, stop)
    expect(slow).toContain("three stability windows of 50 needs at least 150 answers per stage")
    expect(slow).toContain("raise from to at least 2.728 it/s or hold.max to at least 80s")
    // A p99 needs 381 answers.
    const p99 = {
      windowSeconds: 20,
      conditions: [{ label: "SLO", bounds: [{ metric: "latency" as const, percentile: 99 as const, maxMs: 800 }] }],
    }
    expect(searchFromRefusal({ ...search, fromRps: 3 }, p99)).toContain("p99 needs at least 381 answers per stage")
  })

  test("first_text_p99 and first_tool_p99 need 381 qualifying streams in from × (hold.max − 5s)", () => {
    const text = {
      windowSeconds: 20,
      conditions: [
        { label: "first_text", bounds: [{ metric: "first_text" as const, percentile: 95 as const, maxMs: 1000 }] },
      ],
    }
    // 10 it/s × 35 s = 350 answers, enough for p95 (73) and the 150 stability windows.
    expect(searchFromRefusal(search, text)).toBeUndefined()
    const textP99 = {
      windowSeconds: 20,
      conditions: [
        { label: "first_text", bounds: [{ metric: "first_text" as const, percentile: 99 as const, maxMs: 3000 }] },
      ],
    }
    const tight = { fromRps: 10, toRps: 100, precision: 0.1, holdMinSeconds: 20, holdMaxSeconds: 40 }
    // 10 it/s × 35 s = 350 < 381.
    expect(searchFromRefusal(tight, textP99)).toContain("first_text_p99 needs at least 381 answers per stage")
    const toolP99 = {
      windowSeconds: 20,
      conditions: [
        { label: "first_tool", bounds: [{ metric: "first_tool" as const, percentile: 99 as const, maxMs: 3000 }] },
      ],
    }
    expect(searchFromRefusal(tight, toolP99)).toContain("first_tool_p99 needs at least 381 answers per stage")
    expect(searchFromRefusal({ ...tight, fromRps: 11 }, toolP99)).toBeUndefined()
  })

  test("the error share needs its sample too: errors<1% needs 381 answers, like a p99 (live check 5a2ac063)", () => {
    // --search 10..100 --hold 20s..40s --slo "p95<800ms,errors<1%": 10 it/s × 35 s = 350 < 381, the search ended at s1 too_few.
    const stop = {
      windowSeconds: 20,
      conditions: [
        {
          label: "SLO",
          bounds: [{ metric: "latency" as const, percentile: 95 as const, maxMs: 800 }],
          errorRatio: 0.01,
        },
      ],
    }
    const live = { fromRps: 10, toRps: 100, precision: 0.1, holdMinSeconds: 20, holdMaxSeconds: 40 }
    expect(searchFromRefusal(live, stop)).toBe(
      "search: errors<1% needs at least 381 answers per stage, but the first stage at 10 it/s gets about 350 in its 35 s after the transition (hold.max 40 s − 5 s): raise from to at least 11 it/s or hold.max to at least 44s",
    )
    expect(searchFromRefusal({ ...live, fromRps: 11 }, stop)).toBeUndefined()
    expect(searchFromRefusal({ ...live, holdMaxSeconds: 44 }, stop)).toBeUndefined()
    // p95 alone: 350 is enough.
    expect(
      searchFromRefusal(live, {
        windowSeconds: 20,
        conditions: [{ label: "SLO", bounds: [{ metric: "latency" as const, percentile: 95 as const, maxMs: 800 }] }],
      }),
    ).toBeUndefined()
  })

  test("too_few says whether the stage was too short for the SLO's sample or the target barely answered", () => {
    const conditions = [
      { label: "SLO", bounds: [{ metric: "latency" as const, percentile: 95 as const, maxMs: 800 }], errorRatio: 0.01 },
    ]
    const tooFew = {
      from: 10,
      to: 100,
      precision: 0.1,
      end: "too_few" as const,
      decisions: [{ stage: "s1", start_s: 0, rps: 10, outcome: "too_few" as const }],
    }
    const stages = [{ id: "s1", adaptive_hold: { end: "hold_max" as const, min_s: 20, max_s: 40 } }]
    const short = searchAnswer(tooFew, { stages, conditions })
    expect(short).toContain(
      "stage s1 at 10 it/s was too short for the SLO's sample: errors<1% needs at least 381 answers per stage",
    )
    expect(short).toContain("raise from to at least 11 it/s or hold.max to at least 44s")
    expect(short).not.toContain("barely answered")
    // The rate could give enough: the target did not answer.
    const silent = searchAnswer(tooFew, {
      stages: [{ id: "s1", adaptive_hold: { end: "hold_max" as const, min_s: 20, max_s: 120 } }],
      conditions,
    })
    expect(silent).toContain("although its rate could give enough (the target barely answered)")
    // Without the stages or the SLO both causes are named.
    expect(searchAnswer(tooFew)).toContain(
      "the stage was too short for the SLO's sample, or the target barely answered",
    )
    expect(searchAnswer({ ...tooFew, end: "holds_to", last_pass: 100 })).toContain(
      "raise the top of the range for the limit (--search 100..200)",
    )
  })

  test("compiles a search into one hold at `to` with search, adaptiveHold and the SLO as stop conditions", () => {
    const folder = folderWith("")
    if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
    const compiled = Result.getOrThrow(
      compileExecutionSpec(folder.success, { target: "https://staging.example.com", search }),
    )
    const { plan } = compiled
    expect(plan.search).toEqual({ fromMilli: 10_000, toMilli: 2_000_000, precision: 0.1 })
    expect(plan.adaptiveHold).toEqual({ minSeconds: 20 })
    expect(plan.stopConditions?.conditions).toEqual([
      { label: "SLO", bounds: [{ metric: "latency", percentile: 95, maxMs: 800 }], errorRatio: 0.01 },
    ])
    const workflow = plan.workflows[0]!
    expect(workflow.phases).toHaveLength(1)
    expect(workflow.phases[0]).toMatchObject({ durationSeconds: 120, startRateMilli: 2_000_000, rateMilli: 2_000_000 })
    expect(compiled.totalDurationSeconds).toBe(14 * 121 + 6 * 30)

    const slo = Result.getOrThrow(
      compileExecutionSpec(folder.success, {
        target: "https://staging.example.com",
        search,
        slo: { bounds: [{ metric: "latency", percentile: 99, maxMs: 2000 }] },
      }),
    )
    expect(slo.plan.stopConditions?.conditions).toEqual([
      { label: "SLO", bounds: [{ metric: "latency", percentile: 99, maxMs: 2000 }] },
    ])
  })

  test("compile refuses a search without an SLO, with a schedule, --stop-when or --smoke", () => {
    const bare = folderWith("", "")
    if (Result.isFailure(bare)) throw new Error(formatLoadFolderRefusal(bare.failure))
    const target = "https://staging.example.com"
    const noSlo = compileExecutionSpec(bare.success, { target, search })
    expect(Result.isFailure(noSlo) && noSlo.failure).toContain("--slo")
    const folder = Result.getOrThrow(folderWith(""))
    const refused = (options: Parameters<typeof compileExecutionSpec>[1]) => {
      const result = compileExecutionSpec(folder, options)
      return Result.isFailure(result) ? result.failure : ""
    }
    expect(refused({ target, search, rps: 5 })).toContain("finds the rate itself")
    expect(refused({ target, search, stopWhen: { kind: "slo" } })).toContain("use --slo")
    expect(
      refused({ target, search, slo: { bounds: [{ metric: "first_event", percentile: 95, maxMs: 2000 }] } }),
    ).toContain("first_event applies only to streaming steps")
    expect(
      refused({
        target,
        rps: 10,
        durationSeconds: 30,
        stopWhen: {
          kind: "conditions",
          condition: { bounds: [{ metric: "first_event", percentile: 95, maxMs: 2000 }] },
        },
      }),
    ).toContain("first_event applies only to streaming steps")
    expect(refused({ target, search, smoke: true })).toContain("--smoke")
    expect(refused({ target, search: { ...search, fromRps: 1 } })).toContain("raise from")
  })

  test("a profile keeps a search; check refuses it without a document SLO or with a schedule", () => {
    const folder = folderWith(`  runs:
    search:
      search: {from: 10, to: 2000, precision: 5%, hold: {min: 30s, max: 2m}}
`)
    if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
    const profile = folder.success.profiles!["search"]!
    expect(profile.search).toEqual({
      fromRps: 10,
      toRps: 2000,
      precision: 0.05,
      holdMinSeconds: 30,
      holdMaxSeconds: 120,
    })

    const flags = {
      target: ["https://staging.example.com"],
      resolve: [],
      smoke: false,
      insecure: false,
      adaptiveHold: false,
    } as unknown as CompileFlags
    const options = Result.getOrThrow(buildCompileOptions(flags, profile))
    expect(options.search).toEqual(profile.search)
    // --precision and --hold replace the profile's; --search its range.
    const narrowed = Result.getOrThrow(
      buildCompileOptions(
        { ...flags, search: { fromRps: 20, toRps: 400 }, hold: { holdMinSeconds: 20, holdMaxSeconds: 60 } },
        profile,
      ),
    )
    expect(narrowed.search).toEqual({
      fromRps: 20,
      toRps: 400,
      precision: 0.05,
      holdMinSeconds: 20,
      holdMaxSeconds: 60,
    })
    expect(
      Result.isFailure(
        buildCompileOptions({ ...flags, slo: { bounds: [{ metric: "latency", percentile: 95, maxMs: 800 }] } }),
      ),
    ).toBe(true)

    const noSlo = folderWith(
      `  runs:
    search:
      search: {from: 10, to: 2000}
`,
      "",
    )
    expect(Result.isFailure(noSlo) && formatLoadFolderRefusal(noSlo.failure)).toContain("x-capacitylab-load.slo")
    const tooSlow = folderWith(`  runs:
    search:
      search: {from: 1, to: 100, hold: {max: 60s}}
`)
    expect(Result.isFailure(tooSlow) && formatLoadFolderRefusal(tooSlow.failure)).toContain("raise from to at least")
    const mixed = folderWith(`  runs:
    search:
      search: {from: 10, to: 100}
      rps: 5
`)
    expect(Result.isFailure(mixed) && formatLoadFolderRefusal(mixed.failure)).toContain("drop rps")
  })

  test("check prices a search by the engine load of its compiled plan, as the service does", () => {
    const folder = folderWith(`  runs:
    find:
      search: {from: 20, to: 800}
`)
    if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
    const engine = profileEngineOf(folder.success, folder.success.profiles!["find"]!)
    const steps = folder.success.workload.businessOperations.reduce((most, bo) => Math.max(most, bo.steps.length), 0)
    expect(engine).toBeDefined()
    expect(engine!.load.perIterationRate).toBe(0)
    expect(engine!.load.sessions).toBe(0)
    expect(engine!.load.requestRate).toBeGreaterThanOrEqual(800)
    expect(engine!.load.requestRate).toBeLessThanOrEqual(800 * steps)
    expect(engine!.drainS).toBeGreaterThanOrEqual(0)
  })

  test("the answer and the decisions; stage boundaries come from decisions[].start_s", () => {
    const summary = {
      from: 10,
      to: 2000,
      precision: 0.1,
      last_pass: 200,
      first_fail: 220,
      end: "precision" as const,
      decisions: [
        { stage: "s1", start_s: 0, rps: 160, outcome: "pass" as const, next_rps: 320 },
        { stage: "s2", start_s: 21, rps: 320, outcome: "fail" as const, next_rps: 240, pause_s: 10 },
        { stage: "s3", start_s: 40, rps: 220, outcome: "fail" as const },
      ],
    }
    expect(searchAnswer(summary)).toBe("holds 200 it/s, fails at 220 it/s: the limit is between them, within 10%.")
    expect(searchDecisionLines(summary)[1]).toBe("s2 at 21 s, 320 it/s: fail -> 10 s pause, 240 it/s")
    expect(searchAnswer({ ...summary, end: "holds_to", first_fail: undefined } as never)).toContain(
      "holds at least 2000 it/s",
    )
    const belowFrom = {
      ...summary,
      from: 20,
      last_pass: undefined,
      first_fail: undefined,
      end: "below_from" as const,
      decisions: [{ stage: "s1", start_s: 0, rps: 20, outcome: "inconclusive" as const }],
    }
    const hold = (end: "unstable" | "hold_max") => ({
      stages: [{ id: "s1", adaptive_hold: { end, min_s: 20, max_s: 60 } }],
    })
    expect(searchAnswer(belowFrom, hold("unstable"))).toContain(
      "not shown to hold even 20 it/s: the first stage passed its SLO, but its p95 kept moving",
    )
    expect(searchAnswer(belowFrom, hold("hold_max"))).toContain(
      "the first stage was inconclusive by hold.max (its SLO was too close to call)",
    )
    expect(
      searchAnswer({ ...belowFrom, decisions: [{ ...belowFrom.decisions[0]!, outcome: "fail" as const }] }),
    ).toContain("does not hold even 20 it/s: the first stage failed")

    // The second stage starts after a 10 s pause: its invalid seconds are read from 31 s, not from 21 s.
    const stage = (id: string, duration: number) => ({
      id,
      start_rps: 10,
      target_rps: 10,
      duration_s: duration,
      requests: 1000,
      business_operations: 1000,
      planned: 10 * duration,
      failed_rate: 0,
      latency_ms: { avg: 50, min: 10, med: 50, p90: 60, p95: 70, p99: 80, max: 90 },
    })
    const timeline = Array.from({ length: 60 }, (_, t) => ({
      t_s: t,
      seconds: 1,
      invalid_seconds: t >= 21 && t < 31 ? 1 : 0,
    }))
    const base = { stages: [stage("s1", 21), stage("s2", 20)], duration_s: 51, timeline, generator: {} } as never
    const withStarts = stageVerdicts({
      ...(base as object),
      search: {
        decisions: [
          { ...summary.decisions[0]!, start_s: 0 },
          { ...summary.decisions[1]!, start_s: 31 },
        ],
      },
    } as never)
    expect(withStarts.rows[1]!.outcome).toBe("pass")
    expect(stageVerdicts(base).rows[1]!.outcome).toBe("not_delivered")
  })

  test("the gate of a search judges its answer, not its last stage or its errors", () => {
    const summary = {
      requests: 10_000,
      failed_rate: 0.2,
      schema: "capacitylab.summary/2" as const,
      precision: "exact" as const,
      unsent_dispatch: 0,
      unsent_slot: 0,
      rps_actual: 100,
      duration_s: 300,
      latency_ms: { avg: 1, min: 1, med: 1, p90: 1, p95: 1, p99: 1, max: 1 },
      statuses: { "2xx": 8000 },
    }
    const gate = (end: string, extra = {}) =>
      evaluateGate({
        ...summary,
        search: { from: 10, to: 2000, precision: 0.1, last_pass: 200, first_fail: 220, end, decisions: [] },
        ...extra,
      } as never)
    for (const end of ["precision", "inconclusive_zone", "holds_to"])
      expect(gate(end)).toMatchObject({ passed: true, ending: { reason: "passed" } })
    expect(gate("below_from")).toMatchObject({ passed: false, ending: { reason: "gate_failed", legacy: 3 } })
    // A first stage that stayed inconclusive (unstable) is not worded as a failed SLO.
    const unstable = evaluateGate({
      ...summary,
      stages: [{ id: "s1", adaptive_hold: { end: "unstable", min_s: 20, max_s: 60 } }],
      search: {
        from: 20,
        to: 2000,
        precision: 0.1,
        end: "below_from",
        decisions: [{ stage: "s1", start_s: 0, rps: 20, outcome: "inconclusive" }],
      },
    } as never)
    expect(unstable).toMatchObject({ passed: false, ending: { reason: "not_measured", legacy: 3 } })
    expect(unstable.failures.join("\n")).toContain(
      "not shown to hold even 20 it/s: the first stage of the search was inconclusive",
    )
    expect(gate("target_stop")).toMatchObject({ passed: false, ending: { reason: "target_down", legacy: 3 } })
    for (const [end, reason] of [
      ["not_delivered", "generator_failed"],
      ["too_few", "not_measured"],
      ["stopped", "not_measured"],
    ] as const)
      expect(gate(end)).toMatchObject({ passed: false, ending: { reason, legacy: 1 } })
  })

  test("check refuses a search profile with a closed model or a workflow without an iteration at from; --search names users", () => {
    // A workflow of weight 1 next to 9999 gets 0.001 it/s at from 10: 0.12 iterations in 120 s.
    expect(
      searchShareRefusal(search, [
        { id: "browse", weight: 9999 },
        { id: "rare", weight: 1 },
      ]),
    ).toContain('workflow "rare" gets 0.001 it/s')
    expect(
      searchShareRefusal(search, [
        { id: "browse", weight: 99 },
        { id: "rare", weight: 1 },
      ]),
    ).toBeUndefined()
    const profile = `  runs:
    search:
      search: {from: 10, to: 100}
`
    const dir = mkdtempSync(join(tmpdir(), "capacitylab-search-"))
    dirs.push(dir)
    initLoadFolder(dir, { application: "staging.example.com" })
    const path = join(dir, "scenario.arazzo.yaml")
    const text = readFileSync(path, "utf8").replace(
      'kind: "open"\n    nominalRate: 10',
      'kind: "closed"\n    users: 10\n    maxRate: 5',
    )
    writeFileSync(path, `${text.slice(0, text.indexOf("  runs:"))}${SLO}${profile}`, "utf8")
    const closedFolder = readLoadFolder(dir)
    expect(Result.isFailure(closedFolder) && formatLoadFolderRefusal(closedFolder.failure)).toContain(
      "needs the open model",
    )

    const folder = Result.getOrThrow(folderWith(""))
    const closed = compileExecutionSpec(folder, {
      target: "https://staging.example.com",
      search,
      users: 10,
      maxRate: 5,
    })
    expect(Result.isFailure(closed) && closed.failure).toContain("drop users, maxRate")
  })

  test("room-search: the answer names games in play at once, as the scenario names them", () => {
    const decision = (stage: string, level: number, outcome: "pass" | "fail", next?: number) => ({
      stage,
      start_s: 0,
      level,
      outcome,
      ...(next === undefined ? {} : { next_level: next }),
    })
    const search = {
      from: 2,
      to: 16,
      precision: 0.1,
      last_pass: 6,
      first_fail: 7,
      end: "precision" as const,
      unit: "rooms" as const,
      unit_names: { one: "game", many: "games" },
      decisions: [
        decision("s1", 2, "pass", 4),
        decision("s2", 4, "pass", 8),
        decision("s3", 8, "fail", 6),
        decision("s4", 6, "pass", 7),
        decision("s5", 7, "fail"),
      ],
    }
    expect(searchAnswer(search)).toBe("holds 6 games at once, fails at 7.")
    expect(searchDecisionLines(search)[2]).toBe("s3 at 0 s, 8 games: fail -> 6 games")
    expect(searchAnswer({ ...search, unit_names: undefined, last_pass: 1, first_fail: 2 })).toBe(
      "holds 1 room at once, fails at 2.",
    )
  })
})
