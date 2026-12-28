// Исполнитель выбирается для каждого workflow (#731): документ с одним структурным workflow не отнимает у остальных
// список шагов, а структурный умеет WebSocket, голос, настройки клиента, setup, teardown и фон.
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { engineDrainS, iterationBoundsOf, mediaMembersOf, workflowPauseSecondsOf } from "../../shared/engine-load.js"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const at = (path: string, method = "get") =>
  `operationPath: "{$sourceDescriptions.target.url}#/paths/~1${path}/${method}"`
const OK = `successCriteria: [{condition: "$statusCode == 200"}]`
const plain = (id: string) => `  - workflowId: ${id}
    summary: ${id}
    steps:
      - stepId: open_${id}
        ${at(id)}
        ${OK}
`
/** Шаг `check` повторяется, пока ответ не готов: переход назад до пяти раз. */
const polling = (id: string, first = "") => `  - workflowId: ${id}
    summary: ${id}
    steps:
${first}      - stepId: check
        ${at("status")}
        ${OK}
        outputs: {state: "$response.body#/state"}
        onSuccess:
          - {name: again, type: goto, stepId: check, criteria: [{condition: "$response.body#/state == 'wait'"}]}
`

function folder(workflows: string, load: string, mix = "{flow: 1}"): string {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-executor-"))
  dirs.push(dir)
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi: {kind: "none"}\nsecrets: []\n---\nTest.\n`,
  )
  writeFileSync(
    join(dir, "shop.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: shop, version: "1"}
sourceDescriptions: [{name: target, url: "https://shop.example.com", type: openapi}]
workflows:
${workflows}x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  model: {kind: open, nominalRate: 5}
  mix: ${mix}
  objective: {kind: none}
  units: {${Object.keys(Bun.YAML.parse(mix) as object)
    .map((id) => `${id}: {one: run, many: runs}`)
    .join(", ")}}
${load}  correlation: {profile: capacitylab_target_telemetry, traceContext: w3c, loadRunIdHeader: x-capacitylab-load-run-id}
`,
  )
  return dir
}

function planOf(dir: string) {
  const parsed = readLoadFolder(dir)
  if (Result.isFailure(parsed)) throw new Error(formatLoadFolderRefusal(parsed.failure))
  const compiled = compileExecutionSpec(parsed.success, { target: "https://shop.example.com" })
  if (Result.isFailure(compiled)) throw new Error(JSON.stringify(compiled.failure))
  return compiled.success.plan
}

function refusal(dir: string): string {
  const parsed = readLoadFolder(dir)
  if (Result.isSuccess(parsed)) throw new Error("the document was accepted")
  return formatLoadFolderRefusal(parsed.failure)
}

