// #562: one retry schedule (transientRetry) for every call the CLI may repeat: POST /runs with the same
// Idempotency-Key, the first look at a run, stopping a run, following a program. Time runs on TestClock.
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Exit, Result } from "effect"
import {
  type CloudRunState,
  type CloudSchedule,
  type FetchLike,
  runLoadInCloud,
  stopCloudRun,
  waitCloudRun,
} from "../cloud-runner.js"
import { followProgram } from "../commands/run.js"
import { scheduleWaitMs } from "../commands/status.js"
import { readLoadFolder } from "../folder.js"
import { initLoadFolder } from "../init.js"
import { compileExecutionSpec } from "../spec.js"
import { runWithTestClock } from "./test-clock.js"

const summary = {
  schema: "capacitylab.summary/2" as const,
  precision: "exact" as const,
  requests: 300,
  failed_rate: 0,
  unsent_dispatch: 0,
  unsent_slot: 0,
  rps_actual: 10,
  duration_s: 30,
  latency_ms: { avg: 20, min: 5, med: 18, p90: 35, p95: 45, p99: 80, max: 120 },
  statuses: { "2xx": 300 },
  business_operations: 300,
}
const runState = (id: string, status: string, withSummary = false): CloudRunState => ({
  id,
  status,
  price: 1,
  summary: withSummary ? summary : null,
  error: null,
  status_url: `https://api.test/runs/${id}`,
  report_url: null,
})
const connection = (fetchImpl: FetchLike) => ({ apiUrl: "https://api.test", apiKey: "cl_key", fetchImpl })

