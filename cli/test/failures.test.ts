// `capture`: настройка в плане, файл образцов провалов и краткий вид.
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { failuresView } from "../debug-view.js"
import { resolveLoadSettings } from "../arazzo/load-settings.js"
import { describeFailures } from "../next-step.js"
import { renderFailures } from "../../shared/analysis/report.js"
import type { Summary } from "../../shared/analysis/summary.js"
import { errorTextLines } from "../../shared/analysis/texts.js"
import { initLoadFolder } from "../init.js"
import { writeFakeEngine } from "./fake-engine.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const request = (step: string, reason: string, more: object = {}) =>
  JSON.stringify({
    type: "request",
    seq: 1,
    t_ms: 1234,
    iter: 7,
    workflow: "checkout",
    stage: "peak",
    step,
    reason,
    method: "POST",
    url: `https://api.example.com/${step}`,
    status: 503,
    timing: { total: 30.6 },
    outcome: "failed",
    ...more,
  })
const SAMPLES = [
  JSON.stringify({ type: "journal", seq: 0, t_ms: 0, schema: "capacitylab.failure-samples/1" }),
  request("pay", "503", { received: { headers: [], body: { bytes: 12, text: "gateway\u001b[2J" } } }),
  request("list", "timeout", { status: undefined, error: { kind: "timeout", detail: "no answer in 5s" } }),
  JSON.stringify({
    type: "end",
    seq: 3,
    t_ms: 9000,
    dropped: 2,
    failures: [
      { workflow: "checkout", step: "pay", reason: "503", count: 214, captured: 1, per_step: 5 },
      { workflow: "checkout", step: "list", reason: "timeout", count: 1, captured: 1, per_step: 5 },
    ],
  }),
  "",
].join("\n")

const settings = (root: object, workflow: object, step: object) =>
  resolveLoadSettings({
    "x-capacitylab-load": root,
    workflows: [
      { workflowId: "w", "x-capacitylab-load": workflow, steps: [{ stepId: "s", "x-capacitylab-load": step }] },
    ],
  })

describe("errorText", () => {
  const plan = (root: object, step: object) => settings(root, {}, step).step(0, 0, "shop")
  test("a pointer, graphql or off; the nearest level decides", () => {
    expect(plan({ errorText: "/error/message", errorValues: false }, {})).toEqual({
      errorText: "/error/message",
      errorValues: false,
    })
    expect(plan({ errorText: "/error" }, { errorText: "graphql" })).toEqual({ errorText: "/errors/0/message" })
    expect(plan({ errorText: "/error" }, { errorText: "off" })).toEqual({})
    for (const wrong of ["error.message", "", "/a~b", 7])
      expect(settings({ errorText: wrong }, {}, {}).issues).not.toEqual([])
  })
  test("the terminal, the report and the Markdown show the texts without control characters", () => {
    const step = {
      operation: "pay",
      method: "POST",
      path: "/pay",
      requests: 900,
      failed: 412,
      reasons: { "500": 412 },
      texts: [{ reason: "500", text: "Lock \u009b2J<b> for order *", count: 398 }],
      texts_other: 14,
    }
    expect(errorTextLines(step)).toEqual(["“Lock  2J<b> for order *” ×398 (500)", "other texts ×14"])
    const summary = { failures: [step], failed_rate: 0.4, stages: [] } as unknown as Summary
    expect(describeFailures(summary)).toContain("\n    “Lock  2J<b> for order *” ×398 (500)\n    other texts ×14")
    const html = renderFailures(summary, undefined)
    expect(renderFailures(summary, undefined, false)).not.toContain("for order")
    expect(html).toContain("&#60;b&#62; for order *” ×398 (500)")
  })
})

describe("capture", () => {
  test("the nearest level decides, and off keeps the plan as it was", () => {
    const on = { capture: { on: "failure" } }
    expect(settings(on, {}, {}).step(0, 0, "shop")).toEqual({ capture: { perStep: 5, maxBytes: 16_384 } })
    expect(settings(on, { capture: { on: "failure", perStep: 2, maxBytes: 0 } }, {}).step(0, 0, "shop")).toEqual({
      capture: { perStep: 2, maxBytes: 0 },
    })
    expect(settings(on, {}, { capture: "off" }).step(0, 0, "shop")).toEqual({})
    expect(settings({}, {}, {}).step(0, 0, "shop")).toEqual({})
    expect(settings({ capture: { on: "failure", perStep: 21 } }, {}, {}).issues).not.toEqual([])
    expect(settings({ capture: { on: "always" } }, {}, {}).issues).not.toEqual([])
  })

  test("the view groups the requests by cause, and --step leaves one step", () => {
    expect(failuresView(SAMPLES)).toEqual([
      "checkout / pay: 503 — 214 failed, 1 captured",
      "  +1.2 s  peak  POST https://api.example.com/pay  503  31 ms",
      "      received gateway [2J",
      "checkout / list: timeout — 1 failed, 1 captured",
      "  +1.2 s  peak  POST https://api.example.com/list  no answer  31 ms  timeout: no answer in 5s",
      "2 more did not fit: a run keeps 200 requests and 4 MiB",
    ])
    expect(failuresView(SAMPLES, "list")).toHaveLength(3)
  })

  test("an offline run names the file next to its summary; --failures without capture is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "capacitylab-failures-"))
    dirs.push(dir)
    initLoadFolder(join(dir, "LOAD"), { application: "shop.example.com" })
    const engine = writeFakeEngine(dir, "complete", {}, { capabilities: ["debug.failed-samples"], failures: SAMPLES })
    const run = (...args: string[]) => {
      const entry = new URL("../enterprise-cli.ts", import.meta.url).pathname
      const { exitCode, stdout, stderr } = Bun.spawnSync(
        ["bun", entry, "run", "LOAD", "--target", "https://10.0.0.5:8443", ...args],
        { cwd: dir, env: { PATH: process.env["PATH"] ?? "", CAPACITYLAB_ENGINE_BIN: engine } },
      )
      return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() }
    }
    const refused = run("--failures", "own.jsonl")
    expect(refused.exitCode).toBe(2)
    expect(refused.stderr).toContain("--failures needs a step with `capture`")

    const path = join(dir, "LOAD", "scenario.arazzo.yaml")
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace(
        "\nx-capacitylab-load:\n",
        "\nx-capacitylab-load:\n  capture: {on: failure}\n",
      ),
    )
    const { exitCode, stdout, stderr } = run("--summary", "sum.json")
    expect(stderr).not.toContain("unsupported")
    expect(exitCode).toBe(0)
    expect(stdout).toContain("checkout / pay: 503 — 214 failed, 1 captured\n")
    expect(stdout).toContain("Failed requests: sum.json.failures.jsonl")
    expect(readFileSync(join(dir, "sum.json.failures.jsonl"), "utf8")).toBe(SAMPLES)
    const { plan } = JSON.parse(readFileSync(join(dir, "capture.json"), "utf8"))
    expect(plan.requires).toContain("debug.failed-samples")
    expect(JSON.stringify(plan)).toContain('"capture":{"perStep":5,"maxBytes":16384}')
  })
})
