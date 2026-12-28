import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import {
  clearCloudWindows,
  cloudMe,
  listCloudWindows,
  runLoadInCloud,
  setCloudWindows,
  type CloudRunState,
  type FetchLike,
} from "../cloud-runner.js"
import { compileExecutionSpec } from "../spec.js"
import { readLoadFolder } from "../folder.js"
import { Result } from "effect"

/** A whole `GET /me` answer (shared/api.ts): the CLI checks it against the schema, so a stub sends every required field. */
const meAnswer = (over: Record<string, unknown> = {}) => ({
  key_id: "k_test",
  label: "shop",
  balance: 42,
  allowed_hosts: [],
  host_proof: {
    line: "capacitylab-verify=k_test",
    file_path: "/.well-known/capacitylab-verify.txt",
    dns_name: "_capacitylab-verify",
  },
  max_rps: 50,
  max_duration_s: 600,
  max_concurrent_runs: 1,
  single_run_max_rps: 50,
  static_egress: false,
  private_reports: false,
  max_request_bytes: 1_000_000,
  max_workflows: 16,
  max_secrets: 8,
  active_runs: 0,
  active_rps: 0,
  baselines: [],
  windows: [],
  runs: [],
  schedules: [],
  ledger: [],
  ...over,
})
const doneRun = (id: string, proof: string) => ({
  id,
  status: "done",
  price: 1,
  summary: null,
  error: null,
  status_url: `https://api.test/runs/${id}`,
  report_url: null,
  target: { host_proofs: { "staging.shop.example.com": proof } },
})

const dir = mkdtempSync(join(tmpdir(), "capacitylab-windows-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const cli = (args: string[], env: Record<string, string> = {}) => {
  const result = Bun.spawnSync(["bun", join(import.meta.dir, "..", "cli.ts"), ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  })
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}
const load = join(dir, "LOAD")
expect(cli(["init", load, "--app", "shop.example.com"]).code).toBe(0)
const folder = readLoadFolder(load)
if (Result.isFailure(folder)) throw new Error("fixture")
const compiled = compileExecutionSpec(folder.success, {
  target: "https://shop.example.com",
  rps: 5,
  durationSeconds: 60,
})
if (Result.isFailure(compiled)) throw new Error("fixture")
const runState = (id: string, status: string): CloudRunState => ({
  id,
  status,
  price: 1,
  summary: null,
  error: null,
  status_url: `https://api.test/runs/${id}`,
  report_url: `https://api.test/reports/${id}`,
})

test("--wait-for-window: a closed window is waited for until next_window_start, then the same request starts", async () => {
  const posts: Array<string | null> = []
  const waited: string[] = []
  const opens = new Date(Date.now() + 50).toISOString()
  const fakeFetch: FetchLike = async (_input, init) => {
    posts.push(new Headers(init?.headers).get("idempotency-key"))
    return posts.length === 1
      ? Response.json(
          { error: { code: "outside_test_window", message: "closed", next_window_start: opens } },
          { status: 403 },
        )
      : Response.json(runState("run-w", "starting"), { status: 202 })
  }
  const result = await Effect.runPromise(
    runLoadInCloud({
      region: "fra",
      compiled: compiled.success,
      apiUrl: "https://api.test",
      apiKey: "cl_key",
      detach: true,
      idempotencyKey: "idem-w",
      waitForWindowMs: 60_000,
      windowMarginMs: 10,
      fetchImpl: fakeFetch,
      onWaitWindow: (at) => waited.push(at),
    }),
  )
  expect(result.run.id).toBe("run-w")
  expect(posts).toEqual(["idem-w", "idem-w"])
  expect(waited).toEqual([opens])
})

test("the windows calls set, list and clear a host's windows, each answer checked against the API", async () => {
  const calls: Array<{ method: string; url: string; body?: unknown }> = []
  const fakeFetch: FetchLike = async (input, init) => {
    const method = init?.method ?? "GET"
    calls.push({ method, url: String(input), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) })
    if (method === "GET")
      return Response.json(
        meAnswer({ windows: [{ host: "prod.example.com", tz: "UTC", windows: [], open_now: true }] }),
      )
    if (method === "PUT")
      return Response.json({
        host: "prod.example.com",
        tz: "Europe/Moscow",
        windows: [{ days: "mon,tue,wed,thu,fri", from: "01:00", to: "05:00" }],
        open_now: false,
      })
    return Response.json({ host: "prod.example.com", removed: true })
  }
  const connection = { apiUrl: "https://api.test", apiKey: "cl_key", fetchImpl: fakeFetch }
  const set = await Effect.runPromise(
    setCloudWindows({
      ...connection,
      host: "prod.example.com",
      tz: "Europe/Moscow",
      windows: [{ days: "mon-fri", from: "01:00", to: "05:00" }],
    }),
  )
  const listed = await Effect.runPromise(listCloudWindows(connection))
  const cleared = await Effect.runPromise(clearCloudWindows({ ...connection, host: "prod.example.com" }))
  expect(calls).toEqual([
    {
      method: "PUT",
      url: "https://api.test/me/windows/prod.example.com",
      body: { tz: "Europe/Moscow", windows: [{ days: "mon-fri", from: "01:00", to: "05:00" }] },
    },
    { method: "GET", url: "https://api.test/me" },
    { method: "DELETE", url: "https://api.test/me/windows/prod.example.com" },
  ])
  expect(set.open_now).toBe(false)
  expect(listed).toEqual([{ host: "prod.example.com", tz: "UTC", windows: [], open_now: true }])
  expect(cleared).toEqual({ host: "prod.example.com", removed: true })
})

