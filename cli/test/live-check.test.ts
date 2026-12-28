// `check --live`: какой план допускается, таблица из журнала, коды и откуда берётся движок.
import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { engineFile } from "../engine-file.js"
import { readLoadFolder } from "../folder.js"
import { initLoadFolder } from "../init.js"
import { livePass, liveRefusal, probeEnding, probeLines, probeOf, stepPointers } from "../live-check.js"
import { limitReached } from "../live-limit.js"
import { compileExecutionSpec } from "../spec.js"
import { writeFakeEngine } from "./fake-engine.js"
import { block, flowPlan, removeFlowFolders, request } from "./flow-folder.js"

const dirs: string[] = []
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-live-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  removeFlowFolders()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const compiled = (target = "http://localhost:3000") => {
  const dir = join(folder(), "LOAD")
  Result.getOrThrow(initLoadFolder(dir, {}))
  const read = Result.getOrThrow(readLoadFolder(dir))
  const { plan } = Result.getOrThrow(compileExecutionSpec(read, { target, smoke: true, debug: "headers" }))
  return { dir, read, plan }
}
const lines = (...records: readonly object[]) => records.map((record) => JSON.stringify(record)).join("\n")
const RAN = { signalled: false, engineFailed: false, timedOut: false }

test("only one pass, and http only inside the own network", () => {
  const { plan } = compiled()
  expect(liveRefusal(plan)).toBeUndefined()
  const [workflow, ...rest] = plan.workflows
  const open = { ...workflow!, arrivals: { kind: "open" as const } }
  expect(liveRefusal({ ...plan, workflows: [open, ...rest] })).toContain("runs every workflow once")
  const { debug: _debug, ...plain } = plan
  expect(liveRefusal(plain)).toContain("runs every workflow once")
  const to = (target: string) => liveRefusal({ ...plan, targets: { target } })
  for (const host of ["10.1.2.3", "192.168.0.7:8080", "172.20.0.2", "[::1]:3000", "api", "shop.internal"])
    expect(to(`http://${host}`)).toBeUndefined()
  for (const host of ["example.com", "172.40.0.1", "8.8.8.8", "[2001:db8::1]"])
    expect(to(`http://${host}`)).toContain("private addresses")
  expect(to("https://example.com")).toBeUndefined()
})

test("the table: what failed, where it is written and what never ran", () => {
  const { dir, read, plan } = compiled()
  const { id, program } = plan.workflows[0]!
  const { stepId: step, operationId: operation } = program.steps[0]!
  const request = { type: "request", iter: 1, step, operation, call: 1, method: "GET", timing: { total: 41.4 } }
  const pointers = stepPointers(dir, read.manifest.arazzo)
  const table = (journal: string) => probeOf(plan, journal, pointers, read.arazzoPath)
  const start = { type: "iteration_start", iter: 1, workflow: id, role: "load" }
  const url = "http://localhost:3000/a?q=1"

  const good = table(
    lines(
      start,
      { ...request, url, status: 200, outcome: "ok", checks: [{ name: "fine", outcome: "passed" }] },
      { type: "step_end", iter: 1, step, outcome: "ok", outputs: { token: "\u001b[2J[redacted:5]" } },
      {
        ...{ type: "resources", iter: 1, step, requests: 30, failed: 1, bytes: 900, filtered: 0, over_limit: 2 },
        foreign: ["https://ads.test/a.js"],
      },
      { type: "iteration_end", iter: 1, outcome: "completed" },
    ),
  )
  expect(probeEnding(good, RAN)).toBe("passed")
  // Срок вышел: даже доделанный проход не успел за отведённое время.
  expect(probeEnding(good, { ...RAN, timedOut: true })).toBe("gate_failed")
  expect(probeLines(good)[0]).toMatch(/GET \/a\?q=1 {2}200 {2}41 ms {2}token=\[2J\[redacted:5\]$/u)

  expect(probeLines(good)[1]).toBe("1 check passed, 0 failed, 0 skipped")
  expect(probeLines(good)[2]).toContain(
    "30 requests, 1 failed, 900 bytes; 0 excluded, 2 over the limit; not requested, no target: https://ads.test/a.js",
  )

  const bad = table(
    lines(
      start,
      { ...request, url, status: 503, outcome: "failed", reason: "503", checks: [{ name: "fine", outcome: "failed" }] },
      { type: "step_end", iter: 1, step, outcome: "failed", reason: "503" },
      { type: "iteration_end", iter: 1, outcome: "failed", failed_step: step },
    ),
  )
  expect(probeEnding(bad, RAN)).toBe("gate_failed")
  expect(bad.checks).toMatchObject({ passed: 0, failed: 1 })
  expect(probeLines(bad).join("\n")).toMatch(/\.arazzo\.yaml#\/workflows\/0\/steps\/0: status — expected .*, got 503/u)

  const silent = table(
    lines(start, { ...request, url, outcome: "failed", error: { kind: "connect_refused", detail: "x" } }),
  )
  expect(probeEnding(silent, RAN)).toBe("target_down")
  expect(probeEnding(table(""), { ...RAN, engineFailed: true })).toBe("generator_failed")
  expect(table("").workflows.every(({ steps }) => steps.every(({ outcome }) => outcome === "not_run"))).toBe(true)
})

test("the engine gets the plan and its journal comes back; its folder does not stay", async () => {
  const { plan } = compiled()
  const dir = folder()
  const journal = lines({ type: "iteration_start", iter: 1, workflow: "x" })
  const engineBin = writeFakeEngine(dir, "complete", {}, { capabilities: plan.requires ?? [], journal })
  const pass = Result.getOrThrow(await livePass({ plan, secrets: {}, engineBin, certificates: {} }))
  expect(pass).toEqual({ journal, signalled: false, timedOut: false, error: undefined, limit: undefined })
  const { planPath } = JSON.parse(readFileSync(join(dir, "capture.json"), "utf8")) as { planPath: string }
  expect(existsSync(planPath)).toBe(false)
  const slow = writeFakeEngine(dir, "wait-for-sigterm", {}, { capabilities: plan.requires ?? [], journal })
  const late = Result.getOrThrow(
    await livePass({ plan, secrets: {}, engineBin: slow, certificates: {}, deadlineMs: 700 }),
  )
  expect(late.timedOut).toBe(true)
})

test("the engine's build: asked once, compared with its SHA-256, kept", async () => {
  const bytes = "engine"
  const file = {
    os: "linux",
    arch: "x64",
    url: "https://engine.test/x",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: 6,
  }
  const cache = folder()
  const choice = { path: undefined, cache, platform: { os: "linux", arch: "x64" }, confirm: () => true }
  const release = { version: "1.0.0", files: [file] }
  const real = globalThis.fetch
  let body = "tampered"
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    return new Response(body)
  }) as unknown as typeof fetch
  try {
    expect(await engineFile({ ...choice, release, confirm: () => false })).toMatchObject({ _tag: "Failure" })
    expect(calls).toBe(0)
    expect(Result.getOrThrow(Result.flip(await engineFile({ ...choice, release })))).toContain("SHA-256")
    expect(existsSync(join(cache, "1.0.0"))).toBe(false)
    body = bytes
    const path = Result.getOrThrow(await engineFile({ ...choice, release }))
    expect(readFileSync(path, "utf8")).toBe(bytes)
    expect(Result.getOrThrow(await engineFile({ ...choice, release, confirm: () => false }))).toBe(path)
    expect(calls).toBe(2)
    // Испорченный файл в кеше не запускается, а скачивается снова.
    writeFileSync(path, "broken")
    expect(Result.isFailure(await engineFile({ ...choice, release, confirm: () => false }))).toBe(true)
    expect(existsSync(path)).toBe(false)
  } finally {
    globalThis.fetch = real
  }
  expect(Result.isFailure(await engineFile({ ...choice, release, platform: { os: "darwin", arch: "arm64" } }))).toBe(
    true,
  )
})

