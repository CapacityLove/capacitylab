// 6.21 authoring.mcp-server: the protocol by hand, line by line, against the CLI and a service in this process.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { planDigestOf } from "../../shared/plan-digest.js"
import { ANSWER_BYTES_MAX, partsOf } from "../mcp/tools.js"
import { me } from "./cloud-service.js"

const base = mkdtempSync(join(tmpdir(), "capacitylab-mcp-"))
const root = join(base, "project")
const CLI = join(import.meta.dir, "../cli.ts")
const SECRET = "hunter2-of-the-shop"
const asked: string[] = []
let sent: Record<string, any> | undefined
const summary = {
  schema: "capacitylab.summary/2",
  precision: "exact",
  requests: 10_000,
  // Больше одного ответа: 25 КБ.
  statuses: Object.fromEntries(Array.from({ length: 2000 }, (_, at) => [`${200 + (at % 300)} «часть ${at}»`, 10])),
  failed_rate: 0,
  rps_actual: 10,
  duration_s: 1000,
  latency_ms: { avg: 50, min: 1, med: 40, p90: 100, p95: 100, p99: 100, max: 100 },
  unsent_dispatch: 0,
  unsent_slot: 0,
}
const run = (status: string) => ({
  id: "run_1",
  status,
  price: 2,
  refunded: 0,
  tags: [],
  summary: status === "done" ? summary : null,
  error: null,
  status_url: "http://127.0.0.1/runs/run_1",
  report_url: null,
  target: { origin: "https://shop.example.com" },
})
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url)
    asked.push(`${request.method} ${pathname}`)
    if (pathname === "/me") return Response.json(me())
    if (pathname === "/plans/preview") {
      const { spec } = (await request.json()) as { spec: unknown }
      return Response.json({
        digest: "sha256:1",
        request_kept: true,
        url: "https://capacitylab.dev/p/p1",
        price: 2,
        expires_at: "2027-01-01T00:00:00.000Z",
        plan_digest: await planDigestOf(spec),
      })
    }
    if (request.method === "POST" && pathname === "/runs") {
      const body = (await request.json()) as Record<string, any>
      // Сверяет сервис, до списания: как настоящий.
      if ((await planDigestOf(body["spec"])) !== body["expected_plan_digest"])
        return Response.json({ error: { code: "plan_changed", message: "another plan" } }, { status: 409 })
      sent = body
      return Response.json(run("starting"), { status: 202 })
    }
    if (pathname === "/runs/run_1") return Response.json(run("done"))
    if (pathname === "/runs/run_1/stop") return Response.json(run("done"))
    if (pathname === "/runs") return Response.json({ runs: [run("done")], next_cursor: null })
    if (pathname === "/cli")
      return Response.json({
        latest: "0.0.1",
        minimum: "0.0.1",
        install: "",
        update: "",
        regions: ["fra"],
        region_list: [{ code: "fra", city: "Frankfurt", static_egress: true }],
      })
    return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 })
  },
})

