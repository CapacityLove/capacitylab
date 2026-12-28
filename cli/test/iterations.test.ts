// `--iterations`: ровно N на обеих моделях, доли смеси и то, что печатает `run`.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { loadText } from "../commands/print.js"
import { readLoadFolder } from "../folder.js"
import type { RunProfile } from "../profiles.js"
import { buildCompileOptions, type CompileFlags, overridesOf } from "../run-options.js"
import { compileExecutionSpec } from "../spec.js"

const root = mkdtempSync(join(tmpdir(), "capacitylab-iterations-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const base = { target: ["https://shop.example.com"], resolve: [], smoke: false, insecure: false, adaptiveHold: false }
const flagsOf = (flags: Partial<CompileFlags>) => ({ ...base, ...flags }) as unknown as CompileFlags

function run(model: string, mix: Record<string, number>, flags: Partial<CompileFlags>, profile?: RunProfile) {
  const options = buildCompileOptions(flagsOf(flags), profile)
  if (Result.isFailure(options)) return options.failure
  const dir = mkdtempSync(join(root, "load-"))
  const ids = Object.keys(mix)
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi: {kind: "none"}\nsecrets: []\n---\nx\n`,
  )
  writeFileSync(
    join(dir, "shop.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: shop, version: "1"}
sourceDescriptions: [{name: shop, url: ./a.yaml, type: openapi}]
workflows:
${ids.map((id) => `  - workflowId: ${id}\n    summary: ${id}\n    steps:\n      - {stepId: s_${id}, operationPath: "{$sourceDescriptions.shop.url}#/paths/~1${id}/get", successCriteria: [{condition: "$statusCode == 200"}]}`).join("\n")}
x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model: ${model}
  mix: ${JSON.stringify(mix)}
  objective: {kind: none}
  units: {${ids.map((id) => `${id}: {one: order, many: orders}`).join(", ")}}
  correlation: {loadRunIdHeader: x-capacitylab-load-run-id, profile: capacitylab_target_telemetry, traceContext: w3c}
`,
  )
  const read = readLoadFolder(dir)
  if (Result.isFailure(read)) throw new Error(JSON.stringify(read.failure))
  const spec = compileExecutionSpec(read.success, options.success)
  return Result.isFailure(spec) ? spec.failure : spec.success
}
const done = (result: ReturnType<typeof run>) => {
  if (typeof result === "string") throw new Error(result)
  return result
}
const open = "{kind: open, nominalRate: 100}"
const closed = "{kind: closed, users: 20, maxRate: 100}"
const counts = (result: ReturnType<typeof run>) =>
  done(result)
    .plan.workflows.filter(({ role }) => role === "load")
    .map(({ arrivals, phases }) =>
      arrivals.kind === "closed" && arrivals.iterations && "total" in arrivals.iterations
        ? arrivals.iterations.total
        : phases[0]!.count,
    )

test("открытая модель: 500 при 100/s — 500 за 5 с, доли 350 и 150", () => {
  const result = run(open, { browse: 70, buy: 30 }, { iterations: 500 })
  expect(counts(result)).toEqual([350, 150])
  expect(loadText(done(result))).toBe("500 iterations (browse 350, buy 150) in 5s")
  expect(counts(run(open, { a: 1, b: 1, c: 1 }, { iterations: 7 }))).toEqual([3, 2, 2])
})

test("закрытая модель: то же число, --duration — предел", () => {
  const result = run(closed, { browse: 70, buy: 30 }, { iterations: 500, duration: 60 })
  expect(counts(result)).toEqual([350, 150])
  expect(loadText(done(result))).toBe("500 iterations (browse 350, buy 150), 20 users, at most 60s")
  expect(loadText(done(run(closed, { browse: 1 }, { iterations: 500 })))).toContain("at most 600s")
})

test("профиль: что заменено", () => {
  const profile: RunProfile = { name: "nightly", rps: 10, durationSeconds: 600 }
  const flags = { iterations: 500 }
  expect(loadText(done(run(open, { browse: 1 }, flags, profile)))).toBe("500 iterations (browse 500) in 50s")
  expect(overridesOf(flagsOf(flags), profile)).toEqual(["--iterations replaced duration of profile nightly"])
  expect(overridesOf(flagsOf({}), profile)).toEqual([])
})

test("отказы", () => {
  expect(run(open, { a: 1 }, { iterations: 10, search: { fromRps: 1, toRps: 5 } })).toContain("drop --search")
  expect(run(open, { a: 1 }, { iterations: 10, smoke: true })).toContain("drop --smoke")
  expect(run(open, { a: 1, b: 1, c: 1 }, { iterations: 2 })).toContain("gets none")
  expect(run(open, { a: 1 }, { iterations: 5000, duration: 10 })).toContain("take 50s")
})
