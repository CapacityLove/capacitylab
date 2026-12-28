import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// #568: the CLI runs on BunRuntime.runMain, and file flags are Flag.File(mustExist).
const dir = mkdtempSync(join(tmpdir(), "capacitylab-run-main-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const load = join(dir, "LOAD")
expect(
  Bun.spawnSync(["bun", join(import.meta.dir, "..", "cli.ts"), "init", load, "--app", "shop.example.com"]).exitCode,
).toBe(0)

const spawnCli = (args: string[], apiUrl: string) =>
  Bun.spawn(["bun", join(import.meta.dir, "..", "cli.ts"), ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, CAPACITYLAB_API_URL: apiUrl, CAPACITYLAB_KEY: "cl_test_run_main_key" },
  })

const summary = await Bun.file(
  new URL("../../generator/engine/internal/summary/testdata/summary2-sample.json", import.meta.url),
).json()

const runState = (origin: string, status: string) => ({
  id: "run_main_1",
  status,
  price: 1,
  refunded: 0,
  tags: [],
  summary: null,
  error: null,
  status_url: `${origin}/runs/run_main_1`,
  report_url: `${origin}/reports/run_main_1`,
})

test("a --secrets-file that does not exist is a usage error (exit 2) before any request", async () => {
  let requests = 0
  const server = Bun.serve({ port: 0, fetch: () => (requests++, Response.json({})) })
  try {
    const missing = join(dir, "missing.env")
    const child = spawnCli(
      ["run", load, "--target", "https://shop.example.com", "--region", "fra", "--smoke", "--secrets-file", missing],
      `http://localhost:${server.port}`,
    )
    const [code, err] = [await child.exited, await new Response(child.stderr).text()]
    expect(code).toBe(2)
    expect(err).toContain("missing.env")
    expect(requests).toBe(0)
  } finally {
    server.stop(true)
  }
}, 60_000)

test("a second Ctrl+C waits for the stop of the followed run instead of killing the CLI", async () => {
  const sequence: string[] = []
  let stopped = false
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      sequence.push(`${request.method} ${url.pathname}`)
      if (request.method === "POST" && url.pathname === "/runs")
        return Response.json(runState(url.origin, "starting"), { status: 202 })
      if (request.method === "POST" && url.pathname === "/runs/run_main_1/stop") {
        // The stop takes a while: a forced exit on the second Ctrl+C would not see its answer.
        await Bun.sleep(1_500)
        stopped = true
        sequence.push("stop answered")
        return Response.json(runState(url.origin, "stopped"))
      }
      if (request.method === "GET" && url.pathname === "/runs/run_main_1")
        return Response.json(runState(url.origin, stopped ? "stopped" : "running"))
      return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 })
    },
  })
  try {
    const child = spawnCli(
      ["run", load, "--target", "https://shop.example.com", "--region", "fra", "--smoke"],
      `http://localhost:${server.port}`,
    )
    while (!sequence.includes("GET /runs/run_main_1")) await Bun.sleep(20)
    child.kill("SIGINT")
    while (!sequence.includes("POST /runs/run_main_1/stop")) await Bun.sleep(20)
    child.kill("SIGINT")
    const code = await child.exited
    expect(sequence).toContain("stop answered")
    expect(code).toBe(130)
  } finally {
    server.stop(true)
  }
}, 60_000)

/** A run that answers the stop of 60 s `stopping` for good and the stop of 0 s as `now` says. */
const stopTwice = async (now: () => Promise<Response>) => {
  const graces: unknown[] = []
  let polls = 0
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (request.method === "POST" && url.pathname === "/runs")
        return Response.json(runState(url.origin, "starting"), { status: 202 })
      if (request.method === "POST" && url.pathname === "/runs/run_main_1/stop") {
        const { grace_s } = (await request.json()) as { grace_s?: number }
        graces.push(grace_s)
        return grace_s === 0 ? await now() : Response.json(runState(url.origin, "stopping"))
      }
      polls += 1
      return Response.json(runState(url.origin, graces.length > 0 ? "stopping" : "running"))
    },
  })
  try {
    const child = spawnCli(
      ["run", load, "--target", "https://shop.example.com", "--region", "fra", "--smoke", "--stop-grace", "60s"],
      `http://localhost:${server.port}`,
    )
    while (polls === 0) await Bun.sleep(20)
    child.kill("SIGINT")
    while (graces.length === 0) await Bun.sleep(20)
    await Bun.sleep(300)
    const second = Date.now()
    child.kill("SIGINT")
    const err = await new Response(child.stderr).text()
    return { code: await child.exited, err, graces, waited: Date.now() - second }
  } finally {
    server.stop(true)
  }
}

