// Старт по команде: `run --armed`, `start` и что они говорят.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cloudService } from "./cloud-service.js"

const root = mkdtempSync(join(tmpdir(), "capacitylab-armed-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const cli = join(import.meta.dir, "..", "cli.ts")
const dir = join(root, "LOAD")
expect(Bun.spawnSync(["bun", cli, "init", dir, "--app", "shop.example.com"]).exitCode).toBe(0)

const run = (...args: string[]) =>
  cloudService("blood", ["bun", cli, "run", dir, "--target", "https://shop.example.com", "--detach", ...args])
const LOAD = ["--region", "fra", "--rps", "5", "--duration", "1m"]

test("--armed просит у сервиса ожидание", async () => {
  const armed = await run("--cloud", ...LOAD, "--armed", "--max-wait", "5m")
  expect(armed.code, armed.err).toBe(0)
  expect(armed.bodies[0]!.armed).toEqual({ max_wait_s: 300 })
  // Ожидание вписывает в план сервис.
  expect(armed.bodies[0]!.spec.start).toBeUndefined()
  expect((await run("--cloud", ...LOAD, "--armed")).bodies[0]!.armed).toEqual({ max_wait_s: 600 })
}, 60_000)

test("срок без --armed, вне 30s…10m и вместе с программой — ошибка вызова до сети", async () => {
  for (const [args, said] of [
    [["--max-wait", "5m"], "--max-wait goes with --armed"],
    [["--armed", "--max-wait", "10s"], "30s to 10m"],
    [["--armed", "--max-wait", "11m"], "30s to 10m"],
    [["--armed", "--program"], "drop --program"],
  ] as const) {
    const refused = await run("--cloud", ...LOAD, ...args)
    expect([refused.code, refused.bodies]).toEqual([2, []])
    expect(refused.err).toContain(said)
  }
}, 60_000)

test("start называет момент и предупреждает о старых токенах setup", async () => {
  const at = Date.parse("2026-12-26T02:00:00.000Z")
  const iso = (ms: number) => new Date(ms).toISOString()
  const state = {
    id: "run_1",
    status: "armed",
    price: 11,
    refunded: 0,
    tags: [],
    summary: null,
    error: null,
    armed_until: iso(at + 200_000),
    status_url: "http://localhost/runs/run_1",
    target: { origin: "https://shop.example.com", armed: { max_wait_s: 600 } },
  }
  const server = Bun.serve({
    port: 0,
    fetch: (request) =>
      request.method === "POST"
        ? Response.json({ starts_at: iso(at) })
        : Response.json({ ...state, report_url: "http://localhost/reports/run_1" }),
  })
  const child = Bun.spawn(["bun", cli, "start", "run_1"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, CAPACITYLAB_API_URL: `http://localhost:${server.port}`, CAPACITYLAB_KEY: "cl_test_key" },
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  server.stop(true)
  expect(code, err).toBe(0)
  expect(out).toContain(`the load starts at ${iso(at)}`)
  expect(err).toContain("the setup ended 7 min before the start")
}, 60_000)