describe("workflow executor", () => {
  test("a structured workflow leaves the others as ordinary step lists", () => {
    const plan = planOf(folder(plain("browse") + polling("flow"), "", "{flow: 1, browse: 3}"))
    const program = (id: string) => plan.workflows.find((workflow) => workflow.id === id)!.program
    expect(program("browse").program).toBeUndefined()
    expect(program("browse").steps.map((step) => String(step.stepId))).toEqual(["open_browse"])
    expect(Object.keys(program("flow").program!.workflows)).toEqual(["flow"])
  })

  test("a workflow a structured one calls runs in the same interpreter", () => {
    const flow = polling("flow", "      - stepId: enter\n        workflowId: browse\n        successCriteria: []\n")
    const plan = planOf(folder(plain("browse") + plain("list") + flow, "", "{flow: 1, browse: 1, list: 1}"))
    const structured = plan.workflows.filter((workflow) => workflow.program.program !== undefined)
    expect(structured.map((workflow) => workflow.id).sort()).toEqual(["browse", "flow"])
  })

  test("a refusal in an ordinary workflow beside a structured one points at its own place", () => {
    const broken = plain("browse").replace(
      "        successCriteria",
      "        outputs: {'bad name': x}\n        successCriteria",
    )
    expect(refusal(folder(plain("list") + broken + polling("flow"), "", "{flow: 1, list: 1, browse: 1}"))).toContain(
      "/workflows/1/steps/0",
    )
  })

  test("a structured workflow opens a WebSocket: every visit holds a session", () => {
    const socket = `      - stepId: live
        ${at("ws")}
        x-capacitylab-websocket: {messages: [{hold: 10s}]}
        successCriteria: [{condition: "$statusCode == 101"}]
        onSuccess:
          - {name: again, type: goto, stepId: live, criteria: [{condition: "$statusCode == 101"}]}
`
    const plan = planOf(
      folder(polling("flow", socket), "  execution: {steps: {flow: {live: {maxVisits: 3}}}, limits: {}}\n"),
    )
    const live = plan.workflows[0]!.program.steps.find((step) => step.websocket !== undefined)!
    expect(live.maxExecutions).toBe(3)
    expect(iterationBoundsOf(plan.workflows[0]!).held).toBe(30)
  })

  test("client pauses and retries apply to structured steps and count once per visit", () => {
    const first = `      - stepId: enter
        ${at("enter")}
        ${OK}
`
    const plan = planOf(
      folder(
        polling("flow", first),
        `  client: {pause: {after: 1s-2s}, retry: {maxAttempts: 3, delay: 100ms}}
  execution: {steps: {flow: {check: {maxVisits: 4, beforeSeconds: 1}}}, limits: {}}
`,
      ),
    )
    for (const step of plan.workflows[0]!.program.steps)
      expect(step.client).toMatchObject({ pause: { afterMaxMs: 2000 }, retry: { maxAttempts: 3 } })
    // Один заход enter и четыре захода check по 2 с да beforeSeconds.
    expect(workflowPauseSecondsOf(plan.workflows[0]!)).toBe(11)
    expect(engineDrainS(plan)).toBeGreaterThanOrEqual(11)
  })

  test("a structured workflow makes a voice call", () => {
    const call = `      - stepId: call
        ${at("call", "post")}
        requestBody: {contentType: application/json, payload: {channel: web}}
        ${OK}
        x-capacitylab-voice:
          livekit: {token: "$response.body#/token", url: "wss://media.example.com", host: media.example.com}
          turns: [{say: tone}, {listen: {timeout: 5s, silence: 500ms}}]
`
    const [workflow] = planOf(folder(polling("flow", call), "")).workflows
    expect(workflow!.program.steps.some((step) => step.voice !== undefined)).toBe(true)
    expect(iterationBoundsOf(workflow!).held).toBeGreaterThan(5)
  })

  test("setup, teardown and background may be structured; setup hands over its outputs", () => {
    const load = `  setup: seed
  teardown: cleanup
  background: {refresh: {rate: 0.2}}
  inputs: {browse: {state: {kind: setup, from: "$steps.check.outputs.state"}}}
`
    const browse = plain("browse")
      .replace("    steps:", "    inputs: {type: object, properties: {state: {type: string}}}\n    steps:")
      .replace(
        "        successCriteria",
        `        parameters: [{name: state, in: query, value: "$inputs.state"}]\n        successCriteria`,
      )
    const document = browse + polling("seed") + polling("cleanup") + polling("refresh")
    const plan = planOf(folder(document, load, "{browse: 1}"))
    expect(plan.setup?.program.program?.entry).toBe("seed")
    expect(plan.teardown?.program.program?.entry).toBe("cleanup")
    expect(plan.workflows.find((workflow) => workflow.role === "background")?.program.program?.entry).toBe("refresh")
    expect(plan.workflows.find((workflow) => workflow.id === "browse")?.program.program).toBeUndefined()
    expect(refusal(folder(document, load.replace("outputs.state", "outputs.other"), "{browse: 1}"))).toContain(
      "is not an output the setup workflow",
    )
  })

  test("sessions stay out of setup, also in a workflow it calls", () => {
    const socket = `  - workflowId: live
    summary: live
    steps:
      - stepId: ws
        ${at("ws")}
        x-capacitylab-websocket: {messages: [{hold: 1s}]}
        successCriteria: [{condition: "$statusCode == 101"}]
`
    const seed = polling("seed", "      - {stepId: enter, workflowId: live, successCriteria: []}\n")
    expect(refusal(folder(plain("browse") + seed + socket, "  setup: seed\n", "{browse: 1}"))).toContain(
      "setup, teardown and background workflows cannot open a WebSocket",
    )
  })

  test("a room works beside a structured workflow and is refused with control flow", () => {
    const rooms = "  rooms: {browse: {size: 2}}\n"
    const plan = planOf(folder(plain("browse") + polling("flow"), rooms, "{browse: 1, flow: 1}"))
    expect(plan.workflows.find((workflow) => workflow.id === "browse")?.room).toEqual({ size: 2 })
    expect(refusal(folder(polling("flow"), "  rooms: {flow: {size: 2}}\n"))).toContain("cannot be a room yet")
  })

  const socket = (extra = "", messages = "[{hold: 10s}]") => `      - stepId: live
        ${at("ws")}
        x-capacitylab-websocket: {messages: ${messages}}
        successCriteria: [{condition: "$statusCode == 101"}]
${extra}`
  const again = `        onSuccess:
          - {name: again, type: goto, stepId: live, criteria: [{condition: "$statusCode == 101"}]}
`
  const tuned = (steps: string, limits = "{}") => `  execution: {steps: {flow: ${steps}}, limits: ${limits}}\n`

  test("a named WebSocket move of a structured step is one step of the plan", () => {
    const named = `[{send: {a: 1}, name: hello, reply: {contains: hi}, timeout: 5s}]`
    expect(planOf(folder(polling("flow", socket("", named)), "")).workflows).toHaveLength(1)
  })

  test("a structured pause beside a session counts on every visit, up to the workflow deadline", () => {
    const load = (after: number) => tuned(`{live: {maxVisits: 3, afterSeconds: ${after}}}`)
    const flow = polling("flow", socket(again))
    expect(workflowPauseSecondsOf(planOf(folder(flow, load(60))).workflows[0]!)).toBe(180)
    expect(workflowPauseSecondsOf(planOf(folder(flow, load(200))).workflows[0]!)).toBe(300)
  })

  test("a polling loop drains no longer than its deadline", () => {
    const load = "  client: {pause: {after: 5s}, retry: {maxAttempts: 3}}\n"
    expect(engineDrainS(planOf(folder(polling("flow"), load)))).toBeLessThanOrEqual(300)
  })

  test("a session held past the workflow deadline is refused", () => {
    const flow = polling("flow", socket("", "[{hold: 6m}]"))
    const refused = refusal(folder(flow, ""))
    expect(refused).toContain("/workflows/0/steps/0")
    expect(refused).toContain("raise execution.limits maxDurationSeconds")
    const raised = tuned("{}", "{flow: {maxDurationSeconds: 600}}")
    expect(planOf(folder(flow, raised)).workflows).toHaveLength(1)
    // Соседний корень эту сессию не ведёт, и его срок ни при чём.
    expect(planOf(folder(flow + polling("other"), raised, "{flow: 1, other: 1}")).workflows).toHaveLength(2)
  })

  test("the waits of retryAfter beside a session are pauses", () => {
    const retry = `      - stepId: after
        ${at("after")}
        ${OK}
        onFailure: [{name: later, type: retry, retryAfter: 30, retryLimit: 9}]
`
    expect(workflowPauseSecondsOf(planOf(folder(polling("flow", socket() + retry), "")).workflows[0]!)).toBe(270)
  })

  const call = (id: string, extra = "") => `      - stepId: ${id}
        ${at(id, "post")}
        requestBody: {contentType: application/json, payload: {channel: web}}
        ${OK}
        x-capacitylab-voice:
          livekit: {token: "$steps.${id}.outputs.token", url: "wss://media.example.com", host: media.example.com}
          turns: [{hold: 20s}]
        outputs: {token: "$response.body#/token"}
${extra}`

  test("a voice step may read its own output", () => {
    expect(planOf(folder(polling("flow", call("call")), "")).workflows).toHaveLength(1)
  })

  test("parallel calls of one iteration are all counted", () => {
    const members = (extra: string) =>
      mediaMembersOf(planOf(folder(polling("flow", call("one", extra) + call("two", extra)), "")))
    // 5 итераций в секунду по 40 с звонков; цепочкой в игре не больше 150 звонков — по одному на итерацию плана.
    expect(members("")).toBe(150)
    expect(members("        dependsOn: []\n")).toBe(200)
  })

  const state = "{type: object, properties: {state: {type: string}}}"
  const reader = (id: string) => plain(id).replace("    steps:", `    inputs: ${state}\n    steps:`)
  const calls = (id: string) => `      - stepId: enter\n        workflowId: ${id}\n        successCriteria: []\n`

  test("a setup input of a called workflow is checked like a root's", () => {
    const load = (from: string) =>
      `  setup: seed\n  inputs: {lib: {state: {kind: setup, from: "$steps.check.outputs.${from}"}}}\n`
    const flow = polling("flow", calls("lib"))
    expect(refusal(folder(flow + reader("lib") + polling("seed"), load("nope")))).toContain(
      "is not an output the setup workflow",
    )
    expect(refusal(folder(flow + reader("lib") + polling("seed", calls("lib")), load("state")))).toContain(
      "cannot read its own outputs",
    )
    expect(planOf(folder(flow + reader("lib") + polling("seed"), load("state"))).setup).toBeDefined()
  })

  test("an unknown setup does not shift the places of other refusals", () => {
    const broken = polling("cleanup").replace("outputs: {", "outputs: {'bad name': x, ")
    expect(refusal(folder(polling("flow") + broken, "  setup: nope\n  teardown: cleanup\n"))).toContain(
      "/workflows/1/steps/0",
    )
  })
})