test("run --stop-grace: Ctrl+C stops with the grace, the second one stops now and waits 5 s at most (2.72)", async () => {
  const answered = await stopTwice(async () => Response.json(runState("http://localhost", "stopping")))
  expect([answered.code, answered.graces]).toEqual([130, [60, 0]])
  expect(answered.waited).toBeLessThan(4_000)
  const silent = await stopTwice(() => Promise.withResolvers<Response>().promise)
  expect([silent.code, silent.graces]).toEqual([130, [60, 0]])
  expect(silent.waited).toBeGreaterThan(4_500)
  expect(silent.waited).toBeLessThan(8_000)
  expect(silent.err).toContain("capacitylab-load stop run_main_1 --now")
}, 60_000)

/** Runs the CLI to its end against answers by `METHOD /path` (a 404 otherwise). */
const runCliAgainst = async (args: string[], answer: (call: string, origin: string) => Response | undefined) => {
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      return (
        answer(`${request.method} ${url.pathname}`, url.origin) ??
        Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 })
      )
    },
  })
  try {
    const child = spawnCli(args, `http://localhost:${server.port}`)
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { code: await child.exited, out, err }
  } finally {
    server.stop(true)
  }
}

const schedule = (origin: string, fields: object) => ({
  id: "sch_1",
  status: "cancelled",
  start_at: "2026-12-23T10:00:00.000Z",
  deadline: "2026-12-23T11:00:00.000Z",
  run_id: null,
  status_url: `${origin}/schedules/sch_1`,
  ...fields,
})

test("status --wait without a result exits 1: a cancelled schedule, a gate without a summary (#774)", async () => {
  const cancelled = (call: string, origin: string) =>
    call === "GET /schedules/sch_1" ? Response.json(schedule(origin, {})) : undefined
  const waited = await runCliAgainst(["status", "sch_1", "--wait"], cancelled)
  expect(waited.code).toBe(1)
  expect(waited.err).toContain("The run never started")
  // Without --wait it is only a look at the schedule.
  expect((await runCliAgainst(["status", "sch_1"], cancelled)).code).toBe(0)

  const done = (call: string, origin: string) =>
    call === "GET /runs/run_main_1" ? Response.json(runState(origin, "done")) : undefined
  const gated = await runCliAgainst(["status", "run_main_1", "--wait", "--gate"], done)
  expect(gated.code).toBe(1)
  expect(gated.err).toContain("no summary")
}, 60_000)

test("stop --grace and --now name the grace; an engine that does not know it is a warning (2.72)", async () => {
  const bodies: unknown[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      bodies.push(await request.json())
      const state = runState(new URL(request.url).origin, "stopped")
      const stop = { by: "service", grace_ms: 30_000, finished: 118, cut: 4 }
      return Response.json({ ...state, summary: { ...summary, ...(bodies.length === 1 ? { stop } : {}) } })
    },
  })
  const stop = async (...args: string[]) => {
    const child = spawnCli(["stop", "run_main_1", ...args], `http://localhost:${server.port}`)
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { code: await child.exited, out, err }
  }
  try {
    const graced = await stop("--grace", "30s")
    expect(graced.err).toContain("up to 30s for the started ones")
    expect(graced.out).toContain("118 finished, 4 cut")
    const now = await stop("--now")
    expect(now.err).toContain("does not know a grace")
    await stop()
    expect(bodies).toEqual([{ grace_s: 30 }, { grace_s: 0 }, {}])
    expect((await stop("--grace", "121s")).code).toBe(2)
    expect((await stop("--grace", "1s", "--now")).code).toBe(2)
  } finally {
    server.stop(true)
  }
}, 60_000)