test("a failed setup of a list is a failed setup, not a broken engine", () => {
  const others = [
    { workflowId: "prep", summary: "Prep", steps: [request("seed")] },
    { workflowId: "clean", summary: "Clean", steps: [request("wipe")] },
  ]
  const plan = flowPlan({ others, load: { setup: ["prep"], teardown: ["clean"] } })
  const call = { type: "request", call: 1, method: "GET", timing: { total: 1 } }
  const probe = probeOf(
    plan,
    lines(
      { type: "iteration_start", iter: 1, workflow: "prep", role: "setup" },
      { ...call, iter: 1, step: "seed", operation: "seed", url: "http://a/seed", status: 503, outcome: "failed" },
      { type: "iteration_end", iter: 1, outcome: "failed", failed_step: "seed" },
      { type: "iteration_start", iter: 2, workflow: "clean", role: "teardown" },
      { ...call, iter: 2, step: "wipe", operation: "wipe", url: "http://a/wipe", status: 200, outcome: "ok" },
      { type: "iteration_end", iter: 2, outcome: "completed" },
    ),
    new Map(),
    "shop.arazzo.yaml",
  )
  expect(probe.workflows.map(({ id, role, outcome }) => [id, role, outcome])).toEqual([
    ["prep", "setup", "failed"],
    ["buy", undefined, "not_run"],
    ["clean", "teardown", "completed"],
  ])
  expect(probeEnding(probe, { ...RAN, engineFailed: true })).toBe("setup_failed")
})

test("a loop stopped by maxVisits is named with its step and the field that allows more", () => {
  const back = { onFailure: [{ name: "again", type: "goto", stepId: "poll" }] }
  const steps = [request("poll"), request("check", back)]
  const looped = (code: string) => {
    const ran = Array.from({ length: 100 }, () => [
      { type: "step_end", iter: 1, step: "poll", outcome: "ok" },
      { type: "step_end", iter: 1, step: "check", outcome: "failed", action: { type: "goto", target: "poll" } },
    ]).flat()
    return lines({ type: "iteration_start", iter: 1, workflow: "buy", role: "load" }, ...ran, {
      type: "iteration_end",
      iter: 1,
      outcome: "failed",
      reason: code,
    })
  }
  // В блоке движок называет то же самое пределом запросов.
  for (const [code, plan] of [
    ["workflow_visits_exhausted", flowPlan({ steps })],
    ["workflow_requests_exhausted", flowPlan({ steps: [block("loop", steps)] })],
  ] as const) {
    const probe = probeOf(plan, looped(code), new Map([["buy/poll", "/workflows/0/steps/0"]]), "shop.arazzo.yaml")
    const said = probeLines(probe).join("\n")
    expect(said).toContain("shop.arazzo.yaml#/workflows/0/steps/0: workflow_visits_exhausted: step poll")
    expect(said).toContain("maxVisits (100)")
    expect(said).toContain("x-capacitylab-load.execution.steps.buy.poll.maxVisits")
    const { limits, ...program } = plan.workflows[0]!.program.program!
    const cut = {
      ...plan.workflows[0]!,
      program: { ...plan.workflows[0]!.program, program: { ...program, limits: { ...limits, maxRequests: 1_000 } } },
    }
    expect(limitReached(plan, { ...plan, workflows: [cut] }, looped(code), 1_000)).toBeUndefined()
  }
})
