import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { planDigestOf } from "../../shared/plan-digest.js"
import { parseCredits } from "../price.js"

// 6.20: the limits of a key and the agreed price and plan, from the command line to the request.
const dir = mkdtempSync(join(tmpdir(), "capacitylab-guardrails-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const load = join(dir, "LOAD")
const CLI = join(import.meta.dir, "..", "cli.ts")
expect(Bun.spawnSync(["bun", CLI, "init", load, "--app", "shop.example.com"]).exitCode).toBe(0)

type Sent = { method: string; path: string; body: any }
/** The service: judges the digest as src/run-launch.ts does and refuses everything else as too dear. */
async function cli(...args: string[]) {
  const sent: Sent[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      const body: any = request.method === "POST" ? await request.json() : undefined
      if (request.method === "POST") sent.push({ method: request.method, path: pathname, body })
      if (pathname === "/keys") {
        const { label, scopes, ...rest } = body
        const limits = {
          max_run_credits: null,
          max_day_credits: null,
          max_month_credits: null,
          max_rps: null,
          allowed_hosts: null,
          ...rest,
        }
        return Response.json(
          {
            id: "ak_1",
            label,
            scopes,
            hint: "abcd",
            main: false,
            expires_at: null,
            revoked_at: null,
            last_used_at: null,
            created_at: "2026-12-25T00:00:00Z",
            limits,
            key: "cl_secret",
          },
          { status: 201 },
        )
      }
      const digest = body?.spec === undefined ? undefined : await planDigestOf(body.spec)
      const changed = body?.expected_plan_digest !== undefined && body.expected_plan_digest !== digest
      return changed
        ? Response.json(
            { error: { code: "plan_changed", message: "The plan is not the one agreed on" } },
            { status: 409 },
          )
        : Response.json({ error: { code: "price_over_max", message: "The run costs 9 credits" } }, { status: 422 })
    },
  })
  try {
    const child = Bun.spawn(["bun", CLI, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, CAPACITYLAB_API_URL: `http://localhost:${server.port}`, CAPACITYLAB_KEY: "cl_test_guard" },
    })
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { code: await child.exited, out, err, sent }
  } finally {
    server.stop(true)
  }
}
const plan = ["--target", "https://shop.example.com", "--rps", "5", "--duration", "60s"]

test("keys create sends the limits and says who changes them", async () => {
  const made = await cli(
    ...["keys", "create", "--label", "ci-agent", "--scope", "runs:write"],
    ...["--max-run", "2usd", "--max-day", "100", "--max-rps", "50", "--host", "stage.example.com"],
    ...["--host", "*.dev.example.com"],
  )
  expect(made.err).not.toContain("rror")
  expect(made.sent[0]!.body).toEqual({
    label: "ci-agent",
    scopes: ["runs:write"],
    max_run_credits: 40,
    max_day_credits: 100,
    max_rps: 50,
    allowed_hosts: ["stage.example.com", "*.dev.example.com"],
  })
  expect(made.out).toContain("Limits: 40 credits ($2.00) a run, 100 credits ($5.00) a day, 50 rps")
  const plain = await cli("keys", "create", "--label", "x", "--scope", "runs:read")
  expect(plain.sent[0]!.body).toEqual({ label: "x", scopes: ["runs:read"] })
})

test("run sends the agreed price and plan only when they are given; a refusal ends with 8", async () => {
  const plain = await cli("run", load, ...plan, "--region", "fra")
  expect(Object.keys(plain.sent[0]!.body)).not.toContain("max_price_credits")
  expect(Object.keys(plain.sent[0]!.body)).not.toContain("expected_plan_digest")
  const compiled = await cli("compile", load, ...plan)
  const digest = /sha256:[0-9a-f]{64}/u.exec(compiled.err)![0]
  const run = ["run", load, ...plan, "--region", "fra", "--max-price", "8", "--expect-digest", digest]
  const dear = await cli(...run)
  expect([dear.code, dear.sent[0]!.body.max_price_credits, dear.sent[0]!.body.expected_plan_digest]).toEqual([
    8,
    8,
    digest,
  ])
  expect(dear.err).toContain("price_over_max")
  // Another rate is another plan, and so is one character of the scenario; a comment runs the same.
  const faster = await cli(...run.map((arg) => (arg === "5" ? "6" : arg)))
  expect([faster.code, faster.err.includes("plan_changed")]).toEqual([8, true])
  const file = join(load, "scenario.arazzo.yaml")
  const before = readFileSync(file, "utf8")
  writeFileSync(file, before.replace("$statusCode == 200", "$statusCode == 201"))
  const edited = await cli(...run)
  writeFileSync(file, before)
  expect([edited.code, edited.err.includes("plan_changed")]).toEqual([8, true])
})

test("credits and dollars", () => {
  const of = (raw: string) => {
    const parsed = parseCredits(raw)
    return parsed._tag === "Success" ? parsed.success : "refused"
  }
  expect(["10", "2usd", "$2", "0.15usd", "0.07usd", "0"].map(of)).toEqual([10, 40, 40, 3, 1, 0])
  expect(["", "1.5", "-1", "ten", "2 eur"].map(of)).toEqual(Array(5).fill("refused"))
})