test("the CLI: a closed window exits 4 without starting; window --allow sends the parsed windows", async () => {
  const seen: Array<{ method: string; path: string; body?: unknown; auth?: string | null }> = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = request.method === "GET" || request.method === "DELETE" ? undefined : await request.json()
      seen.push({
        method: request.method,
        path: url.pathname,
        ...(body === undefined ? {} : { body }),
        ...(url.pathname === "/me" ? { auth: request.headers.get("authorization") } : {}),
      })
      if (url.pathname === "/me")
        return Response.json(meAnswer({ runs: [doneRun("r_2", "file"), doneRun("r_1", "dns")] }))
      if (url.pathname === "/runs")
        return Response.json(
          {
            error: {
              code: "outside_test_window",
              message: "Сейчас на shop.example.com нельзя давать нагрузку",
              next_window_start: "2026-12-07T01:00:00.000Z",
            },
          },
          { status: 403 },
        )
      return Response.json({
        host: "shop.example.com",
        tz: "Europe/Moscow",
        windows: [{ days: "mon,tue,wed,thu,fri", from: "01:00", to: "05:00" }],
        open_now: false,
      })
    },
  })
  // The stub answers on this thread, so the CLI runs as an async child process.
  const env = { ...process.env, CAPACITYLAB_KEY: "cl_test", CAPACITYLAB_API_URL: `http://localhost:${server.port}` }
  const cliAsync = async (args: string[]) => {
    const child = Bun.spawn(["bun", join(import.meta.dir, "..", "cli.ts"), ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env,
    })
    return {
      code: await child.exited,
      out: await new Response(child.stdout).text(),
      err: await new Response(child.stderr).text(),
    }
  }
  try {
    const run = await cliAsync([
      "run",
      load,
      "--target",
      "https://shop.example.com",
      "--rps",
      "5",
      "--duration",
      "60s",
      "--cloud",
      "--region",
      "fra",
    ])
    expect(run.code).toBe(4)
    expect(run.err).toContain("test window is closed (exit 4)")
    const set = await cliAsync([
      "window",
      "shop.example.com",
      "--allow",
      "mon-fri 01:00-05:00; sat,sun 00:00-24:00",
      "--tz",
      "Europe/Moscow",
    ])
    expect(set.code).toBe(0)
    expect(set.out).toContain("shop.example.com: mon,tue,wed,thu,fri 01:00-05:00 (Europe/Moscow) — closed now")
    expect(seen.find((call) => call.method === "PUT")).toEqual({
      method: "PUT",
      path: "/me/windows/shop.example.com",
      body: {
        tz: "Europe/Moscow",
        windows: [
          { days: "mon-fri", from: "01:00", to: "05:00" },
          { days: "sat,sun", from: "00:00", to: "24:00" },
        ],
      },
    })
    expect((await cliAsync(["window", "shop.example.com", "--allow", "weekdays at night"])).code).toBe(2)
    // `me` with the key only in the --secrets-file: the CLI sends it, and prints the proof line.
    const secrets = join(dir, ".client.env")
    writeFileSync(secrets, "CAPACITYLAB_KEY=cl_from_file\nSHOP_TEST_PASSWORD=x\n")
    const { CAPACITYLAB_KEY: _ignored, ...withoutKey } = env
    const child = Bun.spawn(["bun", join(import.meta.dir, "..", "cli.ts"), "me", "--secrets-file", secrets], {
      stdout: "pipe",
      stderr: "pipe",
      env: withoutKey,
    })
    expect(await child.exited).toBe(0)
    const out = await new Response(child.stdout).text()
    expect(out).toContain("Key k_test (shop): 42 credits")
    expect(out).toContain("host proof line: capacitylab-verify=k_test")
    // "none" pre-approved must not read as "the host is not proven": say how to go on.
    expect(out).toContain("pre-approved hosts: none (any other host works once it publishes the proof line below)")
    expect(out).toContain("every run checks the line when it starts")
    expect(out).toContain(
      "Just start with the smoke: capacitylab-load run ./LOAD --target https://<host> --smoke --cloud",
    )
    expect(out).toContain("hosts recent runs proved with the line: staging.shop.example.com (file, run r_2)")
    expect(seen.find((call) => call.path === "/me")?.auth).toBe("Bearer cl_from_file")
  } finally {
    server.stop(true)
  }
}, 30_000) // spawns the CLI five times: slow on a busy machine

