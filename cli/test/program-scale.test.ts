import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { rescaleConstantPlan } from "../../shared/open-plan.js"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { compileExecutionSpec, profileEngineOf, type CompileSpecOptions } from "../spec.js"
import { profileCredits } from "../profiles.js"
import { engineLoadOf } from "../../shared/engine-load.js"
import { engineCpus } from "../../shared/generator-size.js"
import { rolesFolder } from "./roles-fixture.js"

// A program step compiled at 10 it/s and recomputed on the server for rate R must equal compiling at R.
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function mixFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-mix-"))
  dirs.push(dir)
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi:\n  kind: "none"\nsecrets: []\n---\nMix fixture.\n`,
  )
  const t = "{$sourceDescriptions.target.url}"
  writeFileSync(
    join(dir, "shop.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: "Shop", version: "1"}
sourceDescriptions:
  - {name: "target", url: "./openapi.yaml", type: "openapi"}
workflows:
  - workflowId: "checkout"
    summary: "Cart and pay"
    steps:
      - {stepId: "cart", operationPath: "${t}#/paths/~1cart/get", successCriteria: [{condition: "$statusCode == 200"}]}
      - {stepId: "pay", operationPath: "${t}#/paths/~1pay/get", successCriteria: [{condition: "$statusCode == 200"}]}
      - {stepId: "done", operationPath: "${t}#/paths/~1done/get", successCriteria: [{condition: "$statusCode == 200"}]}
  - workflowId: "browse"
    summary: "Open home"
    steps:
      - {stepId: "home", operationPath: "${t}#/paths/~1/get", successCriteria: [{condition: "$statusCode == 200"}]}
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  model: {kind: open, nominalRate: 5}
  mix: {checkout: 3, browse: 7}
  objective: {kind: none}
  units:
    checkout: {one: "order", many: "orders"}
    browse: {one: "visit", many: "visits"}
  correlation: {loadRunIdHeader: "x-capacitylab-load-run-id", profile: "capacitylab_target_telemetry", traceContext: "w3c"}
`,
  )
  return dir
}

const compile = (dir: string, options: CompileSpecOptions) => {
  const folder = readLoadFolder(dir)
  if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
  const compiled = compileExecutionSpec(folder.success, options)
  if (Result.isFailure(compiled)) throw new Error(compiled.failure)
  return compiled.success
}

for (const [name, dir, extra] of [
  ["a 3:7 mix of a 3-step and a 1-step workflow", () => mixFolder(), {}],
  [
    "setup, teardown and a background workflow",
    () => {
      const d = rolesFolder()
      dirs.push(d)
      return d
    },
    {},
  ],
  ["an explicit --max-vus", () => mixFolder(), { maxVUs: 300 }],
] as const) {
  test(`server rescale equals compiling at the rate: ${name}`, () => {
    const folder = dir()
    const options: CompileSpecOptions = {
      target: "https://shop.example.com",
      durationSeconds: 1200,
      stopWhen: { kind: "conditions", condition: { bounds: [], errorRatio: 0.05 } },
      ...extra,
    }
    const template = compile(folder, { ...options, rps: 10 })
    const mix = Object.fromEntries(template.workflows.map((workflow) => [workflow.id, workflow.weight]))
    for (const rate of [0.7, 3.2, 14, 63.5, 400]) {
      const direct = compile(folder, { ...options, rps: rate })
      expect(rescaleConstantPlan(template.plan, rate, mix, extra.maxVUs)).toEqual(direct.plan)
    }
  })
}

test("the CLI price of a 3-step workflow at 300 it/s sizes the machine as the service does: 900 requests/s, 2x", () => {
  const dir = mixFolder()
  const arazzo = join(dir, "shop.arazzo.yaml")
  writeFileSync(
    arazzo,
    readFileSync(arazzo, "utf8")
      .replace("mix: {checkout: 3, browse: 7}", "mix: {checkout: 1}")
      .replace(/  - workflowId: "browse"[\s\S]*?(?=x-capacitylab-load:)/u, "")
      .replace(/    browse: \{one: "visit", many: "visits"\}\n/u, ""),
  )
  const folder = readLoadFolder(dir)
  if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
  const profile = { name: "peak", rps: 300, durationSeconds: 600 }
  const plan = compile(dir, { target: "https://shop.example.com", ...profile }).plan
  // Worker: selectGeneratorGuest = engineCpus(engineLoadOf(plan).load), price = minutes × cpus.
  const serviceCpus = engineCpus(engineLoadOf(plan).load)
  expect(serviceCpus).toBe(2)
  const engine = profileEngineOf(folder.success, profile)
  expect(engine?.load.requestRate).toBe(900)
  expect(profileCredits(profile, 5, 0, 0, [1], engine)).toBe(10 * serviceCpus)
  // Without the compiled plan the estimate counts one request per iteration: 300 requests/s, 1x.
  expect(profileCredits(profile, 5)).toBe(10)
})
