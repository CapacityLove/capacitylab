import { afterAll, expect, test } from "bun:test"
import { Result } from "effect"
import { durationMs, parseDurationSeconds } from "../duration.js"
import { splitCounts } from "../../shared/open-plan.js"
import { parseCountOver, parseShape, parseStages, parseStagesField } from "../schedule-forms.js"
import { compileExecutionSpec, planRefusals, populationKeys, type StageSpec } from "../spec.js"
import { describeProfile } from "../profiles.js"
import { passportRows } from "../../shared/analysis/client-info.js"
import { foldShapes } from "../../shared/analysis/shapes.js"
import type { StageSummary } from "../../shared/analysis/summary.js"
import { formatLoadFolderRefusal } from "../folder.js"
import { flowFolder, removeFlowFolders, request } from "./flow-folder.js"

afterAll(removeFlowFolders)
const ok = <A, E>(result: Result.Result<A, E>): A => {
  if (Result.isFailure(result)) throw new Error(JSON.stringify(result.failure))
  return result.success
}
const planned = (stages: readonly StageSpec[]) =>
  stages.reduce(
    (sum, { fromRps, targetRps, durationSeconds }) => sum + ((fromRps! + targetRps) / 2) * durationSeconds,
    0,
  )

test("одна запись длительности; непонятная — ошибка с примером", () => {
  expect(["500ms", "30s", "1m30s", "1.5h", "2h", "1d", "1.1s"].map(durationMs)).toEqual([
    500, 30_000, 90_000, 5_400_000, 7_200_000, 86_400_000, 1100,
  ])
  for (const bad of ["1m30", "30s1m", "-5s", "1,5h", "5m5m", "", "s"])
    expect([bad, Result.isFailure(parseDurationSeconds(bad)) && parseDurationSeconds(bad)]).toEqual([
      bad,
      Result.fail(`Invalid duration "${bad}" (use e.g. 30s, 1m30s, 1.5h or 1d)`),
    ])
  expect(parseDurationSeconds("1500ms")).toEqual(
    Result.fail('Duration "1500ms" is not a whole number of seconds: use e.g. 2s'),
  )
  expect(ok(parseDurationSeconds(90))).toBe(90)
})

test("прыжок и окно без стартов", () => {
  expect(ok(parseStages("50:5m,=400:2m,=0:30s"))).toEqual([
    { targetRps: 50, durationSeconds: 300 },
    { targetRps: 400, durationSeconds: 120, fromRps: 400 },
    { targetRps: 0, durationSeconds: 30, fromRps: 0, measure: false },
  ])
  expect(
    ok(
      parseStagesField([
        { to: 80, for: "10s", from: 20 },
        { to: 80, for: "1m" },
      ]),
    ).stages,
  ).toEqual([
    { targetRps: 80, durationSeconds: 10, fromRps: 20 },
    { targetRps: 80, durationSeconds: 60 },
  ])
  const refused = (raw: unknown) => Result.isFailure(parseStagesField(raw)) && Result.getFailure(parseStagesField(raw))
  for (const [raw, at] of [
    [[], ""],
    [["10:10s", { to: -1, for: "10s" }], "/1"],
    [["10:10s", { to: 1, for: "10s", ramp: true }], "/1"],
    [[{ to: 1, for: 10 }], "/0/for"],
    [["-5:10s"], "/0"],
  ] as const)
    expect(refused(raw)).toMatchObject({ value: { at } })
})

test("лестница: 11 фаз и 6m50s; с нуля первая полка пропущена", () => {
  const climb = ok(parseStagesField({ start: 10, step: 10, count: 6, hold: "1m", ramp: "10s" }))
  expect(climb.stages.length).toBe(11)
  expect(climb.stages.map(({ targetRps }) => targetRps)).toEqual([10, 20, 20, 30, 30, 40, 40, 50, 50, 60, 60])
  expect(describeProfile({ name: "climb", ...climb }, 1)).toContain("(11 stages, 6m50s)")
  expect(ok(parseStagesField({ start: 0, step: 5, count: 3, hold: "1m" })).stages).toEqual([
    { targetRps: 5, durationSeconds: 60, fromRps: 5 },
    { targetRps: 10, durationSeconds: 60, fromRps: 10 },
  ])
  expect(Result.isFailure(parseStagesField({ start: 10, step: -10, count: 3, hold: "1m" }))).toBe(true)
  expect(Result.isFailure(parseStagesField({ start: 1, step: 1, count: 40, hold: "1m", ramp: "5s" }))).toBe(true)
})