type Reply = { id?: number; result?: any; error?: { code: number; message: string } }
/** One server: requests go out as lines, answers come back by id. */
function serve(env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, CLI, "mcp", "serve", "--root", root], {
    cwd: base,
    env: { PATH: process.env["PATH"] ?? "", HOME: base, XDG_CONFIG_HOME: join(base, "config"), ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const lines: string[] = []
  const waiting = new Map<number, (reply: Reply) => void>()
  const reading = (async () => {
    let rest = ""
    const decoder = new TextDecoder()
    for await (const chunk of child.stdout) {
      rest += decoder.decode(chunk, { stream: true })
      const whole = rest.split("\n")
      rest = whole.pop()!
      for (const line of whole) {
        lines.push(line)
        const reply = JSON.parse(line) as Reply
        if (reply.id !== undefined) waiting.get(reply.id)?.(reply)
      }
    }
  })()
  let id = 0
  const write = (message: object) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
    void child.stdin.flush()
  }
  const ask = (method: string, params: object = {}) => {
    const { promise, resolve } = Promise.withResolvers<Reply>()
    id += 1
    waiting.set(id, resolve)
    write({ id, method, params })
    return promise
  }
  const start = async () => {
    const hello = await ask("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    })
    write({ method: "notifications/initialized" })
    return hello
  }
  const call = async (name: string, args: object = {}) => {
    const { result, error } = await ask("tools/call", { name, arguments: args })
    if (error !== undefined) throw new Error(error.message)
    const texts = (result.content as { text: string }[]).map(({ text }) => text)
    return { isError: result.isError === true, texts, value: texts.length === 1 ? JSON.parse(texts[0]!) : undefined }
  }
  const close = async () => {
    void child.stdin.end()
    const code = await child.exited
    await reading
    return { code, lines, err: await new Response(child.stderr).text() }
  }
  return { ask, start, call, close, write, last: () => id }
}

const KEY = `ck_${"a".repeat(40)}`
const online = serve({ CAPACITYLAB_API_URL: server.url.origin, CAPACITYLAB_KEY: KEY })
const offline = serve({ CAPACITYLAB_API_URL: "http://127.0.0.1:9" })

beforeAll(async () => {
  mkdirSync(join(root, "LOAD/data"), { recursive: true })
  mkdirSync(join(base, "outside"))
  writeFileSync(join(base, "outside/users.csv"), "email\na@example.com\n")
  writeFileSync(join(base, "outside.har"), "{}")
  writeFileSync(join(root, "keys.env"), `SHOP_PASSWORD=${SECRET}\n`)
  writeFileSync(
    join(root, "LOAD/README.md"),
    '---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "s.arazzo.yaml"\nopenapi:\n  kind: "none"\nsecrets: [SHOP_PASSWORD]\n---\n\nShop.\n',
  )
  writeFileSync(
    join(root, "LOAD/s.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: "Shop", version: "1"}
sourceDescriptions:
  - {name: target, url: "./openapi.yaml", type: openapi}
workflows:
  - workflowId: login
    summary: "Log in"
    inputs: {type: object, properties: {password: {type: string}}}
    steps:
      - stepId: login
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1login/post"
        requestBody: {contentType: "application/json", payload: {password: "$inputs.password"}}
        successCriteria: [{condition: "$statusCode == 200"}]
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  region: "fra"
  model: {kind: open, nominalRate: 5}
  mix: {login: 1}
  objective: {kind: none}
  units: {login: {one: login, many: logins}}
  inputs: {login: {password: {kind: secret, name: SHOP_PASSWORD}}}
  secrets: [SHOP_PASSWORD]
  correlation: {loadRunIdHeader: "x-capacitylab-load-run-id", profile: "capacitylab_target_telemetry", traceContext: "w3c"}
`,
  )
  writeFileSync(
    join(root, "openapi.json"),
    JSON.stringify({
      openapi: "3.0.0",
      info: { title: "Shop", version: "1" },
      servers: [{ url: "https://shop.example.com" }],
      paths: { "/items": { get: { operationId: "items", responses: { "200": { description: "ok" } } } } },
    }),
  )
  await Promise.all([online.start(), offline.start()])
})
afterAll(async () => {
  void server.stop(true)
  rmSync(base, { recursive: true, force: true })
})

const load = { folder: "LOAD", target: ["https://shop.example.com"], rps: 5, duration: "30s" }

test("twelve tools, honest about what they change, within 6 000 tokens", async () => {
  const { result } = await online.ask("tools/list")
  const tools = result.tools as { name: string; annotations: Record<string, boolean>; inputSchema: any }[]
  expect(tools.map(({ name }) => name).toSorted()).toEqual([
    "check",
    "compare",
    "describe",
    "docs",
    "estimate",
    "import",
    "regions",
    "run",
    "run_status",
    "run_stop",
    "run_summary",
    "runs",
  ])
  const changing = tools.filter(({ annotations }) => !annotations["readOnlyHint"]).map(({ name }) => name)
  expect(changing.toSorted()).toEqual(["estimate", "import", "run", "run_stop"])
  expect(tools.filter(({ annotations }) => annotations["destructiveHint"]).map(({ name }) => name)).toEqual([
    "run",
    "run_stop",
  ])
  const needed = tools.find(({ name }) => name === "run")!.inputSchema.required
  expect(needed).toEqual(expect.arrayContaining(["folder", "max_price_usd", "plan_digest"]))
  // Три знака на токен — с запасом: в JSON с английским текстом их около четырёх.
  expect(JSON.stringify(tools).length / 3).toBeLessThan(6000)
})

test("without a key and a network: check, describe, import and docs", async () => {
  const checked = await offline.call("check", { folder: "LOAD" })
  expect([checked.isError, checked.value.data.workflows]).toEqual([false, [{ id: "login", steps: 1 }]])
  expect((await offline.call("describe", load)).value.data.description).toBeDefined()
  const imported = await offline.call("import", { file: "openapi.json", out: "FROM-API" })
  expect([imported.isError, existsSync(join(root, "FROM-API/README.md"))], imported.texts.join()).toEqual([false, true])
  expect((await offline.call("docs", { guide: "load-format", section: "9.1" })).value.data.markdown).toContain("9.1")
  const estimate = await offline.call("estimate", load)
  expect([estimate.isError, typeof estimate.value.error.code]).toEqual([true, "string"])
}, 60_000)

test("a wrong folder is an error with its issues", async () => {
  mkdirSync(join(root, "BAD"), { recursive: true })
  writeFileSync(join(root, "BAD/README.md"), "no front matter")
  const { isError, value } = await offline.call("check", { folder: "BAD" })
  expect([isError, typeof value.error.code, value.data.issues.length > 0]).toEqual([true, "string", true])
})

test("estimate → run: the agreed price and plan, secrets from the file, the id at once", async () => {
  const estimated = await online.call("estimate", load)
  expect(estimated.isError, estimated.texts.join()).toBe(false)
  const { value } = estimated
  const { plan_digest: digest, price_usd: price } = value.data.preview
  expect(digest).toMatch(/^sha256:/u)
  const agreed = { ...load, max_price_usd: price, plan_digest: digest, secrets_file: "keys.env" }

  const before = asked.length
  const { plan_digest: _, ...unagreed } = agreed
  const refused = await online.call("run", unagreed)
  expect([refused.isError, refused.value.error.code]).toEqual([true, "usage_error"])
  expect(refused.value.error.message).toContain("plan_digest")
  expect(asked.length).toBe(before)

  const other = await online.call("run", { ...agreed, rps: 6 })
  expect([other.isError, sent]).toEqual([true, undefined])

  const started = await online.call("run", agreed)
  expect([started.isError, started.value.run_id], started.texts.join()).toEqual([false, "run_1"])
  expect(sent?.["secrets"]).toEqual({ CAPACITYLAB_SECRET_0: SECRET })
  expect(sent?.["max_price_credits"]).toBe(2)
  expect(started.texts.join()).not.toContain(SECRET)
}, 60_000)

test("status without the measurements, the summary in parts, stop, runs, regions", async () => {
  const status = await online.call("run_status", { run_id: "run_1" })
  expect(status.isError, status.texts.join()).toBe(false)
  expect([status.isError, "summary" in status.value.data, status.value.data.status]).toEqual([false, false, "done"])
  const first = await online.call("run_summary", { run_id: "run_1" })
  expect(first.texts[1]).toContain("Part 1 of")
  const count = Number(/Part 1 of (\d+)/u.exec(first.texts[1]!)![1])
  const all = [first.texts[0]!]
  for (let part = 2; part <= count; part += 1)
    all.push((await online.call("run_summary", { run_id: "run_1", part })).texts[0]!)
  for (const text of all) expect(Buffer.byteLength(text)).toBeLessThanOrEqual(ANSWER_BYTES_MAX)
  expect(JSON.parse(all.join("")).data.summary).toMatchObject(summary)
  const stopped = await online.call("run_stop", { run_id: "run_1" })
  expect(stopped.isError, stopped.texts.join()).toBe(false)
  expect((await online.call("runs", { limit: 5 })).value.data.runs[0].id).toBe("run_1")
  expect((await online.call("regions")).value.data.regions[0].code).toBe("fra")
}, 60_000)

test("nothing outside the root: up the tree, by an absolute path, through a link, and no flag in an id", async () => {
  symlinkSync(join(base, "outside"), join(root, "away"))
  mkdirSync(join(root, "LINKED"))
  symlinkSync(join(base, "outside/users.csv"), join(root, "LINKED/users.csv"))
  writeFileSync(join(base, "outside.yaml"), "openapi: 3.1.0\npaths: {}\n")
  symlinkSync(join(base, "outside.yaml"), join(root, "api.yaml"))
  mkdirSync(join(root, "DESCRIBED"))
  const readme = readFileSync(join(root, "LOAD/README.md"), "utf8")
  writeFileSync(
    join(root, "DESCRIBED/README.md"),
    readme.replace('  kind: "none"\n', '  kind: "path"\n  path: "../api.yaml"\n'),
  )
  writeFileSync(join(root, "DESCRIBED/s.arazzo.yaml"), readFileSync(join(root, "LOAD/s.arazzo.yaml")))
  const before = asked.length
  for (const [name, args] of [
    ["check", { folder: "../../" }],
    ["check", { folder: join(base, "outside") }],
    ["check", { folder: "away" }],
    ["check", { folder: "LINKED" }],
    ["check", { folder: "DESCRIBED" }],
    ["import", { file: "../outside.har", out: "X" }],
    ["import", { file: "openapi.json", out: "../X" }],
    ["import", { file: "openapi.json", out: "away/X" }],
    ["run", { ...load, max_price_usd: 1, plan_digest: `sha256:${"0".repeat(64)}`, secrets_file: "../outside.har" }],
  ] as const) {
    const { isError, value } = await online.call(name, args)
    expect([name, isError, value.error.message.includes("--root")]).toEqual([name, true, true])
  }
  for (const [name, args] of [
    ["run_status", { run_id: "--api-url=http://evil.example.com" }],
    ["docs", { guide: "--api-key=x" }],
    ["check", { folder: "LOAD", allow_commands: true }],
  ] as const)
    expect([name, (await online.call(name, args)).isError]).toEqual([name, true])
  expect(asked.length).toBe(before)
  expect(existsSync(join(base, "X"))).toBe(false)
}, 30_000)

test("a part does not cut a character", () => {
  const text = "аб𝄞в".repeat(50)
  const parts = partsOf(text, 7)
  expect(parts.join("")).toBe(text)
  expect(Math.max(...parts.map((part) => Buffer.byteLength(part)))).toBeLessThanOrEqual(7)
})

test("stdout holds the protocol alone, and the end of stdin ends the server", async () => {
  for (const each of [online, offline]) {
    const { code, lines, err } = await each.close()
    expect([code, err]).toEqual([0, ""])
    for (const line of lines) expect(JSON.parse(line).jsonrpc).toBe("2.0")
    expect(lines.join("")).not.toContain(SECRET)
    expect(lines.join("")).not.toContain(KEY)
  }
  expect(readFileSync(join(root, "LOAD/README.md"), "utf8")).toContain("Shop.")
}, 30_000)
