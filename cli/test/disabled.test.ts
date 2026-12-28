// Выключенные части сценария (`disabled`, `minCli`) и прогон выбранных workflow (`--workflow`).
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { partialTag, selectWorkflows, type ExplicitLoad } from "../select-workflows.js"
import { compileExecutionSpec, type CompileSpecOptions } from "../spec.js"
import { DISABLED_MIN_CLI } from "../arazzo/disabled.js"
import { TAG_PATTERN } from "../../shared/run-limits.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const OFF = (reason: string) => `, x-capacitylab-load: {disabled: "${reason}"}`
const step = (id: string, extra = "") =>
  `      - {stepId: ${id}, operationPath: "{$sourceDescriptions.shop.url}#/paths/~1${id}/get", successCriteria: [{condition: "$statusCode == 200"}]${extra}}`
const checkout = (pay: string, receipt: string) =>
  [
    step("cart"),
    ...(pay === "gone" ? [] : [step("pay", `, outputs: {id: "$response.body#/id"}${pay}`)]),
    ...(receipt === "gone"
      ? []
      : [step("receipt", `, parameters: [{name: id, in: query, value: "$steps.pay.outputs.id"}]${receipt}`)]),
  ].join("\n")

type Parts = Readonly<{
  minCli?: string | undefined
  steps?: string
  secrets?: string
  inputs?: string
  model?: string
  mix?: string
  admin?: string
  load?: string
  units?: string
}>
function read(parts: Parts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-disabled-"))
  dirs.push(dir)
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi: {kind: "none"}\nsecrets: [${parts.secrets ?? ""}]\n${parts.minCli === undefined ? "" : `minCli: "${parts.minCli}"\n`}---\nx\n`,
  )
  writeFileSync(
    join(dir, "shop.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: shop, version: "1"}
sourceDescriptions: [{name: shop, url: ./a.yaml, type: openapi}]
workflows:
  - workflowId: browse
    summary: browse
    steps:
${step("home")}
  - workflowId: buy
    summary: buy
${parts.inputs ?? ""}
    steps:
${parts.steps ?? checkout("", "")}
  - workflowId: admin
    summary: admin
${parts.admin ?? ""}
    steps:
${step("panel")}
x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model: ${parts.model ?? "{kind: open, nominalRate: 100}"}
  mix: ${parts.mix ?? "{browse: 70, buy: 20, admin: 10}"}
  objective: {kind: none}
  units: ${parts.units ?? "{browse: {one: visit, many: visits}, buy: {one: order, many: orders}, admin: {one: call, many: calls}}"}
  correlation: {loadRunIdHeader: x-capacitylab-load-run-id, profile: capacitylab_target_telemetry, traceContext: w3c}
${parts.load ?? ""}
`,
  )
  return readLoadFolder(dir)
}
const refusal = (parts: Parts) => {
  const folder = read(parts)
  return Result.isFailure(folder) ? formatLoadFolderRefusal(folder.failure) : "accepted"
}
const minCli = DISABLED_MIN_CLI