test("the CLI: a key with static egress may leave the region out; it goes from its first static egress region", async () => {
  let staticEgress = true
  const posted: unknown[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/me")
        return Response.json(
          meAnswer({ static_egress: staticEgress, ...(staticEgress ? { static_egress_regions: ["fra", "ams"] } : {}) }),
        )
      if (url.pathname === "/runs") {
        posted.push(await request.json())
        return Response.json(
          { error: { code: "outside_test_window", message: "closed", next_window_start: "2026-12-07T01:00:00.000Z" } },
          { status: 403 },
        )
      }
      return new Response("not found", { status: 404 })
    },
  })
  const env = { ...process.env, CAPACITYLAB_KEY: "cl_test", CAPACITYLAB_API_URL: `http://localhost:${server.port}` }
  const cliAsync = async (args: string[]) => {
    const child = Bun.spawn(["bun", join(import.meta.dir, "..", "cli.ts"), ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env,
    })
    return {
      code: await child.exited,
      out: await new Response(child.stdout).text(),
      err: await new Response(child.stderr).text(),
    }
  }
  try {
    const run = await cliAsync(["run", load, "--target", "https://shop.example.com", "--smoke"])
    expect(run.err).toContain("No region given: the run goes from fra (static egress).")
    expect(run.err).toContain("region fra")
    expect(run.code).toBe(4)
    expect(posted).toHaveLength(1)
    expect((posted[0] as { region?: string }).region).toBe("fra")
    // Any other key still refuses before POST /runs.
    staticEgress = false
    const plain = await cliAsync(["run", load, "--target", "https://shop.example.com", "--smoke"])
    expect(plain.code).toBe(2)
    expect(plain.err).toContain("no region")
    expect(posted).toHaveLength(1)
  } finally {
    server.stop(true)
  }
}, 30_000)

test("cloudMe: the answer is checked against the API's schema, a broken one is an error and not a half-read key", async () => {
  const connection = (body: unknown) => ({
    apiUrl: "https://api.test",
    apiKey: "cl_key",
    fetchImpl: (async () => Response.json(body)) as FetchLike,
  })
  const me = await Effect.runPromise(
    cloudMe(connection(meAnswer({ static_egress: true, static_egress_regions: ["fra"] }))),
  )
  expect(me.single_run_max_rps).toBe(50)
  expect(me.static_egress_regions).toEqual(["fra"])
  const broken = await Effect.runPromise(Effect.result(cloudMe(connection({ ...meAnswer(), max_rps: "50" }))))
  expect(Result.isFailure(broken)).toBe(true)
})
