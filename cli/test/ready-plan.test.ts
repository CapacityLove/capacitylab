// `run --plan` и `compile --explain`: план уходит байт в байт, отказы до сети, источники значений.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const root = mkdtempSync(join(tmpdir(), "capacitylab-plan-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const cli = join(import.meta.dir, "..", "cli.ts")
const load = join(root, "LOAD")
expect(Bun.spawnSync(["bun", cli, "init", load, "--app", "shop.example.com"]).exitCode).toBe(0)

const spawnCli = async (args: string[], options: { url?: string; stdin?: string } = {}) => {
  const child = Bun.spawn(["bun", cli, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: new Blob([options.stdin ?? ""]),
    env: {
      ...process.env,
      CAPACITYLAB_API_URL: options.url ?? "http://127.0.0.1:1",
      CAPACITYLAB_KEY: "cl_test_ready_plan_key",
    },
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { out, err, code }
}
const target = ["--target", "https://shop.example.com"]
const planFile = join(root, "plan.json")
const compiled = await spawnCli(["compile", load, ...target, "--rps", "7", "--duration", "20s", "--out", planFile])
expect(compiled.code, compiled.err).toBe(0)
const plan = JSON.parse(readFileSync(planFile, "utf8"))

/** Служба, которая принимает прогон и помнит его тело. */
async function accepted(args: string[], stdin?: string) {
  const bodies: Array<Record<string, any>> = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (request.method !== "POST" || url.pathname !== "/runs")
        return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 })
      bodies.push((await request.json()) as Record<string, any>)
      return Response.json(
        {
          id: "run_plan_1",
          status: "starting",
          price: 1,
          refunded: 0,
          tags: [],
          summary: null,
          error: null,
          status_url: `${url.origin}/runs/run_plan_1`,
          report_url: `${url.origin}/reports/run_plan_1`,
        },
        { status: 202 },
      )
    },
  })
  try {
    const ended = await spawnCli(args, {
      url: `http://localhost:${server.port}`,
      ...(stdin === undefined ? {} : { stdin }),
    })
    return { ...ended, bodies }
  } finally {
    server.stop(true)
  }
}

test("a plan from a file and from stdin is sent as the folder compiled it", async () => {
  const fromFile = await accepted(["run", "--plan", planFile, "--region", "fra", "--detach"])
  expect(fromFile.code, fromFile.err).toBe(0)
  expect(fromFile.bodies).toHaveLength(1)
  expect(fromFile.bodies[0]!["spec"]).toEqual(plan)
  expect(fromFile.bodies[0]!["client"].settings).toEqual([{ name: "source", value: "ready plan", source: "flag" }])
  expect(fromFile.err).toContain("Running a ready plan")
  const piped = await accepted(["run", "--plan", "-", "--region", "fra", "--detach"], JSON.stringify(plan))
  expect(piped.code, piped.err).toBe(0)
  expect(piped.bodies[0]!["spec"]).toEqual(plan)
}, 120_000)

test("what a plan already says cannot be changed, and a foreign plan is refused before the network", async () => {
  const refused = async (args: string[], stdin: unknown, words: string) => {
    const ended = await accepted(["run", ...args, "--region", "fra", "--detach"], JSON.stringify(stdin))
    expect(ended.err).toContain(words)
    expect(ended.code).toBe(2)
    expect(ended.bodies).toHaveLength(0)
  }
  await refused(["--plan", "-", "--rps", "9"], plan, "--rps")
  await refused(["--plan", "-", ...target], plan, "--target")
  await refused([load, "--plan", "-"], plan, "either a LOAD/ folder or --plan")
  await refused([], plan, "either a LOAD/ folder or --plan")
  await refused(["--plan", "-"], { ...plan, schema: "capacitylab.load-plan/9" }, "compile the folder again")
  await refused(["--plan", "-"], { ...plan, compilerVersion: "99.0.0" }, "99.0.0")
  await refused(["--plan", "-"], { ...plan, surprise: 1 }, "surprise")
}, 240_000)

test("--explain names the source of each value and what it replaced", async () => {
  const layered = join(root, "layered")
  expect(Bun.spawnSync(["bun", cli, "init", layered, "--app", "shop.example.com"]).exitCode).toBe(0)
  const scenario = join(layered, "scenario.arazzo.yaml")
  writeFileSync(
    scenario,
    readFileSync(scenario, "utf8").replace("\n  runs:\n", "\n  runs:\n    nightly: {rps: 50, duration: 10m}\n"),
  )
  const ended = await spawnCli([
    ...["compile", layered, ...target, "--profile", "nightly", "--rps", "80", "--explain", "--json"],
  ])
  expect(ended.code, ended.err).toBe(0)
  const values = JSON.parse(ended.out).data.values as Array<Record<string, any>>
  const rps = values.find(({ field }) => field === "rps")!
  expect(rps).toMatchObject({ value: "80", source: "--rps" })
  expect(rps["overridden"].map((other: { source: string }) => other.source)).toEqual(["profile nightly", "document"])
  expect(rps["overridden"][0].value).toBe("50")
  expect(values.find(({ field }) => field === "duration")).toMatchObject({ source: "profile nightly" })
}, 60_000)