test("формы: сумма итераций, пик посередине, всплеск по отрезкам", () => {
  for (const kind of ["bell", "smooth"]) {
    const { stages } = ok(parseShape({ [kind]: { iterations: 200_000, over: "2h" } }))
    expect(stages.length).toBe(16)
    expect(Math.abs(planned(stages) - 200_000)).toBeLessThan(16)
    expect(Math.max(...stages.map(({ targetRps }) => targetRps))).toBe(stages[7]!.targetRps)
    expect(new Set(stages.map(({ shape }) => shape))).toEqual(new Set([kind]))
  }
  expect(
    ok(parseShape({ bell: { iterations: 200_000, over: "2h" } })).stages.reduce((n, { count }) => n + count!, 0),
  ).toBe(200_000)
  const spike = ok(parseShape({ spike: { base: 50, peak: 800, before: "5m", rise: "30s", hold: "2m", fall: "1m" } }))
  expect(spike.stages.map(({ fromRps, targetRps, durationSeconds }) => [fromRps, targetRps, durationSeconds])).toEqual([
    [50, 50, 300],
    [50, 800, 30],
    [800, 800, 120],
    [800, 50, 60],
  ])
  expect(Result.isFailure(parseShape({ wave: {} }))).toBe(true)
  expect(Result.isFailure(parseShape({ bell: { iterations: 10, over: 60 } }))).toBe(true)
})

test("профили LOAD/: фазы плана и возможности", () => {
  const read = flowFolder({
    load: {
      runs: {
        jump: { stages: ["10:10s", "=40:10s", "=0:30s"] },
        bell: { shape: { bell: { iterations: 1000, over: "1m" } } },
      },
    },
  })
  if (Result.isFailure(read)) throw new Error(formatLoadFolderRefusal(read.failure))
  const plan = (name: string) => {
    const { stages, startRps } = read.success.profiles![name]!
    return ok(
      compileExecutionSpec(read.success, {
        target: "https://shop.example.com",
        stages: stages!,
        ...(startRps === undefined ? {} : { startRps }),
      }),
    ).plan
  }
  const jump = plan("jump")
  expect(jump.requires).toContain("load-model.step-jump")
  expect(jump.workflows[0]!.phases.map((phase) => [phase.startRateMilli, phase.rateMilli, phase.measure])).toEqual([
    [10_000, 10_000, undefined],
    [40_000, 40_000, undefined],
    [0, 0, false],
  ])
  const bell = plan("bell")
  expect(bell.requires).toEqual(["load-model.count-over-window", "load-model.profile-shapes"])
  expect(bell.workflows[0]!.phases.every(({ shape }) => shape === "bell")).toBe(true)
})

test("отчёт видит форму одной ступенью", () => {
  const piece = (id: string, start_rps: number, target_rps: number, shape?: string) =>
    ({
      id,
      duration_s: 10,
      start_rps,
      target_rps,
      requests: 100,
      business_operations: 100,
      failed_rate: 0.1,
      latency_ms: { med: 1, p95: target_rps, p99: 3 },
      planned: 100,
      ...(shape === undefined ? {} : { shape }),
    }) as StageSummary
  const folded = foldShapes({
    stages: [piece("stage_1", 1, 1), piece("stage_2", 0, 20, "bell"), piece("stage_3", 20, 0, "bell")],
    slo_stop: { stage_id: "stage_3", breached: ["p95"], at_s: 1 },
  } as unknown as { stages: StageSummary[] })
  expect(folded.stages.map(({ id, requests, planned, target_rps }) => [id, requests, planned, target_rps])).toEqual([
    ["stage_1", 100, 100, 1],
    ["bell", 200, 200, 10],
  ])
  expect(folded).toMatchObject({ slo_stop: { stage_id: "bell" } })
})

test("точное число и залп: доли сценариев в сумме точны", () => {
  const { stages } = ok(parseCountOver(5000, "7m"))
  expect(stages).toEqual([{ targetRps: 5000 / 420, durationSeconds: 420, count: 5000 }])
  expect(splitCounts(stages, [1, 1, 1])).toEqual([[1667, 1667, 1666]])
  const bell = ok(parseShape({ bell: { iterations: 1000, over: "1h" } })).stages
  const parts = splitCounts(bell, [98, 1, 1])
  expect([0, 1, 2].map((i) => parts.reduce((sum, row) => sum + row![i]!, 0))).toEqual([980, 10, 10])
  expect(parts.map((row) => row!.reduce((sum, n) => sum + n, 0))).toEqual(bell.map(({ count }) => count!))
  expect(ok(parseStagesField([{ burst: 2000 }, { burst: 500, every: "10s", for: "1m" }, "50:1m"])).stages).toEqual([
    { targetRps: 2000, durationSeconds: 1, fromRps: 2000, burst: { size: 2000 } },
    { targetRps: 50, durationSeconds: 60, fromRps: 50, burst: { size: 500, everySeconds: 10 } },
    { targetRps: 50, durationSeconds: 60, fromRps: 50 },
  ])
  expect(Result.isFailure(parseStagesField([{ burst: 5, every: "1s" }]))).toBe(true)
  expect(parseCountOver(5, 0)).toMatchObject({ failure: { at: "/over" } })
  const mixed = flowFolder({
    others: [{ workflowId: "rare", summary: "rare", steps: [request("rare")] }],
    load: { mix: { buy: 9, rare: 1 }, units: { buy: { one: "o", many: "os" }, rare: { one: "r", many: "rs" } } },
  })
  const compiled = (count: number) =>
    compileExecutionSpec(ok(mixed), {
      target: "https://shop.example.com",
      stages: ok(parseCountOver(count, "1m")).stages,
    })
  expect(ok(compiled(1001)).plan.workflows.map(({ phases }) => phases[0]!.count)).toEqual([901, 100])
  expect(Result.isFailure(compiled(2))).toBe(true)
  const burst = ok(
    compileExecutionSpec(ok(mixed), {
      target: "https://shop.example.com",
      stages: ok(parseStagesField([{ burst: 500 }])).stages,
    }),
  ).plan
  expect(
    burst.workflows.map(({ phases, maxInFlight }) => [phases[0]!.burst?.size, maxInFlight >= phases[0]!.burst!.size]),
  ).toEqual([
    [450, true],
    [50, true],
  ])
})

