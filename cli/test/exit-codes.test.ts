import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EXIT_CODES, exitCodesTable } from "../exit-codes.js"

// 1.57: a row per cause, against a fake service.
const dir = mkdtempSync(join(tmpdir(), "capacitylab-exit-codes-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const load = join(dir, "LOAD")
const CLI = join(import.meta.dir, "..", "cli.ts")
expect(Bun.spawnSync(["bun", CLI, "init", load, "--app", "shop.example.com"]).exitCode).toBe(0)

const summary = (requests: number, failed: number, p95: number, extra: object) => ({
  schema: "capacitylab.summary/2",
  precision: "exact",
  requests,
  statuses: { "2xx": requests },
  failed_rate: failed,
  rps_actual: 10,
  duration_s: requests / 10,
  latency_ms: { avg: 50, min: 1, med: 40, p90: p95, p95, p99: p95, max: p95 },
  unsent_dispatch: 0,
  unsent_slot: 0,
  ...extra,
})
const GOOD = summary(10_000, 0, 100, {})
const SLOW = summary(10_000, 0, 912, {})
const FEW = summary(40, 0, 100, {})
const P95 = {
  stop_conditions: {
    windowSeconds: 20,
    conditions: [{ label: "p95", bounds: [{ metric: "latency", percentile: 95, maxMs: 800 }] }],
  },
}

type Service = (origin: string) => Response
const finished =
  (status: string, body: object | null, target: object = P95): Service =>
  (origin) =>
    Response.json({
      id: "run_1",
      status,
      price: 1,
      refunded: 0,
      tags: [],
      summary: body,
      error: null,
      status_url: `${origin}/runs/run_1`,
      report_url: null,
      target: { origin: "https://shop.example.com", ...target },
    })
const refusal =
  (status: number, code: string): Service =>
  () =>
    Response.json({ error: { code, message: "no" } }, { status })

async function cli(args: string[], service: Service) {
  const server = Bun.serve({ port: 0, fetch: (request) => service(new URL(request.url).origin) })
  try {
    const child = Bun.spawn(["bun", CLI, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, CAPACITYLAB_API_URL: `http://localhost:${server.port}`, CAPACITYLAB_KEY: "cl_test_exit" },
    })
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { code: await child.exited, out, err }
  } finally {
    server.stop(true)
  }
}
const lastLine = (out: string) => JSON.parse(out.trimEnd().split("\n").at(-1)!) as Record<string, unknown>

const run = ["run", load, "--target", "https://shop.example.com", "--region", "fra", "--smoke"]
const status = ["status", "run_1", "--wait"]
const CASES: ReadonlyArray<readonly [name: string, args: string[], service: Service, reason: string, legacy: number]> =
  [
    ["passed", status, finished("done", GOOD), "passed", 0],
    ["401", run, refusal(401, "invalid_key"), "refused", 1],
    ["no credits", run, refusal(402, "insufficient_credits"), "refused", 1],
    ["closed window", run, refusal(403, "outside_test_window"), "window_closed", 4],
    ["service down", run, refusal(502, "launch_failed"), "generator_failed", 1],
    ["setup", status, finished("done", { ...GOOD, setup: { ok: false } }), "setup_failed", 1],
    [
      "target",
      status,
      finished("done", { ...GOOD, target_stop: { reason: "unreachable", at_s: 3 } }),
      "target_down",
      1,
    ],
    ["generator", status, finished("done", { ...GOOD, generator_abort: { exit_code: 3 } }), "generator_failed", 1],
    [
      "a lost region wins over the gate",
      status,
      finished("done", { ...SLOW, regions: [{ region: "fra", lost: true }] }),
      "generator_failed",
      1,
    ],
    ["no requests", status, finished("done", summary(0, 0, 0, {})), "no_requests", 1],
    ["stopped in the cabinet", status, finished("stopped", GOOD), "stopped", 1],
    ["40 answers", status, finished("done", FEW), "not_measured", 1],
    ["slow", status, finished("done", SLOW), "gate_failed", 3],
    ["errors without a condition", status, finished("done", summary(10_000, 0.06, 100, {}), {}), "gate_failed", 3],
    ["errors below 5 %", status, finished("done", summary(10_000, 0.04, 100, {}), {}), "passed", 0],
    ["wrong flag", ["run", load, "--nope"], refusal(500, "unused"), "usage", 2],
    ["wrong LOAD/", ["run", join(dir, "none"), "--target", "https://a.example"], refusal(500, "unused"), "usage", 1],
  ]

for (const [name, args, service, reason, legacy] of CASES)
  test(`${name}: ${reason}`, async () => {
    const [now, before] = await Promise.all([
      cli([...args, "--fail-on-slo", "--json"], service),
      cli([...args, "--fail-on-slo", "--json", "--legacy-exit-codes"], service),
    ])
    const code = EXIT_CODES[reason as keyof typeof EXIT_CODES]
    expect({ code: now.code, err: now.code === code ? "" : now.err }).toEqual({ code, err: "" })
    expect(now.out.trimEnd().split("\n")).toHaveLength(1)
    expect(lastLine(now.out)).toMatchObject({ schema: "capacitylab.cli/1", reason, exit_code: code })
    expect(before.code).toBe(legacy)
    expect(lastLine(before.out)).toMatchObject({ reason, exit_code: legacy })
  }, 60_000)

test("without --fail-on-slo a slow run passes and prints no envelope", async () => {
  const plain = await cli(status, finished("done", SLOW))
  expect(plain.code).toBe(0)
  expect(plain.out).not.toContain("capacitylab.cli/1")
  const text = await cli([...status, "--fail-on-slo"], finished("done", SLOW))
  expect(text.out).toContain("Gate: FAILED")
  expect(lastLine(text.out)).toMatchObject({ run_id: "run_1", reason: "gate_failed", exit_code: 3 })
}, 60_000)

test("SIGINT: interrupted, with the envelope", async () => {
  const server = Bun.serve({ port: 0, fetch: (request) => finished("running", null)(new URL(request.url).origin) })
  try {
    const child = Bun.spawn(["bun", CLI, ...status, "--json"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, CAPACITYLAB_API_URL: `http://localhost:${server.port}`, CAPACITYLAB_KEY: "cl_test_exit" },
    })
    await Bun.sleep(1500)
    child.kill("SIGINT")
    expect(lastLine(await new Response(child.stdout).text())).toMatchObject({ reason: "interrupted", exit_code: 130 })
    expect(await child.exited).toBe(130)
  } finally {
    server.stop(true)
  }
}, 60_000)

test("a reader that takes one byte does not change the exit code", async () => {
  const server = Bun.serve({ port: 0, fetch: (request) => finished("done", SLOW)(new URL(request.url).origin) })
  try {
    const child = Bun.spawn(
      ["bash", "-c", `bun "$0" ${status.join(" ")} --fail-on-slo --json | head -c 1; echo " \${PIPESTATUS[0]}"`, CLI],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          CAPACITYLAB_API_URL: `http://localhost:${server.port}`,
          CAPACITYLAB_KEY: "cl_test_exit",
        },
      },
    )
    expect(await new Response(child.stdout).text()).toBe("{ 3\n")
  } finally {
    server.stop(true)
  }
}, 60_000)

test("help exit-codes prints every reason", async () => {
  const help = await cli(["help", "exit-codes"], refusal(500, "unused"))
  expect(help.code).toBe(0)
  expect(help.out).toBe(`${exitCodesTable()}\n`)
  for (const reason of Object.keys(EXIT_CODES)) expect(help.out).toContain(reason)
}, 60_000)
