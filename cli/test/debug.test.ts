// `--debug`: журнал разового прогона — флаги, план, файл и краткий вид.
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result, Schema } from "effect"
import { debugView, journalLine } from "../debug-view.js"
import { readLoadFolder } from "../folder.js"
import { initLoadFolder } from "../init.js"
import { compileExecutionSpec } from "../spec.js"
import { requirementsOf } from "../../shared/requirements.js"
import { LoadPlan } from "../../shared/load-plan.js"
import { writeFakeEngine } from "./fake-engine.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const load = () => {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-debug-"))
  dirs.push(dir)
  initLoadFolder(join(dir, "LOAD"), { application: "shop.example.com" })
  return dir
}
const run = (dir: string, engine: string, args: readonly string[]) => {
  const entry = new URL("../enterprise-cli.ts", import.meta.url).pathname
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    ["bun", entry, "run", "LOAD", "--target", "https://10.0.0.5:8443", ...args],
    { cwd: dir, env: { PATH: process.env["PATH"] ?? "", CAPACITYLAB_ENGINE_BIN: engine } },
  )
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() }
}

const record = (type: string, fields: object) => JSON.stringify({ type, seq: 0, t_ms: 0, ...fields })
const request = (step: string, status: number, more: object = {}) =>
  record("request", {
    iter: 1,
    step,
    operation: step,
    method: "POST",
    url: `https://api.example.com/${step}`,
    status,
    timing: { total: 30.6 },
    outcome: status < 400 ? "ok" : "failed",
    ...more,
  })
const JOURNAL = [
  record("journal", { schema: "capacitylab.debug-journal/1" }),
  record("iteration_start", { iter: 1, workflow: "checkout", role: "load" }),
  request("login", 200),
  record("step_end", { iter: 1, step: "login", outcome: "ok", outputs: { token: "[redacted:142]", n: 3 } }),
  request("pay", 400, {
    reason: "400",
    sent: { headers: [], body: { bytes: 18, text: '{"total": "19.90"}' } },
    received: { headers: [], body: { bytes: 9, text: "no\u001b[2J\nway" } },
  }),
  record("later", { iter: 1, step: "pay" }),
  record("step_end", { iter: 1, step: "pay", outcome: "failed", reason: "400" }),
  record("iteration_end", { iter: 1, outcome: "failed", failed_step: "pay", duration_ms: 1 }),
  record("end", { records: 9, dropped: 0, truncated: false, outcome: "completed" }),
  "",
].join("\n")

describe("--debug", () => {
  test("the plan runs every workflow once with a journal and asks the engine for it", () => {
    const folder = Result.getOrThrow(readLoadFolder(join(load(), "LOAD")))
    const target = "https://shop.example.com"
    const { plan } = Result.getOrThrow(compileExecutionSpec(folder, { target, smoke: true, debug: "full" }))
    expect(plan.debug).toEqual({ mode: "full" })
    expect(plan.workflows.map(({ arrivals }) => arrivals.kind)).toEqual(["once"])
    expect([...requirementsOf(plan).keys()]).toContain("debug.single-user")
    const loaded = Result.getOrThrow(compileExecutionSpec(folder, { target })).plan
    expect(loaded.debug).toBeUndefined()
    const refused = Schema.decodeUnknownResult(LoadPlan)({ ...loaded, debug: { mode: "headers" } })
    expect(Result.isFailure(refused) && String(refused.failure)).toContain("debug_needs_single_pass")
  })

  test("the engine gets the journal's file, and the view is printed", () => {
    const dir = load()
    const engine = writeFakeEngine(dir, "complete", {}, { capabilities: ["debug.single-user"], journal: JOURNAL })
    const { exitCode, stdout, stderr } = run(dir, engine, ["--debug=full", "--debug-file", "pay.jsonl"])
    expect(stderr).not.toContain("unsupported")
    expect(exitCode).toBe(0)
    expect(stdout).toContain("checkout #1\n  1 login  POST https://api.example.com/login  200  31 ms")
    expect(stdout).toContain(`Journal: pay.jsonl (9 records, ${Math.round(JOURNAL.length / 1024)} KB)`)
    expect(readFileSync(join(dir, "pay.jsonl"), "utf8")).toBe(JOURNAL)
    expect(JSON.parse(readFileSync(join(dir, "capture.json"), "utf8")).plan.debug).toEqual({ mode: "full" })
  })

  test.each([
    [["--debug", "--rps", "10"], "drop --rps"],
    [["--debug", "--search", "1..5"], "drop --search"],
    [["--debug", "--debug-file", "taken.jsonl"], "taken.jsonl already exists"],
    [["--debug-file", "x.jsonl"], "belongs to --debug"],
  ])("%p is refused before the engine starts", (args, message) => {
    const dir = load()
    writeFileSync(join(dir, "taken.jsonl"), "mine")
    const { exitCode, stderr } = run(dir, writeFakeEngine(dir, "complete"), args)
    expect(stderr).toContain(message)
    expect(exitCode).toBe(2)
    expect(existsSync(join(dir, "capture.json"))).toBe(false)
    expect(readFileSync(join(dir, "taken.jsonl"), "utf8")).toBe("mine")
  })
})