function compiled() {
  const dir = mkdtempSync(join(tmpdir(), "cl-retry-"))
  try {
    initLoadFolder(join(dir, "LOAD"), { application: "shop.example.com" })
    const folder = readLoadFolder(join(dir, "LOAD"))
    if (Result.isFailure(folder)) throw new Error("LOAD/ did not parse")
    const res = compileExecutionSpec(folder.success, {
      target: "https://shop.example.com",
      rps: 5,
      durationSeconds: 30,
    })
    if (Result.isFailure(res)) throw new Error(res.failure)
    return res.success
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("POST /runs: a network drop is retried with the same Idempotency-Key, so the run is created once", async () => {
  const keys: Array<string | null> = []
  const warnings: string[] = []
  const fakeFetch: FetchLike = async (_input, init) => {
    keys.push(new Headers(init?.headers).get("idempotency-key"))
    if (keys.length === 1) throw new Error("socket hang up")
    if (keys.length === 2) return new Response("upstream down", { status: 502 })
    return Response.json(runState("run-once", "starting"), { status: 202 })
  }
  const { exit } = await runWithTestClock(
    runLoadInCloud({
      region: "fra",
      compiled: compiled(),
      ...connection(fakeFetch),
      detach: true,
      onWarning: (m) => warnings.push(m),
    }),
  )
  expect(Exit.isSuccess(exit) && exit.value.run.id).toBe("run-once")
  expect(keys).toHaveLength(3)
  expect(new Set(keys).size).toBe(1)
  expect(warnings[0]).toContain("socket hang up; retrying in 4s")
})

test("POST /runs: a refusal of the run is not retried", async () => {
  let posts = 0
  const fakeFetch: FetchLike = async () => {
    posts += 1
    return Response.json({ error: { code: "host_not_allowed", message: "no" } }, { status: 403 })
  }
  const { exit } = await runWithTestClock(
    runLoadInCloud({ region: "fra", compiled: compiled(), ...connection(fakeFetch), detach: true }),
  )
  expect(Exit.isFailure(exit)).toBe(true)
  expect(posts).toBe(1)
})

test("status --wait: a drop on the first look at the run is retried, then the run is followed", async () => {
  let gets = 0
  const fakeFetch: FetchLike = async () => {
    gets += 1
    if (gets === 1) throw new Error("ECONNRESET")
    return Response.json(runState("run-w", gets < 3 ? "running" : "done", gets >= 3))
  }
  const { exit } = await runWithTestClock(waitCloudRun({ runId: "run-w", ...connection(fakeFetch) }))
  expect(Exit.isSuccess(exit) && exit.value.run.status).toBe("done")
  expect(gets).toBe(3)
})

test("the first look gives up within a minute: a wrong --api-url is not retried for the whole outage window", async () => {
  const fakeFetch: FetchLike = async () => {
    throw new Error("getaddrinfo ENOTFOUND")
  }
  const { exit, elapsedMs } = await runWithTestClock(waitCloudRun({ runId: "run-x", ...connection(fakeFetch) }))
  expect(Exit.isFailure(exit)).toBe(true)
  expect(elapsedMs).toBeLessThan(2 * 60_000)
})

test("stop: a 502 stop_unconfirmed and a drop while stopping are retried; the deadline runs on Clock", async () => {
  const calls: string[] = []
  let gets = 0
  const fakeFetch: FetchLike = async (input, init) => {
    const method = init?.method ?? "GET"
    calls.push(`${method} ${String(input)}`)
    if (method === "POST") {
      return calls.length === 1
        ? Response.json({ error: { code: "stop_unconfirmed", message: "stop it again" } }, { status: 502 })
        : Response.json(runState("run-s", "stopping"))
    }
    gets += 1
    if (gets === 1) throw new Error("socket hang up")
    return Response.json(runState("run-s", gets < 3 ? "stopping" : "stopped", gets >= 3))
  }
  const { exit } = await runWithTestClock(stopCloudRun({ runId: "run-s", ...connection(fakeFetch) }))
  expect(Exit.isSuccess(exit) && exit.value.status).toBe("stopped")
  expect(calls.filter((call) => call.startsWith("POST"))).toHaveLength(2)

  // A run that stays `stopping`: the wait ends at STOP_WAIT_MS of virtual time, not of wall time.
  const stuck: FetchLike = async () => Response.json(runState("run-s", "stopping"))
  const waited = await runWithTestClock(stopCloudRun({ runId: "run-s", ...connection(stuck) }))
  expect(Exit.isSuccess(waited.exit) && waited.exit.value.status).toBe("stopping")
  expect(waited.elapsedMs).toBeGreaterThanOrEqual(30_000)
  expect(waited.elapsedMs).toBeLessThan(40_000)
})

test("a program is followed through a 503 on GET /schedules/:id", async () => {
  const first: CloudSchedule = {
    id: "sch_p",
    status: "scheduled",
    start_at: "2026-12-19T10:00:00.000Z",
    deadline: "2026-12-19T12:00:00.000Z",
    run_id: null,
    step: "search",
    status_url: "https://api.test/schedules/sch_p",
  }
  let scheduleGets = 0
  const fakeFetch: FetchLike = async (input) => {
    const url = String(input)
    if (url.endsWith("/schedules/sch_p")) {
      scheduleGets += 1
      if (scheduleGets === 1) return new Response("upstream down", { status: 503 })
      return Response.json({ ...first, status: "started", run_id: "run-p", next_step: null })
    }
    return Response.json(runState("run-p", "done", true))
  }
  const log = console.log
  const error = console.error
  console.log = () => {}
  console.error = () => {}
  try {
    const { exit } = await runWithTestClock(followProgram(first, connection(fakeFetch)))
    expect(Exit.isSuccess(exit) && exit.value).toEqual({ reason: "passed" })
  } finally {
    console.log = log
    console.error = error
  }
  expect(scheduleGets).toBe(2)
})

test("status --wait of a schedule: an unreadable start_at waits the longest pause instead of sleeping NaN", () => {
  const now = Date.parse("2026-12-19T10:00:00.000Z")
  expect(scheduleWaitMs("not a time", now)).toBe(60_000)
  expect(scheduleWaitMs("2026-12-19T10:00:02.000Z", now)).toBe(5_000)
  expect(scheduleWaitMs("2026-12-19T10:00:30.000Z", now)).toBe(30_000)
  expect(scheduleWaitMs("2026-12-20T10:00:00.000Z", now)).toBe(60_000)
})
