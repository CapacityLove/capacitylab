// 6.2 extensions.run-events: the lines of a followed run, a slow reader and a closed one.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Schema } from "effect"
import { eventStream, RunEvent } from "../events.js"

const dir = mkdtempSync(join(tmpdir(), "capacitylab-events-"))
const CLI = join(import.meta.dir, "../cli.ts")
const LOAD = join(dir, "LOAD")
expect(Bun.spawnSync([process.execPath, CLI, "init", LOAD, "--app", "shop.example.com"]).exitCode).toBe(0)

const latency = { med: 40, p95: 100, p99: 200 }
const summary = {
  schema: "capacitylab.summary/2",
  precision: "exact",
  requests: 700,
  statuses: { "2xx": 693, "5xx": 7 },
  failed_rate: 0.01,
  rps_actual: 11.7,
  duration_s: 60,
  latency_ms: { ...latency, avg: 50, min: 1, p90: 90, max: 300 },
  unsent_dispatch: 0,
  unsent_slot: 0,
  stages: [5, 10, 20].map((rate, at) => ({
    id: `stage-${at + 1}`,
    duration_s: 20,
    start_rps: rate,
    target_rps: rate,
    requests: rate * 20,
    business_operations: rate * 20,
    failed_rate: 0,
    latency_ms: latency,
  })),
}
const run = {
  id: "run_1",
  status: "running",
  price: 2,
  refunded: 1,
  tags: [],
  summary: null,
  error: null,
  status_url: "",
  report_url: null,
  target: { origin: "https://shop.example.com" },
}
/** Snapshots of a run of three stages of 20 seconds, then its result. */
const course = [
  [1, 5],
  [15, 75],
  [25, 150],
  [41, 320],
  [58, 660],
].map(([elapsed_s, sent]) => ({ elapsed_s, sent, failed: 0, in_flight: 3, p99_ms: 200, operations: [] }))

let polls = 0
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    if (request.method === "POST") {
      polls = 0
      return Response.json({ ...run, status: "queued" }, { status: 202 })
    }
    const live = course[polls++]
    return Response.json(live === undefined ? { ...run, status: "done", finished_at: "x", summary } : { ...run, live })
  },
})
afterAll(() => {
  void server.stop(true)
  rmSync(dir, { recursive: true, force: true })
})

const start = (args: readonly string[]) =>
  Bun.spawn(
    [
      ...[process.execPath, CLI, "run", LOAD, "--target", "https://shop.example.com", "--region", "fra"],
      ...["--stages", "5:20s,10:20s,20:20s", ...args],
    ],
    {
      env: { ...process.env, CAPACITYLAB_API_URL: server.url.origin, CAPACITYLAB_KEY: "cl_test_key", HOME: dir },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(RunEvent), { onExcessProperty: "error" })
const linesOf = (text: string) =>
  text
    .trimEnd()
    .split("\n")
    .map((line) => decode(line))
const sum = (rows: ReadonlyArray<RunEvent>) =>
  rows.reduce((total, row) => total + (row.type === "progress" ? row.sent : 0), 0)

test("three stages: every one starts and ends, and progress adds up to the result", async () => {
  const child = start(["--json-stream"])
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect([err, code]).toEqual([err, 0])
  const lines = linesOf(out)
  expect(lines.map((line) => line.seq)).toEqual(lines.map((_, at) => at))
  expect(lines[0]).toMatchObject({ type: "stream", schema: "capacitylab.run-events/1" })
  const types = lines.map((line) => line.type).filter((type) => type !== "notice" && type !== "progress")
  expect(types).toEqual([
    ...(["stream", "accepted", "run_started", "stage_started", "stage_finished", "stage_started"] as const),
    ...(["stage_finished", "stage_started", "stage_finished", "run_finished"] as const),
  ])
  expect(lines.find((line) => line.type === "accepted")).toMatchObject({ run_id: "run_1", price_micros: 100_000 })
  expect(sum(lines)).toBe(summary.requests)
  expect(lines.findLast((line) => line.type === "stage_finished")).toMatchObject({ stage: 3, sent: 400, p95_ms: 100 })
  expect(lines.at(-1)).toMatchObject({
    type: "run_finished",
    dropped_progress: 0,
    result: { command: "run", run_id: "run_1", reason: "passed", exit_code: 0 },
  })
}, 60_000)

test("a file is new unless --force; the text and --json stay as they are", async () => {
  const path = join(dir, "events.jsonl")
  const first = start(["--events", path, "--json"])
  const out = await new Response(first.stdout).text()
  expect(await first.exited).toBe(0)
  expect(JSON.parse(out).data.verdict.outcome).toBe("pass")
  const written = linesOf(readFileSync(path, "utf8"))
  expect(written.at(-1)).toMatchObject({ type: "run_finished", result: JSON.parse(out) })
  const again = start(["--events", path])
  expect(await again.exited).toBe(2)
  expect(await new Response(again.stderr).text()).toContain("--force")
  expect(linesOf(readFileSync(path, "utf8"))).toHaveLength(written.length)
  expect(await start(["--events", path, "--force"]).exited).toBe(0)
}, 90_000)

test("--json and --json-stream together, and a run nobody follows, are usage errors", async () => {
  expect(await start(["--json", "--json-stream"]).exited).toBe(2)
  const detached = start(["--detach", "--json-stream"])
  const lines = linesOf(await new Response(detached.stdout).text())
  expect(await detached.exited).toBe(2)
  expect(lines.at(-1)).toMatchObject({ type: "run_finished", result: { exit_code: 2, error: { code: "usage" } } })
}, 30_000)

test("a reader that leaves after the first line does not change the code", async () => {
  const child = start(["--json-stream"])
  const reader = child.stdout.getReader()
  await reader.read()
  await reader.cancel()
  expect(await child.exited).toBe(0)
  expect(polls).toBeGreaterThan(course.length)
}, 60_000)

test("a reader that sleeps loses progress only", async () => {
  const got: string[] = []
  const awake = Promise.withResolvers<void>()
  const stream = eventStream({
    write: async (line) => {
      await awake.promise
      got.push(line)
      return true
    },
  })
  const started = performance.now()
  stream.follow({ stages: [{ id: "a", from: 0, seconds: 1500, startRate: 1, rate: 1 }] })
  for (let s = 1; s <= 3000; s++)
    stream.update({ status: "running", live: { elapsed_s: s, sent: s, failed: 0, in_flight: 1, operations: [] } })
  expect(performance.now() - started).toBeLessThan(2000)
  const end = stream.finish({ exit_code: 0 }, undefined, undefined)
  awake.resolve()
  await end
  const lines = linesOf(got.join(""))
  expect(lines.at(-1)).toMatchObject({ type: "run_finished" })
  const last = lines.at(-1)!
  expect(last.type === "run_finished" ? last.dropped_progress : 0).toBe(
    3000 - lines.filter((l) => l.type === "progress").length,
  )
  expect(lines.filter((line) => line.type === "stage_finished")).toHaveLength(1)
  expect(lines.map((line) => line.seq)).toEqual(lines.map((_, at) => at))
})
