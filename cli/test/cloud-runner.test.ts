import { setTimeout as sleep } from "node:timers/promises"
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Cause, Effect, Exit, Fiber, Result } from "effect"
import { TestClock } from "effect/testing"
import {
  chargeLine,
  describeTargetStop,
  describeListedRun,
  getCloudFeedback,
  listCloudRuns,
  getCloudRun,
  pinCloudBaseline,
  runLoadInCloud,
  sendCloudFeedback,
  stopCloudRun,
  waitCloudRun,
  type CloudRunState,
  type FetchLike,
} from "../cloud-runner.js"
import { readLoadFolder } from "../folder.js"
import { runEnding } from "../../shared/analysis/ending.js"
import { compileExecutionSpec } from "../spec.js"
import { runWithTestClock } from "./test-clock.js"

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-cloud-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function compileFixture(secretRequired = true) {
  const dir = makeTempDir()
  writeFileSync(
    join(dir, "README.md"),
    `---
capacitylab: "load-folder/1"
application: "shop.example.com"
arazzo: "shop.arazzo.yaml"
openapi:
  kind: "none"
${secretRequired ? "secrets:\n  - API_TOKEN\n" : "secrets: []\n"}---
Cloud runner test fixture.
`,
    "utf8",
  )
  writeFileSync(
    join(dir, "shop.arazzo.yaml"),
    `arazzo: "1.1.0"
info:
  title: "Shop"
  version: "1"
sourceDescriptions:
  - name: "target"
    url: "./openapi.yaml"
    type: "openapi"
workflows:
  - workflowId: "browse"
    summary: "Browse"
${
  secretRequired
    ? `    inputs:
      type: "object"
      properties:
        token:
          type: "string"
`
    : ""
}    steps:
      - stepId: "list"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1catalog/get"
${
  secretRequired
    ? `        parameters:
          - name: "Authorization"
            in: "header"
            value: "Bearer {$inputs.token}"
`
    : ""
}        successCriteria:
          - condition: "$statusCode == 200"
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  model:
    kind: "open"
    nominalRate: 10
  mix:
    browse: 100
  objective:
    kind: "none"
  units:
    browse:
      one: "просмотр"
      many: "просмотров"
${
  secretRequired
    ? `  inputs:
    browse:
      token:
        kind: "secret"
        name: "API_TOKEN"
  secrets:
    - "API_TOKEN"
`
    : ""
}  correlation:
    loadRunIdHeader: "x-capacitylab-load-run-id"
    profile: "capacitylab_target_telemetry"
    traceContext: "w3c"
`,
    "utf8",
  )
  const folder = readLoadFolder(dir)
  if (Result.isFailure(folder)) throw new Error(JSON.stringify(folder.failure))
  const compiled = compileExecutionSpec(folder.success, {
    target: "https://shop.example.com",
    rps: 10,
    durationSeconds: 30,
  })
  if (Result.isFailure(compiled)) throw new Error(compiled.failure)
  return { dir, compiled: compiled.success }
}

const sampleSummary = {
  requests: 300,
  failed_rate: 0,
  schema: "capacitylab.summary/2" as const,
  precision: "exact" as const,
  unsent_dispatch: 0,
  unsent_slot: 0,
  rps_actual: 10,
  duration_s: 30,
  latency_ms: { avg: 20, min: 5, med: 18, p90: 35, p95: 45, p99: 80, max: 120 },
  statuses: { "2xx": 300 },
  business_operations: 300,
  response_check_passed: 1,
}

