// cli.suite: what the command sends, what it refuses before the network, the table and the code, Ctrl+C.
import { afterAll, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { readSuiteFile } from "../suite-file.js"

const dir = mkdtempSync(join(tmpdir(), "capacitylab-suite-"))
const seen: Array<{ asked: string; body: any; key: string | null }> = []
let stopped = false
let endless = false
const member = (name: string, over: Record<string, unknown>) => ({ name, gate: true, price: 1, ...over })
const suite = () => ({
  ...{ id: "ste_1", suite: "release", order: "sequential", on_fail: "stop", price: 2 },
  status: stopped ? "stopped" : endless ? "running" : "finished",
  exit_code: endless ? null : 3,
  created_at: "2026-12-20T02:00:00.000Z",
  finished_at: endless ? null : "2026-12-20T03:00:00.000Z",
  runs: [
    member("checkout", { status: "finished", outcome: "pass", exit_code: 0, p95_ms: 184.4, failed_rate: 0 }),
    member("search", { status: "finished", outcome: "fail", exit_code: 3, p95_ms: 90, failed_rate: 0.061 }),
  ],
  status_url: "s",
})
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const { pathname } = new URL(request.url)
    const text = await request.text()
    seen.push({
      asked: `${request.method} ${pathname}`,
      body: text === "" ? undefined : JSON.parse(text),
      key: request.headers.get("idempotency-key"),
    })
    if (pathname === "/suites") return Response.json({ ...suite(), replayed: false }, { status: 202 })
    if (pathname === "/suites/ste_1/stop") stopped = true
    return Response.json(suite())
  },
})
afterAll(() => {
  void server.stop(true)
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  seen.length = 0
  stopped = false
  endless = false
})

const spawn = (...args: string[]) =>
  Bun.spawn([process.execPath, join(import.meta.dir, "../cli.ts"), ...args], {
    cwd: dir,
    env: { ...process.env, CAPACITYLAB_API_URL: server.url.origin, CAPACITYLAB_KEY: "cl_test", HOME: dir },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
const cli = async (...args: string[]) => {
  const child = spawn(...args)
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { out, err, code }
}

const made = await cli("init", "LOAD", "--app", "https://shop.example.com")
const file = (text: string, name = "suite.yaml") => {
  writeFileSync(join(dir, name), text)
  return name
}
const good = file(`suite: release
onFail: continue
runs:
  - {name: checkout, folder: ./LOAD, target: https://shop.example.com, region: fra, tags: [nightly]}
  - {name: search, folder: ./LOAD, target: https://stage.example.com, region: iad, gate: false}
`)

test("the plans, the rule and the agreed sum go in one request; the code is the worst run's", async () => {
  expect([made.err, made.code]).toEqual([made.err, 0])
  const { out, err, code } = await cli("suite", good, "--max-credits", "500", "--idempotency-key", "same")
  expect([err, code]).toEqual([err, 3])
  expect(seen.map(({ asked }) => asked)).toEqual(["POST /suites"])
  const { body, key } = seen[0]!
  expect(key).toBe("same")
  expect(body).toMatchObject({ suite: "release", order: "sequential", on_fail: "continue", max_price_credits: 500 })
  expect(body.runs.map((run: any) => [run.name, run.gate, run.request.region, run.request.tags])).toEqual([
    ["checkout", true, "fra", ["nightly"]],
    ["search", false, "iad", undefined],
  ])
  expect(body.runs[1].request.spec.operations[0].url ?? JSON.stringify(body.runs[1].request.spec)).toContain(
    "stage.example.com",
  )
  expect(out).toMatch(/checkout\s+passed\s+p95 184 ms\s+errors 0\.0 %/u)
  expect(out).toMatch(/search\s+failed\s+p95 90 ms\s+errors 6\.1 %/u)
}, 60_000)

test("too dear, no consent or one broken run: nothing is sent, every error is named", async () => {
  const dear = await cli("suite", good, "--max-credits", "0")
  expect([dear.code, dear.err]).toEqual([8, expect.stringContaining("Nothing was sent")])
  expect((await cli("suite", good)).err).toContain("--max-credits")
  const broken = file(
    `suite: s
runs:
  - {name: a, folder: ./LOAD, target: https://shop.example.com, region: fra, profile: nope}
  - {name: b, folder: ./NONE, region: fra}
`,
    "broken.yaml",
  )
  const refused = await cli("suite", broken, "--max-credits", "500")
  expect(refused.code).toBe(2)
  expect(refused.err).toMatch(/a: No run profile "nope"[\s\S]*b: /u)
  expect(seen).toEqual([])
  const checked = await cli("suite", "check", good)
  expect([checked.code, checked.out]).toEqual([0, expect.stringMatching(/2 runs, up to \d+ credits/u)])
  expect(seen).toEqual([])
}, 90_000)

test("Ctrl+C stops the suite once and ends with 130", async () => {
  endless = true
  const child = spawn("suite", good, "--max-credits", "500")
  while (!seen.some(({ asked }) => asked === "GET /suites/ste_1")) await Bun.sleep(100)
  child.kill("SIGINT")
  expect(await child.exited).toBe(130)
  expect(seen.filter(({ asked }) => asked === "POST /suites/ste_1/stop")).toHaveLength(1)
}, 60_000)

test("an unknown field, twice the same name and 21 runs are errors", () => {
  const read = (text: string) => Result.isSuccess(readSuiteFile(join(dir, file(text, "odd.yaml"))))
  const runs = (names: string[]) => names.map((name) => `  - {name: ${name}, folder: ./LOAD}\n`).join("")
  expect(read(`suite: s\nruns:\n${runs(["a", "b"])}`)).toBe(true)
  expect(read(`suite: s\nrun: 1\nruns:\n${runs(["a"])}`)).toBe(false)
  expect(read(`suite: s\nruns:\n${runs(["a", "a"])}`)).toBe(false)
  expect(read(`suite: s\nruns:\n${runs(Array.from({ length: 21 }, (_, i) => `r${i}`))}`)).toBe(false)
})
