// Этап 0 в компиляторе: разогрев, номера пользователей, пустая часть, порог ошибок.
import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { emptyPartRefusal, ownedTicks, spreadFactor } from "../../shared/segments.js"
import { readLoadFolder } from "../folder.js"
import { settingsOf } from "../passport.js"
import { histogramOf } from "../../shared/analysis/histogram.js"
import { parseStageRange, stageSelectionLines } from "../../shared/analysis/stage-selection.js"
import { profileCredits } from "../profiles.js"
import { shortTableWarnings } from "../repeats.js"
import { compileExecutionSpec, planRefusals, profilePlans, type CompileSpecOptions } from "../spec.js"

const root = mkdtempSync(join(tmpdir(), "capacitylab-stage0-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const OPEN = "{kind: open, nominalRate: 100}"
const CLOSED = "{kind: closed, users: 10, maxRate: 20, rampUp: 10s}"

function folderOf(options: { model?: string; input?: string; extra?: string; rows?: number }) {
  const dir = mkdtempSync(join(root, "load-"))
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi:\n  kind: "none"\nsecrets: []\n${options.rows === undefined ? "" : 'data:\n  users: "data/users.csv"\n'}---\nStage 0.\n`,
  )
  if (options.rows !== undefined) mkdirSync(join(dir, "data"))
  if (options.rows !== undefined)
    writeFileSync(
      join(dir, "data", "users.csv"),
      `login\n${Array.from({ length: options.rows }, (_, i) => `u${i}`).join("\n")}\n`,
    )
  writeFileSync(
    join(dir, "shop.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: "Shop", version: "1"}
sourceDescriptions:
  - {name: "target", url: "./openapi.yaml", type: "openapi"}
workflows:
  - workflowId: "browse"
    summary: "Open a product"
    inputs: {type: "object", properties: {n: {type: "string"}}}
    steps:
      - stepId: "view"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1products/get"
        parameters:
          - {name: "n", in: "query", value: "$inputs.n${options.rows === undefined ? "" : "#/login"}"}
        successCriteria:
          - condition: "$statusCode == 200"
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  model: ${options.model ?? OPEN}
  mix: {browse: 1}
  objective: {kind: none}
  units:
    browse: {one: "view", many: "views"}
  inputs:
    browse:
      n: ${options.input ?? "{kind: iteration}"}
${options.extra ?? ""}
  correlation:
    loadRunIdHeader: "x-capacitylab-load-run-id"
    profile: "capacitylab_target_telemetry"
    traceContext: "w3c"
`,
  )
  const folder = readLoadFolder(dir)
  if (Result.isFailure(folder)) throw new Error(JSON.stringify(folder.failure))
  return folder.success
}
const compile = (folder: ReturnType<typeof folderOf>, options: CompileSpecOptions) =>
  compileExecutionSpec(folder, { target: "https://shop.example.com", ...options })
const failure = (result: ReturnType<typeof compile>) => (Result.isFailure(result) ? result.failure : "compiled")
const phasesOf = (result: ReturnType<typeof compile>) => Result.getOrThrow(result).plan.workflows[0]!.phases

test("разогрев: первая ступень на начальной частоте, длительность замера и цена — сверх неё", () => {
  const folder = folderOf({ extra: "  runs:\n    release: {rps: 100, duration: 5m, warmup: 30s}" })
  const compiled = Result.getOrThrow(compile(folder, { rps: 100, durationSeconds: 300, warmupSeconds: 30 }))
  expect(compiled.plan.workflows[0]!.phases).toEqual([
    {
      id: "warmup",
      startsAfterSeconds: 0,
      durationSeconds: 30,
      startRateMilli: 100_000,
      rateMilli: 100_000,
      measure: false,
    },
    { id: "stage_1", startsAfterSeconds: 30, durationSeconds: 300, startRateMilli: 100_000, rateMilli: 100_000 },
  ])
  expect(compiled.totalDurationSeconds).toBe(330)
  expect(compiled.plan.requires).toEqual(["metrics.exclude-warmup"])
  expect(profilePlans(folder)[0]!.workflows[0]!.phases).toEqual(compiled.plan.workflows[0]!.phases)
  const { release } = folder.profiles!
  expect(profileCredits(release!, 100)).toBe(6)
  expect(profileCredits({ ...release!, warmupSeconds: 60 * 5 }, 100)).toBe(10)
})

test("measure: false у ступеней профиля доходит до плана", () => {
  const folder = folderOf({
    extra: '  runs:\n    steps: {stages: [{rate: 20, duration: 30s, measure: false}, "50:2m", "100:2m"]}',
  })
  const phases = profilePlans(folder)[0]!.workflows[0]!.phases
  expect(phases.map(({ id, measure }) => [id, measure])).toEqual([
    ["stage_1", false],
    ["stage_2", undefined],
    ["stage_3", undefined],
  ])
})

test("закрытая модель: разогрев забирает и набор пользователей, замер — ровно duration", () => {
  const compiled = compile(folderOf({ model: CLOSED }), { durationSeconds: 60, warmupSeconds: 20 })
  expect(phasesOf(compiled).map((phase) => [phase.id, phase.startsAfterSeconds, phase.durationSeconds])).toEqual([
    ["warmup", 0, 30],
    ["stage_1", 30, 60],
  ])
  expect(Result.getOrThrow(compiled).plan.workflows[0]!.arrivals).toMatchObject({ rampUpSeconds: 10, holdSeconds: 80 })
  expect(Result.getOrThrow(compiled).totalDurationSeconds).toBe(90)
})

test("разогрев: отказы check и smoke без него", () => {
  const folder = folderOf({})
  const stage = { targetRps: 5, durationSeconds: 30, measure: false as const }
  expect(failure(compile(folder, { stages: [stage, stage] }))).toContain("Every stage has measure: false")
  const search = { fromRps: 5, toRps: 40, precision: 0.1, holdMinSeconds: 20, holdMaxSeconds: 120 }
  const slo = { bounds: [{ metric: "latency" as const, percentile: 95 as const, maxMs: 800 }] }
  expect(failure(compile(folder, { search, slo, warmupSeconds: 30 }))).toContain("A capacity search has no warm-up")
  const ramp = [{ targetRps: 5, durationSeconds: 30 }]
  expect(failure(compile(folder, { stages: ramp, startRps: 0, warmupSeconds: 30 }))).toContain("this one starts from 0")
  expect(phasesOf(compile(folder, { smoke: true, warmupSeconds: 30 }))).toHaveLength(1)
})

test("номер пользователя — только в закрытой модели", () => {
  for (const kind of ["user", "userIteration"]) {
    const open = failure(compile(folderOf({ input: `{kind: ${kind}}` }), { durationSeconds: 60 }))
    expect(open).toContain("user exists only in the closed model")
    const closed = folderOf({ input: `{kind: ${kind}}`, model: CLOSED })
    expect(Result.getOrThrow(compile(closed, {})).plan.requires).toEqual(["data.iteration-number"])
    expect(Result.isSuccess(compile(closed, { smoke: true }))).toBe(true)
  }
})

test("деление тиков — как у движка: 47:53 делит минуту при 100/с на 2820 и 3180", () => {
  expect(spreadFactor(100)).toBe(61)
  expect([1, 2, 3, 4, 6].map(spreadFactor)).toEqual([1, 1, 1, 1, 1])
  expect(ownedTicks(6000, [47, 53])).toEqual([2820, 3180])
  expect(ownedTicks(7, [60, 30, 10]).reduce((a, b) => a + b)).toBe(7)
})

test("часть без единой итерации — отказ с её именем, в smoke и в одном регионе — нет", () => {
  const folder = folderOf({
    extra:
      "  regions: {fra: 90, iad: 10}\n  runs:\n    tiny: {rps: 1, duration: 3s}\n    whole: {rps: 5, duration: 60s}",
  })
  expect(planRefusals(folder)).toEqual([
    "profile tiny: Region iad gets no iterations: the plan starts 3 in all. Drop the region, or raise the rate or the duration",
  ])
  const [tiny] = profilePlans(folder)
  expect(emptyPartRefusal(tiny!, [{ region: "fra", weight: 1 }])).toBeUndefined()
})

test("последовательная таблица короче плана — предупреждение с числом строк, длиннее — тишина", () => {
  const input = "{kind: row, data: users, order: sequential}"
  const extra = "  runs:\n    short: {rps: 1, duration: 10s}\n    long: {rps: 2, duration: 10s}"
  expect(shortTableWarnings(profilePlans(folderOf({ input, extra, rows: 12 })))).toEqual([
    "browse.n reads 12 rows of users in order, and the plan starts 20 iterations: rows repeat from the 13th on. Add rows if each must be used once",
  ])
  expect(shortTableWarnings(profilePlans(folderOf({ input, extra, rows: 20 })))).toEqual([])
})

test("errorRatio: 1 доходит до движка: ошибки не судить", () => {
  const slo = "  slo: {aggregate: {latency: {percentile: p95, maxMs: 800}, errorRatio: 1}}"
  const compiled = compile(folderOf({ extra: slo }), { stopWhen: { kind: "slo" } })
  expect(Result.getOrThrow(compiled).plan.stopConditions?.conditions[0]?.errorRatio).toBe(1)
  const alone = folderOf({ extra: "  slo: {aggregate: {errorRatio: 1}}" })
  expect(failure(compile(alone, { stopWhen: { kind: "slo" } }))).toContain("--stop-when slo needs")
})

test("паспорт: у каждой настройки источник — флаг, профиль, сценарий, умолчание или вывод", () => {
  const folder = folderOf({ extra: "  region: fra\n  runs:\n    release: {rps: 50, duration: 10m, warmup: 30s}" })
  const options = { rps: 100, durationSeconds: 600, warmupSeconds: 30 }
  const run = { folder, region: "fra", regions: undefined, regionFlag: false }
  const settings = settingsOf({
    ...run,
    flags: { profile: "release", rps: 100 } as never,
    profile: folder.profiles!.release!,
    options,
    compiled: Result.getOrThrow(compile(folder, options)),
  })
  expect(settings.map(({ name, value, source }) => `${name} ${value} (${source})`)).toEqual([
    "profile release (flag)",
    "rps 100 (flag)",
    "duration 10m (profile)",
    "warmup 30s (profile)",
    "region fra (readme)",
    expect.stringMatching(/^maxVUs \d+ \(derived\)$/),
  ])
  const plain = settingsOf({
    ...run,
    flags: {} as never,
    profile: undefined,
    options: {},
    compiled: Result.getOrThrow(compile(folder, {})),
  })
  expect(plain.slice(0, 2)).toEqual([
    { name: "rps", value: "100", source: "readme" },
    { name: "duration", value: "30s", source: "default" },
  ])
})

test("status --stages: ступени отрезка складываются по гистограммам, вне его не попадают", () => {
  expect([parseStageRange("50-100"), parseStageRange("50"), parseStageRange("100-50"), parseStageRange("x")]).toEqual([
    [50, 100],
    [50, 50],
    undefined,
    undefined,
  ])
  const stage = (id: string, rate: number, requests: number, failed: number, ms: number) => ({
    id,
    duration_s: 10,
    start_rps: rate,
    target_rps: rate,
    requests,
    business_operations: requests,
    failed_rate: failed / requests,
    latency_ms: { med: ms, p95: ms, p99: ms },
    latency_hist: histogramOf([[ms * 1000, requests]], 5),
    steps: [
      {
        operation: "view",
        requests,
        failed,
        latency_ms: { med: ms, p95: ms },
        latency_hist: histogramOf([[ms * 1000, requests]], 5),
      },
    ],
  })
  const summary = {
    duration_s: 40,
    stages: [
      stage("s1", 10, 100, 0, 900),
      stage("s2", 50, 500, 5, 10),
      stage("s3", 100, 1000, 25, 100),
      stage("s4", 200, 2000, 0, 900),
    ],
  }
  const lines = stageSelectionLines(summary, [50, 100])
  expect(lines[0]).toBe("Stages s2 (50 it/s), s3 (100 it/s): 20 s")
  expect(lines[1]).toMatch(
    /^  1500 reqs, 75\.0 rps, errors=2\.00%, p50=(99|100|101)ms p95=(99|10[0-2])ms p99=(99|10[0-2])ms$/,
  )
  expect(lines[2]).toMatch(/^  view: 1500 reqs, errors=2\.00%, p50=/)
  expect(lines[3]).toContain("without the timing breakdown and workflows")
  expect(stageSelectionLines(summary, [60, 70])).toEqual([
    "No stage of this run aims at 60-70 it/s; its stages: 10, 50, 100, 200",
  ])
})