describe("cloud-runner (--cloud)", () => {
  test("submits { spec, secrets } to POST /runs, polls to done and returns the summary", async () => {
    const { compiled } = compileFixture(true)
    const calls: Array<{ method: string; url: string; auth: string | null; idem: string | null; body?: any }> = []
    const statusesSeen: string[] = []
    let pollCount = 0

    const fakeFetch: FetchLike = async (input, init) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      const headers = new Headers(init?.headers)
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined
      calls.push({
        method,
        url,
        auth: headers.get("authorization"),
        idem: headers.get("idempotency-key"),
        body,
      })

      if (method === "POST" && url === "https://api.test/runs") {
        return Response.json(
          {
            id: "run-1",
            status: "starting",
            price: 1,
            summary: null,
            error: null,
            status_url: "https://api.test/runs/run-1",
            report_url: "https://api.test/reports/run-1",
          } satisfies CloudRunState,
          { status: 202 },
        )
      }
      if (method === "GET" && url === "https://api.test/runs/run-1") {
        pollCount += 1
        if (pollCount === 1) {
          return Response.json({
            id: "run-1",
            status: "running",
            price: 1,
            summary: null,
            error: null,
            status_url: "https://api.test/runs/run-1",
            report_url: "https://api.test/reports/run-1",
          })
        }
        return Response.json({
          id: "run-1",
          status: "done",
          price: 1,
          summary: sampleSummary,
          error: null,
          status_url: "https://api.test/runs/run-1",
          report_url: "https://api.test/reports/run-1",
        })
      }
      return new Response("not found", { status: 404 })
    }

    const result = await Effect.runPromise(
      runLoadInCloud({
        region: "fra",
        compiled,
        apiUrl: "https://api.test/",
        apiKey: "cl_test_key",
        idempotencyKey: "idem-123",
        env: { API_TOKEN: "secret-val-99" },
        pollIntervalMs: 5,
        fetchImpl: fakeFetch,
        onStatus: (s) => statusesSeen.push(s.status),
      }),
    )

    expect(runEnding(result.run).reason).toBe("passed")
    expect(result.run.status).toBe("done")
    expect(result.run.report_url).toBe("https://api.test/reports/run-1")
    expect(statusesSeen).toEqual(["starting", "running", "done"])
    expect(calls[0]).toMatchObject({
      method: "POST",
      url: "https://api.test/runs",
      auth: "Bearer cl_test_key",
      idem: "idem-123",
    })
    // The repository CLI sends the load plan; the engine runs it.
    expect(calls[0]!.body.spec.schema).toBe("capacitylab.load-plan/1")
    expect(calls[0]!.body.secrets).toEqual({ CAPACITYLAB_SECRET_0: "secret-val-99" })
    expect(result.run.summary).toEqual(sampleSummary)
  })

  test("fails with typed CloudRunnerError on 402/403/422 refusal without retrying", async () => {
    const { compiled } = compileFixture(false)
    let attempts = 0
    const fakeFetch: FetchLike = async () => {
      attempts += 1
      return Response.json({ error: { code: "host_not_allowed", message: "Хост не разрешён" } }, { status: 403 })
    }

    const exit = await Effect.runPromiseExit(
      runLoadInCloud({
        region: "fra",
        compiled,
        apiUrl: "https://api.test",
        apiKey: "cl_key",
        fetchImpl: fakeFetch,
      }),
    )
    expect(attempts).toBe(1)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const err = Cause.squash(exit.cause) as { _tag?: string; status?: number; code?: string; message?: string }
      expect(err._tag).toBe("CloudRunnerError")
      expect(err.status).toBe(403)
      expect(err.code).toBe("host_not_allowed")
      expect(err.message).toContain("host_not_allowed")
    }
  })

  test("interruption sends POST /runs/:id/stop best-effort", async () => {
    const { compiled } = compileFixture(false)
    const stopped: string[] = []
    const { promise: started, resolve: startedResolve } = Promise.withResolvers<void>()

    const fakeFetch: FetchLike = async (input, init) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      if (method === "POST" && url.endsWith("/runs")) {
        return Response.json(
          {
            id: "run-int",
            status: "starting",
            price: 1,
            summary: null,
            error: null,
            status_url: "https://api.test/runs/run-int",
            report_url: "https://api.test/reports/run-int",
          },
          { status: 202 },
        )
      }
      if (method === "POST" && url.endsWith("/runs/run-int/stop")) {
        stopped.push(url)
        return Response.json({
          id: "run-int",
          status: "stopped",
          price: 1,
          summary: null,
          error: null,
          status_url: "https://api.test/runs/run-int",
          report_url: null,
        })
      }
      return Response.json({
        id: "run-int",
        status: "running",
        price: 1,
        summary: null,
        error: null,
        status_url: "https://api.test/runs/run-int",
        report_url: "https://api.test/reports/run-int",
      })
    }

    const fiber = Effect.runFork(
      runLoadInCloud({
        region: "fra",
        compiled,
        apiUrl: "https://api.test",
        apiKey: "cl_key",
        pollIntervalMs: 5000,
        fetchImpl: fakeFetch,
        onStatus: () => startedResolve(),
      }),
    )

    await started
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(stopped).toEqual(["https://api.test/runs/run-int/stop"])
  })

  test("Ctrl+C while POST /runs is in flight still stops the run it creates", async () => {
    const { compiled } = compileFixture(false)
    const stopped: string[] = []
    const { promise: posted, resolve: postedResolve } = Promise.withResolvers<void>()
    const { promise: answer, resolve: answerPost } = Promise.withResolvers<void>()
    const run = {
      id: "run-race",
      status: "starting",
      price: 1,
      summary: null,
      error: null,
      status_url: "https://api.test/runs/run-race",
      report_url: "https://api.test/reports/run-race",
    }
    const fakeFetch: FetchLike = async (input, init) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      if (method === "POST" && url.endsWith("/runs")) {
        postedResolve()
        // The service is still starting the generator when the user presses Ctrl+C: it answers after that.
        await answer
        return Response.json(run, { status: 202 })
      }
      if (method === "POST" && url.endsWith("/runs/run-race/stop")) {
        stopped.push(url)
        return Response.json({ ...run, status: "stopped" })
      }
      return Response.json({ ...run, status: "running" })
    }
    const fiber = Effect.runFork(
      runLoadInCloud({
        region: "fra",
        compiled,
        apiUrl: "https://api.test",
        apiKey: "cl_key",
        pollIntervalMs: 5000,
        fetchImpl: fakeFetch,
      }),
    )
    await posted
    const interrupted = Effect.runPromise(Fiber.interrupt(fiber))
    answerPost()
    await interrupted
    expect(stopped).toEqual(["https://api.test/runs/run-race/stop"])
  })

  test("Ctrl+C during --wait-for-slot ends the wait at once and creates no run", async () => {
    const { compiled } = compileFixture(false)
    const calls: string[] = []
    const { promise: busy, resolve: busyResolve } = Promise.withResolvers<void>()
    const fakeFetch: FetchLike = async (input, init) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      calls.push(`${method} ${url}`)
      if (method === "POST" && url.endsWith("/runs")) {
        busyResolve()
        return Response.json({ error: { code: "host_busy", message: "busy", run_id: "run-other" } }, { status: 409 })
      }
      return Response.json({
        id: "run-other",
        status: "running",
        price: 1,
        summary: null,
        error: null,
        status_url: "",
        report_url: "",
      })
    }
    // Under TestClock nothing moves the clock: the interrupt returns only if it does not wait out a poll or a sleep.
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runLoadInCloud({
            region: "fra",
            compiled,
            apiUrl: "https://api.test",
            apiKey: "cl_key",
            waitForSlotMs: 60_000,
            fetchImpl: fakeFetch,
          }),
        )
        yield* Effect.promise(() => busy)
        yield* Fiber.interrupt(fiber)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(calls.filter((call) => call.startsWith("POST")).length).toBe(1)
  })

  test("missing API key or missing secret fails before making any HTTP call and never leaks values", async () => {
    const { compiled } = compileFixture(true)
    let called = false
    const fakeFetch: FetchLike = async () => {
      called = true
      return new Response("unexpected", { status: 500 })
    }

    const noKeyExit = await Effect.runPromiseExit(
      runLoadInCloud({
        region: "fra",
        compiled,
        apiUrl: "https://api.test",
        env: { API_TOKEN: "top-secret-do-not-leak" },
        fetchImpl: fakeFetch,
      }),
    )
    expect(called).toBe(false)
    expect(Exit.isFailure(noKeyExit)).toBe(true)
    if (Exit.isFailure(noKeyExit)) {
      const err = Cause.squash(noKeyExit.cause) as { _tag?: string; code?: string }
      expect(err._tag).toBe("CloudRunnerError")
      expect(err.code).toBe("missing_api_key")
      const msg = String(Cause.pretty(noKeyExit.cause))
      expect(msg).not.toContain("top-secret-do-not-leak")
    }

    const noSecretExit = await Effect.runPromiseExit(
      runLoadInCloud({
        region: "fra",
        compiled,
        apiUrl: "https://api.test",
        apiKey: "cl_super_secret_key",
        env: {},
        fetchImpl: fakeFetch,
      }),
    )
    expect(called).toBe(false)
    expect(Exit.isFailure(noSecretExit)).toBe(true)
    if (Exit.isFailure(noSecretExit)) {
      const msg = String(Cause.pretty(noSecretExit.cause))
      expect(msg).toContain("API_TOKEN")
      expect(msg).not.toContain("cl_super_secret_key")
    }
  })

  test("long runs: transient poll failures (network drop, 503, garbled body) are retried until done", async () => {
    const { compiled } = compileFixture(false)
    const warnings: string[] = []
    const stops: string[] = []
    let polls = 0
    const fakeFetch: FetchLike = async (input, init) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      if (method === "POST" && url.endsWith("/runs"))
        return Response.json(runState("run-long", "running"), { status: 202 })
      if (method === "POST") {
        stops.push(url)
        return Response.json(runState("run-long", "stopped"))
      }
      polls += 1
      if (polls === 1) throw new Error("socket hang up")
      if (polls === 2) return new Response("upstream down", { status: 503 })
      if (polls === 3) return new Response("<html>oops</html>", { status: 200 })
      return Response.json({ ...runState("run-long", "done"), summary: sampleSummary })
    }

    const { exit } = await runWithTestClock(
      runLoadInCloud({
        region: "fra",
        compiled,
        apiUrl: "https://api.test",
        apiKey: "cl_key",
        pollMaxIntervalMs: 10_000,
        fetchImpl: fakeFetch,
        onWarning: (message) => warnings.push(message),
      }),
    )
    expect(Exit.isSuccess(exit) && exit.value).toMatchObject({ detached: false, run: { status: "done" } })
    expect(polls).toBe(4)
    // Back-off from twice the poll interval (2 s), doubling up to the ceiling.
    expect(warnings).toEqual([
      expect.stringContaining("socket hang up; retrying in 4s"),
      expect.stringContaining("503"),
      expect.stringContaining("retrying in 10s"),
    ])
    expect(stops).toEqual([])
  })

  test("long runs: polling gives up after the outage window, says the run keeps going, and does not stop it", async () => {
    const { compiled } = compileFixture(false)
    const stops: string[] = []
    const fakeFetch: FetchLike = async (input, init) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      if (method === "POST" && url.endsWith("/runs"))
        return Response.json(runState("run-out", "running"), { status: 202 })
      if (method === "POST") stops.push(url)
      return new Response("bad gateway", { status: 502 })
    }

    const { exit, elapsedMs } = await runWithTestClock(
      runLoadInCloud({ region: "fra", compiled, apiUrl: "https://api.test", apiKey: "cl_key", fetchImpl: fakeFetch }),
      "10 seconds",
    )
    expect(Exit.isFailure(exit)).toBe(true)
    // The default outage window: 15 minutes of failed polls, then the back-off's last pause at most.
    expect(elapsedMs).toBeGreaterThanOrEqual(15 * 60_000)
    expect(elapsedMs).toBeLessThan(16 * 60_000)
    if (Exit.isFailure(exit)) {
      const err = Cause.squash(exit.cause) as { _tag?: string; code?: string; message?: string }
      expect(err._tag).toBe("CloudRunnerError")
      expect(err.code).toBe("poll_gave_up")
      expect(err.message).toContain("capacitylab-load status run-out --wait")
    }
    expect(stops).toEqual([])
  })

  test("definitive refusal while polling (404) fails at once without retries", async () => {
    const { compiled } = compileFixture(false)
    let polls = 0
    const fakeFetch: FetchLike = async (_input, init) => {
      if ((init?.method ?? "GET") === "POST") return Response.json(runState("run-404", "starting"), { status: 202 })
      polls += 1
      return Response.json({ error: { code: "not_found", message: "Нет такого прогона" } }, { status: 404 })
    }
    const exit = await Effect.runPromiseExit(
      runLoadInCloud({
        region: "fra",
        compiled,
        apiUrl: "https://api.test",
        apiKey: "cl_key",
        pollIntervalMs: 1,
        fetchImpl: fakeFetch,
      }),
    )
    expect(polls).toBe(1)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect((Cause.squash(exit.cause) as { code?: string }).code).toBe("not_found")
    }
  })

  test("--detach returns right after POST /runs without polling or stopping", async () => {
    const { compiled } = compileFixture(false)
    const calls: string[] = []
    const fakeFetch: FetchLike = async (input, init) => {
      calls.push(`${init?.method ?? "GET"} ${String(input)}`)
      return Response.json(runState("run-bg", "starting"), { status: 202 })
    }
    const result = await Effect.runPromise(
      runLoadInCloud({
        region: "fra",
        compiled,
        apiUrl: "https://api.test",
        apiKey: "cl_key",
        detach: true,
        fetchImpl: fakeFetch,
      }),
    )
    expect(result).toMatchObject({ detached: true, run: { id: "run-bg", status: "starting" } })
    expect(calls).toEqual(["POST https://api.test/runs"])
  })

  test("status, status --wait and stop address an existing run; interrupting --wait does not stop it", async () => {
    const calls: string[] = []
    let polls = 0
    const fakeFetch: FetchLike = async (input, init) => {
      const method = init?.method ?? "GET"
      const url = String(input)
      calls.push(`${method} ${url}`)
      if (method === "POST" && url.endsWith("/stop")) return Response.json(runState("run-bg", "stopped"))
      polls += 1
      return polls < 3
        ? Response.json(runState("run-bg", "running"))
        : Response.json({ ...runState("run-bg", "done"), summary: sampleSummary })
    }
    const ref = { runId: "run-bg", apiUrl: "https://api.test", apiKey: "cl_key", fetchImpl: fakeFetch }

    expect((await Effect.runPromise(getCloudRun(ref))).status).toBe("running")
    const waited = await Effect.runPromise(waitCloudRun({ ...ref, pollIntervalMs: 1 }))
    expect(waited).toMatchObject({ run: { status: "done", summary: sampleSummary } })
    expect((await Effect.runPromise(stopCloudRun(ref))).status).toBe("stopped")
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual(["POST https://api.test/runs/run-bg/stop"])

    calls.length = 0
    polls = -1000
    const fiber = Effect.runFork(waitCloudRun({ ...ref, pollIntervalMs: 5000 }))
    while (calls.length === 0) await sleep(1)
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(calls).toEqual(["GET https://api.test/runs/run-bg"])
  })

  test("stop waits while a Go run is stopping and returns the stopped run with its summary", async () => {
    const calls: string[] = []
    let gets = 0
    const fakeFetch: FetchLike = async (input, init) => {
      const method = init?.method ?? "GET"
      calls.push(`${method} ${String(input)}`)
      if (method === "POST") return Response.json(runState("run-go", "stopping"))
      gets += 1
      return gets < 2
        ? Response.json(runState("run-go", "stopping"))
        : Response.json({ ...runState("run-go", "stopped"), summary: sampleSummary })
    }
    const ref = {
      runId: "run-go",
      apiUrl: "https://api.test",
      apiKey: "cl_key",
      fetchImpl: fakeFetch,
      pollIntervalMs: 1,
    }
    const stopped = await Effect.runPromise(stopCloudRun(ref))
    expect(stopped).toMatchObject({ status: "stopped", summary: sampleSummary })
    expect(calls).toEqual([
      "POST https://api.test/runs/run-go/stop",
      "GET https://api.test/runs/run-go",
      "GET https://api.test/runs/run-go",
    ])
    // Past the wait it returns the run as it is.
    gets = -1000
    expect((await Effect.runPromise(stopCloudRun({ ...ref, stopWaitMs: 5 }))).status).toBe("stopping")
  })

  test("status --wait prints each closed stage once as the live progress grows, search decisions included", async () => {
    const s1 = {
      id: "s1",
      start_s: 0,
      duration_s: 21,
      rps: 10,
      requests: 160,
      failed: 0,
      p95_ms: 21.46,
      verdict: "pass",
      end: "pass",
      decision: { stage: "s1", start_s: 0, rps: 10, outcome: "pass", next_rps: 20 },
    }
    const s2 = {
      id: "s2",
      start_s: 21,
      duration_s: 9,
      rps: 20,
      requests: 90,
      failed: 3,
      p95_ms: 310,
      verdict: "fail",
      end: "fail",
      decision: { stage: "s2", start_s: 21, rps: 20, outcome: "fail", next_rps: 15, pause_s: 10 },
    }
    const h1 = {
      id: "h1",
      start_s: 10,
      duration_s: 60,
      rps: 40,
      requests: 2000,
      failed: 0,
      p95_ms: 30,
      verdict: "pass",
      end: "unstable",
    }
    // A future outcome of the engine does not break the answer: it prints as it is.
    const h2 = {
      id: "h2",
      start_s: 80,
      duration_s: 20,
      rps: 60,
      requests: 1000,
      failed: 0,
      p95_ms: 30,
      verdict: "brand_new",
      end: "pass",
    }
    const answers = [[], [s1], [s1], [s1, s2], [s1, s2, h1, h2]]
    let gets = 0
    const fakeFetch: FetchLike = async () => {
      const stages = answers[Math.min(gets, answers.length - 1)]
      gets += 1
      return Response.json(
        gets > answers.length ? runState("run-live", "done") : { ...runState("run-live", "running"), stages },
      )
    }
    const { livePrinter } = await import("../live-view.js")
    const lines: string[] = []
    const error = console.error
    console.error = (line: string) => lines.push(line)
    try {
      await Effect.runPromise(
        waitCloudRun({
          runId: "run-live",
          apiUrl: "https://api.test",
          apiKey: "cl_key",
          fetchImpl: fakeFetch,
          pollIntervalMs: 1,
          onProgress: livePrinter({ mode: "log" }).update,
        }),
      )
    } finally {
      console.error = error
    }
    expect(lines).toEqual([
      "  stage s1 at 0 s, 10 it/s: pass -> 20 it/s (160 answers, p95 21.5 ms)",
      "  stage s2 at 21 s, 20 it/s: fail -> 10 s pause, 15 it/s (90 answers, p95 310 ms, 3 failed)",
      "  stage h1 at 10 s, 40 it/s: inconclusive (unstable) after 60 s (2000 answers, p95 30 ms)",
      "  stage h2 at 80 s, 60 it/s: brand_new after 20 s (1000 answers, p95 30 ms)",
    ])
  })

  test("auto-sized VUs follow the rate, up to the 10,000 a generator machine holds", () => {
    const { dir } = compileFixture(false)
    const folder = readLoadFolder(dir)
    if (Result.isFailure(folder)) throw new Error(JSON.stringify(folder.failure))
    const maxVUsAt = (rps: number) => {
      const compiled = compileExecutionSpec(folder.success, {
        target: "https://shop.example.com",
        rps,
        durationSeconds: 10_800,
      })
      if (Result.isFailure(compiled)) throw new Error(compiled.failure)
      return compiled.success.workflows.reduce((sum, wf) => sum + wf.maxVUs, 0)
    }
    expect(maxVUsAt(100)).toBe(400)
    expect(maxVUsAt(1000)).toBe(4000)
    expect(maxVUsAt(3000)).toBe(10_000)
  })
})