describe("disabled", () => {
  test("без minCli и с будущим minCli — отказ", () => {
    expect(refusal({ steps: checkout(OFF("ждём карту"), "gone") })).toContain("min_cli_required")
    expect(refusal({ minCli: "0.38.1", steps: checkout(OFF("ждём карту"), "gone") })).toContain("min_cli_required")
    expect(refusal({ minCli: "99.0.0" })).toContain("needs capacitylab-load 99.0.0 or newer")
  })

  test("включённый шаг читает выход выключенного — ошибка с двумя местами", () => {
    const text = refusal({ minCli, steps: checkout(OFF("ждём карту"), "") })
    expect(text).toContain("/shop.arazzo.yaml/workflows/1/steps/2/parameters/0/value: disabled_output_used")
    expect(text).toContain("/workflows/1/steps/1")
  })

  test("план равен плану папки без этих шагов, кроме digest", () => {
    const plan = (parts: Parts) => {
      const folder = Result.getOrThrow(read(parts))
      const { loadPlanDigest, ...rest } = Result.getOrThrow(
        compileExecutionSpec(folder, { target: "https://shop.example.com" }),
      ).plan
      return { digest: loadPlanDigest, text: JSON.stringify(rest), disabled: folder.disabled }
    }
    const off = plan({ minCli, steps: checkout(OFF("ждём карту"), OFF("нужен pay")) })
    const gone = plan({ steps: checkout("gone", "gone") })
    expect(off.text).toBe(gone.text)
    expect(off.disabled).toEqual([
      { workflow: "buy", step: "pay", reason: "ждём карту" },
      { workflow: "buy", step: "receipt", reason: "нужен pay" },
    ])
    // minCli в digest не входит.
    expect(plan({ minCli }).digest).toBe(plan({}).digest)
  })

  test("шаг внутри блока: план без него тот же, ссылка на него и пустой блок — ошибки", () => {
    const block = (...inner: readonly string[]) =>
      [step("cart"), "      - stepId: group", "        x-capacitylab-load:", "          repeat: 2", "          steps:"]
        .concat(inner.map((line) => `      ${line}`))
        .join("\n")
    const plan = (parts: Parts) =>
      JSON.stringify(
        Result.getOrThrow(compileExecutionSpec(Result.getOrThrow(read(parts)), { target: "https://shop.example.com" }))
          .plan.workflows,
      )
    const pay = step("pay", `, outputs: {id: "$response.body#/id"}${OFF("ждём карту")}`)
    expect(plan({ minCli, steps: block(pay, step("log")) })).toBe(plan({ steps: block(step("log")) }))
    expect(Result.getOrThrow(read({ minCli, steps: block(pay, step("log")) })).disabled).toEqual([
      { workflow: "buy", step: "pay", reason: "ждём карту" },
    ])
    const reader = step("log", `, parameters: [{name: id, in: query, value: "$steps.pay.outputs.id"}]`)
    const text = refusal({ minCli, steps: block(pay, reader) })
    expect(text).toContain("/steps/1/x-capacitylab-load/steps/1/parameters/0/value: disabled_output_used")
    expect(text).toContain("/steps/1/x-capacitylab-load/steps/0")
    expect(refusal({ minCli, steps: block(pay) })).toContain("disable the block itself")
  })

  test("секрет выключенного шага не нужен прогону", () => {
    const secret = (extra: string) => ({
      minCli,
      secrets: "PAY_TOKEN",
      inputs: "    inputs: {type: object, properties: {token: {type: string}}}",
      load: "  secrets: [PAY_TOKEN]\n  inputs: {buy: {token: {kind: secret, name: PAY_TOKEN}}}",
      steps: checkout(
        `, parameters: [{name: authorization, in: header, value: "Bearer {$inputs.token}"}]${extra}`,
        "gone",
      ),
    })
    expect(Result.getOrThrow(read(secret(""))).secretNames).toEqual(["PAY_TOKEN"])
    const off = Result.getOrThrow(read(secret(OFF("ждём карту"))))
    expect(off.secretNames).toEqual([])
    expect(off.workload.businessOperations[1]!.inputs).toEqual({})
  })

  test("выключенный workflow уходит из смеси; названный setup — ошибка; всё выключено — ошибка", () => {
    const admin = `    x-capacitylab-load: {disabled: "нет стенда"}`
    const folder = Result.getOrThrow(read({ minCli, admin }))
    expect(Object.entries(folder.workload.mix)).toEqual([
      ["browse", 70],
      ["buy", 20],
    ])
    expect(refusal({ minCli, admin, mix: "{browse: 70, buy: 20}", load: "  setup: admin" })).toContain("disabled_setup")
    expect(refusal({ minCli, admin, mix: "{admin: 1}" })).toContain("disabled_everything")
    expect(refusal({ minCli, steps: [step("cart", OFF("а")), step("pay", OFF("б"))].join("\n") })).toContain(
      "disabled_everything",
    )
  })

  test("форма выключенного проверяется, указатели — по исходному документу", () => {
    expect(refusal({ minCli, steps: checkout(`${OFF("а")}, onSuccess: 5`, "gone") })).toContain(
      "/workflows/1/steps/1/onSuccess",
    )
    expect(refusal({ minCli, steps: checkout(`, x-capacitylab-load: {disabled: ""}`, "gone") })).toContain(
      "/workflows/1/steps/1/x-capacitylab-load/disabled",
    )
    const broken = [
      step("cart", OFF("а")),
      step("pay", `, parameters: [{name: a, in: query, value: "$steps.nope.outputs.x"}]`),
    ]
    expect(refusal({ minCli, steps: broken.join("\n") })).toContain("/workflows/1/steps/1/parameters/0")
  })
})