test("закрытая модель: ступени пользователей и число итераций", () => {
  const folder = (run: object) =>
    flowFolder({
      others: [{ workflowId: "rare", summary: "rare", steps: [request("rare")] }],
      load: {
        model: { kind: "closed", users: 10, maxRate: 50 },
        mix: { buy: 9, rare: 1 },
        units: { buy: { one: "o", many: "os" }, rare: { one: "r", many: "rs" } },
        runs: { p: run },
      },
    })
  const compiled = (run: object) => {
    const read = ok(folder(run))
    const profile = read.profiles!["p"]!
    return compileExecutionSpec(read, {
      target: "https://shop.example.com",
      ...populationKeys(profile),
      ...(profile.users === undefined ? {} : { users: profile.users }),
    })
  }
  const staff = ok(
    compiled({ startUsers: 0, users: ["20:2m", "20:10m", "100:5m", "=40:5m"], rampDownGrace: "30s", maxRate: 50 }),
  ).plan
  const [buy, rare] = staff.workflows.map(({ arrivals, phases, maxInFlight }) => ({
    stages: arrivals.kind === "closed" ? arrivals.stages!.map(({ startUsers, users }) => [startUsers, users]) : [],
    phases: phases.length,
    maxInFlight,
  }))
  expect(buy).toEqual({
    stages: [
      [0, 18],
      [18, 18],
      [18, 90],
      [36, 36],
    ],
    phases: 4,
    maxInFlight: 90,
  })
  expect(rare).toEqual({
    stages: [
      [0, 2],
      [2, 2],
      [2, 10],
      [4, 4],
    ],
    phases: 4,
    maxInFlight: 10,
  })
  expect(staff.requires).toEqual(["load-model.closed-stages"])
  const once = ok(compiled({ users: 20, iterations: 1000 })).plan
  expect(
    once.workflows.map(
      ({ arrivals }) => arrivals.kind === "closed" && [arrivals.iterations, arrivals.maxDurationSeconds],
    ),
  ).toEqual([
    [{ total: 900 }, 600],
    [{ total: 100 }, 600],
  ])
  expect(once.requires).toEqual(["load-model.iteration-budget"])
  for (const wrong of [
    { users: 20, iterations: 10 },
    { users: ["20.5:1m"] },
    { users: ["20:1m"], iterations: 100 },
    { users: ["20:1m"], warmup: "10s" },
  ]) {
    const read = folder(wrong)
    expect(Result.isFailure(read) || planRefusals(read.success, "blood").length > 0).toBe(true)
  }
})

const seeded = (seed: number | string) => ({
  load: {
    model: { kind: "open", nominalRate: 5 },
    units: { buy: { one: "o", many: "os" } },
    runs: { p: { rps: 5, duration: "10s", seed } },
  },
})
test("зерно: профиль, план и готовая команда", () => {
  const read = ok(flowFolder(seeded(42)))
  expect(read.profiles!["p"]!.seed).toBe("42")
  const { plan } = ok(compileExecutionSpec(read, { target: "https://shop.example.com", seed: "42" }))
  expect([plan.seed, plan.requires]).toEqual(["42", ["load-model.seed"]])
  expect(Result.isFailure(flowFolder(seeded("a b")))).toBe(true)
  const client = { cli_version: "1", command: "capacitylab-load run --profile p --seed 7", settings: [] }
  expect(passportRows({ summary: { seed: "42" }, client }).find(([name]) => name === "seed")?.[1]).toBe(
    "42 (repeat the same random choices: capacitylab-load run --profile p --seed 42)",
  )
})