test("compile writes the whole plan into a slow pipe (#778)", async () => {
  const big = join(dir, "big", "LOAD")
  expect((await runCliAgainst(["init", big, "--app", "shop.example.com"], () => undefined)).code).toBe(0)
  const yaml = join(big, "scenario.arazzo.yaml")
  const text = await Bun.file(yaml).text()
  // A long description of the step's header makes a plan of about half a megabyte, more than any pipe buffer.
  const padded = text.replace(
    /^( +)successCriteria:/mu,
    (line, indent: string) =>
      `${indent}parameters: [${Array.from({ length: 48 }, (_, i) => `{name: x-pad-${i}, in: header, value: "${"a".repeat(10_000)}"}`).join(", ")}]\n${line}`,
  )
  expect(padded).not.toBe(text)
  await Bun.write(yaml, padded)
  const child = Bun.spawn(
    [
      "sh",
      "-c",
      'bun "$0" compile "$1" --target https://shop.example.com | (sleep 2; cat)',
      join(import.meta.dir, "..", "cli.ts"),
      big,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  const plan = await new Response(child.stdout).text()
  expect(plan.length).toBeGreaterThan(400_000)
  expect(JSON.parse(plan).schema).toBe("capacitylab.load-plan/1")
}, 60_000)

test("an answer that is not the API's names the Idempotency-Key; Ctrl+C keeps the id of a schedule (#779)", async () => {
  const run = ["run", load, "--target", "https://shop.example.com", "--region", "fra", "--smoke"]
  const garbled = await runCliAgainst([...run, "--idempotency-key", "key-779"], (call) =>
    call === "POST /runs"
      ? Response.json({ error: { code: "internal_error", message: "oops" } }, { status: 500 })
      : undefined,
  )
  expect(garbled.code).toBe(7)
  expect(garbled.err).toContain("--idempotency-key key-779")

  const failed = await runCliAgainst(run, (call) =>
    call === "POST /runs"
      ? Response.json({ error: { code: "launch_failed", message: "refunded" } }, { status: 502 })
      : undefined,
  )
  expect(failed.err).not.toContain("--idempotency-key")

  let posted = false
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      posted = true
      await Bun.sleep(1_000)
      return Response.json(
        { schedule: schedule(new URL(request.url).origin, { status: "scheduled" }) },
        { status: 202 },
      )
    },
  })
  try {
    const child = spawnCli([...run, "--at", "23:59"], `http://localhost:${server.port}`)
    while (!posted) await Bun.sleep(20)
    child.kill("SIGINT")
    expect(await new Response(child.stdout).text()).toContain("Cancel: capacitylab-load stop sch_1")
  } finally {
    server.stop(true)
  }
}, 60_000)

test("check refuses errorRatio: 0 and warns about an integer above 2^53 (#772, #784)", async () => {
  const odd = join(dir, "odd", "LOAD")
  await runCliAgainst(["init", odd, "--app", "shop.example.com"], () => undefined)
  const yaml = join(odd, "scenario.arazzo.yaml")
  const text = await Bun.file(yaml).text()
  await Bun.write(
    yaml,
    text
      .replace(
        /^( +)successCriteria:/mu,
        (line, indent: string) => `${indent}parameters: [{name: id, in: query, value: 9007199254740993}]\n${line}`,
      )
      .replace(/^ {2}runs:/mu, "  slo: {aggregate: {latency: {percentile: p95, maxMs: 800}, errorRatio: 0}}\n  runs:"),
  )
  const checked = await runCliAgainst(["check", odd], () => undefined)
  expect(checked.code).toBe(2)
  expect(checked.err).toContain("no run can prove exactly zero errors")
  expect(checked.out).toContain("read as 9007199254740992")
  const compiled = await runCliAgainst(
    ["compile", odd, "--target", "https://shop.example.com", "--stop-when", "slo"],
    () => undefined,
  )
  expect(compiled.code).toBe(2)
  expect(compiled.err).toContain("errorRatio: 0.01")
}, 60_000)

test("stop of a schedule in the middle of its launch: an accepted cancel is not a failure (#775)", async () => {
  const stopped = await runCliAgainst(["stop", "sch_1"], (call, origin) =>
    call === "POST /schedules/sch_1/cancel"
      ? Response.json(
          schedule(origin, {
            status: "launching",
            error: { code: "cancel_requested", message: "The cancel is accepted." },
          }),
        )
      : undefined,
  )
  expect(stopped.code).toBe(0)
  expect(stopped.err).not.toContain("repeat")
}, 60_000)