describe("feedback", () => {
  test("feedback sends { message, run_id } with the key and returns the id; feedback-status reads the reply", async () => {
    const calls: Array<{ method: string; url: string; auth: string | null; body?: any }> = []
    const item = (status: string, reply: string | null) => ({
      id: "fb_abc",
      status,
      source: "agent",
      run_id: "run-1",
      message: "stuck",
      reply,
      created_at: "2026-12-03T00:00:00.000Z",
      updated_at: "2026-12-03T00:00:00.000Z",
      status_url: "https://api.test/feedback/fb_abc",
    })
    const fakeFetch: FetchLike = async (input, init) => {
      const method = init?.method ?? "GET"
      calls.push({
        method,
        url: String(input),
        auth: new Headers(init?.headers).get("authorization"),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      })
      return method === "POST"
        ? Response.json(item("open", null), { status: 201 })
        : Response.json(item("answered", "fixed"))
    }
    const ref = { apiUrl: "https://api.test", apiKey: "cl_key", fetchImpl: fakeFetch }

    const sent = await Effect.runPromise(sendCloudFeedback({ ...ref, message: "stuck", runId: "run-1" }))
    expect(sent).toMatchObject({ id: "fb_abc", status: "open" })
    const read = await Effect.runPromise(getCloudFeedback({ ...ref, feedbackId: "fb_abc" }))
    expect(read).toMatchObject({ status: "answered", reply: "fixed" })
    expect(calls).toEqual([
      {
        method: "POST",
        url: "https://api.test/feedback",
        auth: "Bearer cl_key",
        body: { message: "stuck", run_id: "run-1" },
      },
      { method: "GET", url: "https://api.test/feedback/fb_abc", auth: "Bearer cl_key", body: undefined },
    ])
  })

  test("a refused feedback (404) is a typed CloudRunnerError", async () => {
    const fakeFetch: FetchLike = async () =>
      Response.json({ error: { code: "feedback_not_found", message: "нет" } }, { status: 404 })
    const exit = await Effect.runPromiseExit(
      getCloudFeedback({ apiUrl: "https://api.test", apiKey: "cl_key", feedbackId: "fb_x", fetchImpl: fakeFetch }),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect((Cause.squash(exit.cause) as { code?: string }).code).toBe("feedback_not_found")
  })
})

function runState(id: string, status: string): CloudRunState {
  return {
    id,
    status,
    price: 1,
    summary: null,
    error: null,
    status_url: `https://api.test/runs/${id}`,
    report_url: `https://api.test/reports/${id}`,
  }
}

test("--baseline sends baseline_run_id with the run", async () => {
  const { compiled } = compileFixture(false)
  let body: any
  const fakeFetch: FetchLike = async (_input, init) => {
    body = JSON.parse(String(init?.body))
    return Response.json(runState("run-b", "starting"), { status: 202 })
  }
  await Effect.runPromise(
    runLoadInCloud({
      region: "fra",
      compiled,
      apiUrl: "https://api.test",
      apiKey: "cl_key",
      detach: true,
      baselineRunId: "run-a",
      fetchImpl: fakeFetch,
    }),
  )
  expect(body.baseline_run_id).toBe("run-a")
})

test("--tag sends the run's tags; runs lists them with the tag filter and limit", async () => {
  const { compiled } = compileFixture(false)
  let body: any
  const submit: FetchLike = async (_input, init) => {
    body = JSON.parse(String(init?.body))
    return Response.json(runState("run-t", "starting"), { status: 202 })
  }
  await Effect.runPromise(
    runLoadInCloud({
      region: "fra",
      compiled,
      apiUrl: "https://api.test",
      apiKey: "cl_key",
      detach: true,
      tags: ["release", "v1.4.2"],
      fetchImpl: submit,
    }),
  )
  expect(body.tags).toEqual(["release", "v1.4.2"])
  // Every run says where its load comes from: the service has no default region.
  expect(body.region).toBe("fra")
  // Several regions go instead of one, never beside it.
  await Effect.runPromise(
    runLoadInCloud({
      regions: { fra: 60, iad: 40 },
      compiled,
      apiUrl: "https://api.test",
      apiKey: "cl_key",
      detach: true,
      fetchImpl: submit,
    }),
  )
  expect(body.regions).toEqual({ fra: 60, iad: 40 })
  expect("region" in body).toBe(false)

  let url = ""
  const listed = {
    ...runState("run-t", "done"),
    tags: ["release", "v1.4.2"],
    created_at: "2026-12-04T10:20:30.000Z",
    target: { origin: "https://shop.example.com", rps: 30, duration_s: 600, smoke: false },
    summary: {
      requests: 18000,
      failed_rate: 0.0012,
      schema: "capacitylab.summary/2" as const,
      precision: "exact" as const,
      unsent_dispatch: 0,
      unsent_slot: 0,
      rps_actual: 30,
      duration_s: 600,
      latency_ms: { avg: 50, min: 5, med: 40, p90: 90, p95: 120.4, p99: 300, max: 900 },
      statuses: { "2xx": 18000 },
    },
  }
  const list: FetchLike = async (input) => {
    url = String(input)
    // В списке — числа прогона, а полная сводка только у `GET /runs/<id>`.
    return Response.json({ runs: [{ ...listed, summary: null, result: { p95_ms: 120, failed_rate: 0.0012 } }] })
  }
  const { runs } = await Effect.runPromise(
    listCloudRuns({
      apiUrl: "https://api.test",
      apiKey: "cl_key",
      tags: ["release", "branch=main"],
      limit: 5,
      fetchImpl: list,
    }),
  )
  expect(url).toBe("https://api.test/runs?tag=release&tag=branch%3Dmain&limit=5")
  expect(describeListedRun(runs[0]!)).toBe(
    "2026-12-04 10:20 UTC  run-t  done  https://shop.example.com 30 it/s × 600s p95 120 ms, errors 0.12%  [release, v1.4.2]  https://api.test/reports/run-t",
  )
  // Сводка не summary/2 (прежний формат) — ответ не того Worker: CLI отказывает, а не гадает.
  const {
    schema: _schema,
    precision: _precision,
    unsent_dispatch: _dispatch,
    unsent_slot: _slot,
    ...legacy
  } = listed.summary
  const old: FetchLike = async () => Response.json({ runs: [{ ...listed, summary: { ...legacy, dropped: 900 } }] })
  await expect(
    Effect.runPromise(listCloudRuns({ apiUrl: "https://api.test", apiKey: "cl_key", limit: 5, fetchImpl: old })),
  ).rejects.toThrow("Unexpected response for the runs list")
})

test("--wait-for-slot: a 409 host_busy waits for that run, then retries with the same Idempotency-Key", async () => {
  const { compiled } = compileFixture(false)
  const posts: Array<string | null> = []
  let activePolls = 0
  const waited: Array<string | undefined> = []
  const fakeFetch: FetchLike = async (input, init) => {
    const url = String(input)
    const method = init?.method ?? "GET"
    if (method === "POST" && url === "https://api.test/runs") {
      posts.push(new Headers(init?.headers).get("idempotency-key"))
      if (posts.length === 1)
        return Response.json({ error: { code: "host_busy", message: "busy", run_id: "run-other" } }, { status: 409 })
      return Response.json(runState("run-new", "starting"), { status: 202 })
    }
    if (url === "https://api.test/runs/run-other") {
      activePolls += 1
      return Response.json(runState("run-other", activePolls < 2 ? "running" : "done"))
    }
    return new Response("not found", { status: 404 })
  }
  const result = await Effect.runPromise(
    runLoadInCloud({
      region: "fra",
      compiled,
      apiUrl: "https://api.test",
      apiKey: "cl_key",
      detach: true,
      idempotencyKey: "idem-slot",
      waitForSlotMs: 60_000,
      pollIntervalMs: 5,
      fetchImpl: fakeFetch,
      onWaitSlot: (id) => waited.push(id),
    }),
  )
  expect(result.run.id).toBe("run-new")
  expect(posts).toEqual(["idem-slot", "idem-slot"])
  expect(waited).toEqual(["run-other"])
  expect(activePolls).toBe(2)

  // Without --wait-for-slot the 409 is the answer.
  const busy: FetchLike = async () =>
    Response.json({ error: { code: "host_busy", message: "busy", run_id: "run-other" } }, { status: 409 })
  const refused = await Effect.runPromiseExit(
    runLoadInCloud({
      region: "fra",
      compiled,
      apiUrl: "https://api.test",
      apiKey: "cl_key",
      detach: true,
      fetchImpl: busy,
    }),
  )
  expect(Exit.isFailure(refused) && String(Cause.squash(refused.cause))).toContain("host_busy")
})

test("a run the generator cut short exits 1; pinning a baseline posts to /runs/:id/baseline", async () => {
  const { compiled } = compileFixture(false)
  const aborted: FetchLike = async (_input, init) =>
    (init?.method ?? "GET") === "POST"
      ? Response.json(runState("run-x", "starting"), { status: 202 })
      : Response.json({
          ...runState("run-x", "done"),
          summary: { ...sampleSummary, generator_abort: { exit_code: 108, refunded_credits: 2 } },
        })
  const result = await Effect.runPromise(
    runLoadInCloud({
      region: "fra",
      compiled,
      apiUrl: "https://api.test",
      apiKey: "cl_key",
      pollIntervalMs: 5,
      fetchImpl: aborted,
    }),
  )
  expect(runEnding(result.run)).toEqual({ reason: "generator_failed", legacy: 1 })

  let called: { url: string; method: string; auth: string | null } | undefined
  const pin: FetchLike = async (input, init) => {
    called = {
      url: String(input),
      method: init?.method ?? "GET",
      auth: new Headers(init?.headers).get("authorization"),
    }
    return Response.json({ target: "https://shop.example.com", run_id: "run-x", pinned_at: "2026-12-04T00:00:00.000Z" })
  }
  const pinned = await Effect.runPromise(
    pinCloudBaseline({ runId: "run-x", apiUrl: "https://api.test", apiKey: "cl_key", fetchImpl: pin }),
  )
  expect(pinned.target).toBe("https://shop.example.com")
  expect(called).toEqual({ url: "https://api.test/runs/run-x/baseline", method: "POST", auth: "Bearer cl_key" })
})

test("after a run the CLI says what it paid: the machine's minutes, the rest refunded", () => {
  const closed = (extra: Partial<CloudRunState>): CloudRunState => ({
    ...runState("run-x", "done"),
    price: 10,
    ...extra,
  })
  expect(chargeLine(closed({ refunded: 6 }))).toBe(
    "Charged 4 of 10 credits: the run paid for the minutes its machine ran, 6 refunded.",
  )
  expect(chargeLine(closed({ refunded: 0 }))).toBe("Charged 10 credits.")
  expect(chargeLine(closed({ refunded: 0, price: 1 }))).toBe("Charged 1 credit.")
  // The service writes the refund a few seconds after the result: an early end may still show none.
  for (const summary of [
    { ...sampleSummary, slo_stop: { breached: ["p95"] } },
    { ...sampleSummary, generator_abort: { exit_code: 108 } },
    { ...sampleSummary, setup: { ok: false } },
    { ...sampleSummary, target_stop: { reason: "no_response" as const } },
    // --adaptive-hold: a hold closed at 21 s of its 60.
    {
      ...sampleSummary,
      stages: [
        {
          id: "s1",
          duration_s: 21,
          start_rps: 10,
          target_rps: 10,
          requests: 210,
          business_operations: 210,
          failed_rate: 0,
          latency_ms: { med: 10, p95: 12, p99: 15 },
          adaptive_hold: { end: "pass" as const, min_s: 20, max_s: 60 },
        },
      ],
    },
  ])
    expect(chargeLine(closed({ refunded: 0, summary }))).toContain("Charged up to 10 credits: the refund")
  expect(chargeLine(closed({ status: "stopped", refunded: 8 }))).toContain("Charged 2 of 10 credits")
  expect(chargeLine(closed({ status: "failed", refunded: 10 }))).toContain("Charged 0 of 10 credits")
  // A running run has paid nothing yet; an older service does not say what it refunded.
  expect(chargeLine(closed({ status: "running", refunded: 0 }))).toBeUndefined()
  expect(chargeLine(closed({}))).toBeUndefined()
})

test("a run that stopped for want of a target says why and what to check", () => {
  expect(describeTargetStop({ reason: "no_response" })).toContain("no HTTP response to ten requests in a row")
  expect(describeTargetStop({ reason: "no_response" })).toContain("name and port point at your service")
  expect(describeTargetStop({ reason: "certificate" })).toContain("not valid for its name")
})