describe("the view of a journal", () => {
  test("shows each request, the outputs, and what a failed one sent and got", () => {
    expect(debugView(JOURNAL)).toEqual([
      "checkout #1",
      "  1 login  POST https://api.example.com/login  200  31 ms  outputs: token=[redacted:142], n=3",
      "  2 pay    POST https://api.example.com/pay  400  31 ms  FAILED 400",
      '      sent     {"total": "19.90"}',
      "      received no [2J way",
      "  iteration failed at step pay",
    ])
  })

  test("shows the messages of a session under its request and why the awaited one did not come", () => {
    const letter = (t_ms: number, fields: object) =>
      JSON.stringify({ type: "message", seq: 0, t_ms, iter: 1, step: "chat", call: 1, ...fields })
    const missed = { waits: "reply", test: '/type equals "joined"', found: "welcome" }
    const lines = debugView(
      [
        record("iteration_start", { iter: 1, workflow: "play", role: "load" }),
        letter(43, { dir: "out", kind: "text", bytes: 15, text: '{"type":"join"}' }),
        letter(51, { dir: "in", kind: "text", bytes: 18, text: '{"type":"welcome"}', missed }),
        letter(60, { dir: "in", kind: "binary", bytes: 3, hex: "0102ff" }),
        letter(70, { kind: "beats", count: 4 }),
        letter(5044, { kind: "timeout", count: 2, missed }),
        letter(5045, { dir: "out", kind: "close", name: "1000" }),
        request("chat", 101, { outcome: "failed", reason: "timeout" }),
      ].join("\n"),
    )
    expect(lines.slice(2)).toEqual([
      '      +0.043  →  15 B  {"type":"join"}',
      '      +0.051  ←  18 B  {"type":"welcome"}  reply: /type equals "joined", got "welcome"',
      "      +0.060  ←  3 B  hex 0102ff",
      "      +0.070  4 ping, pong and keepalive",
      '      +5.044  time is up  reply: /type equals "joined", got "welcome"; 2 received',
      "      +5.045  →  close  1000",
    ])
  })

  test("names the check that failed, a network error and a step that sent nothing", () => {
    const lines = debugView(
      [
        record("iteration_start", { iter: 1, workflow: "w", role: "setup" }),
        request("a", 200, { outcome: "failed" }),
        record("step_end", {
          iter: 1,
          step: "a",
          outcome: "failed",
          failure: {
            name: "price",
            condition: "equals",
            expected: "990",
            actual: '"990"',
            actual_type: "string",
            why: "not_equal",
          },
        }),
        request("b", 0, {
          status: undefined,
          outcome: "failed",
          error: { kind: "refused", detail: "connection refused" },
        }),
        record("step_end", { iter: 1, step: "c", outcome: "skipped" }),
        record("end", { records: 1, dropped: 4, truncated: true }),
      ].join("\n"),
    )
    expect(lines).toEqual([
      "w #1 (setup)",
      '  1 a  POST https://api.example.com/a  200  31 ms  FAILED price — equals 990; got "990" (string)',
      "  2 b  POST https://api.example.com/b  no answer  31 ms  FAILED refused: connection refused",
      "  3 c  skipped",
      "The journal is full (10 MiB): 4 later records are not in it",
    ])
    expect(journalLine("j.jsonl", "{}\n")).toBe("Journal: j.jsonl (1 record, 1 KB)")
  })
})