describe("--workflow", () => {
  const target = "https://shop.example.com"
  const part = (parts: Parts, names: string[], options: CompileSpecOptions = {}, explicit: ExplicitLoad = {}) => {
    const selected = Result.getOrThrow(
      selectWorkflows(Result.getOrThrow(read(parts)), { target, ...options }, names, explicit),
    )
    return { ...selected, compiled: Result.getOrThrow(compileExecutionSpec(selected.folder, selected.options)) }
  }

  test("частота выбранного — как в полном прогоне; явная --rps — целиком", () => {
    const { compiled, tag } = part({}, ["buy"])
    expect(tag).toBe("partial:buy")
    expect(compiled.workflows.map(({ id, peakRps }) => [id, peakRps])).toEqual([["buy", 20]])
    expect(compiled.plan.operations.map(({ id }) => id)).toEqual(["cart", "pay", "receipt"])
    const explicit = part({}, ["buy", "admin"], { rps: 90 }, { rps: 90 })
    expect(explicit.compiled.workflows.map(({ id, peakRps }) => [id, peakRps])).toEqual([
      ["buy", 60],
      ["admin", 30],
    ])
  })

  test("в плане части нет чужих workflow и внутри программы блоков", () => {
    const steps = `      - stepId: twice
        x-capacitylab-load:
          repeat: 2
          steps:
${step("cart").replace(/^/gmu, "        ")}`
    const { compiled } = part({ steps }, ["buy"])
    const programs = compiled.plan.workflows.map(({ program }) => Object.keys(program.program?.workflows ?? {}))
    expect(programs).toEqual([["buy"]])
  })

  test("закрытая модель: доля пользователей, не меньше одного на workflow", () => {
    const model = "{kind: closed, users: 5, maxRate: 10}"
    const { compiled } = part({ model }, ["buy", "admin"])
    expect(compiled.closed).toMatchObject({ users: 2, maxRate: 3 })
    expect(part({ model }, ["admin"]).compiled.closed).toMatchObject({ users: 1, maxRate: 1 })
  })

  test("незнакомое имя подсказывает близкое; свой digest у части", () => {
    const folder = Result.getOrThrow(read())
    const typo = selectWorkflows(folder, { target }, ["byu"], {})
    expect(Result.isFailure(typo) && typo.failure).toContain('did you mean "buy"')
    expect(part({}, ["buy"]).folder.digest).not.toBe(folder.digest)
    expect(part({}, ["buy"]).folder.digest).toBe(part({}, ["buy"]).folder.digest)
    expect(selectWorkflows(folder, { target }, ["buy", "browse", "admin"], {})).toEqual(
      Result.succeed({ folder, options: { target } }),
    )
  })

  test("метка длинного набора остаётся допустимой", () => {
    const tag = partialTag(Array.from({ length: 20 }, (_, index) => `workflow-${index}`))
    expect(tag).toMatch(/^partial:20-[0-9a-f]{16}$/u)
    expect(TAG_PATTERN.test(tag)).toBe(true)
  })
})
