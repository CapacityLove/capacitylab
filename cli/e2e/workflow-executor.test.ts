// Настоящий движок исполняет документ, где структурные setup, фон и нагрузочный workflow с WebSocket, повтором клиента
// и переходом назад стоят рядом с обычным списком шагов (#731).
import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"

const ROOT = resolve(import.meta.dir, "../..")
const path = (name: string, method = "get") => `"{$sourceDescriptions.target.url}#/paths/~1${name}/${method}"`
const OK = `[{condition: "$statusCode == 200"}]`

const document = (target: string) => `arazzo: "1.1.0"
info: {title: mixed, version: "1"}
sourceDescriptions: [{name: target, url: "${target}", type: openapi}]
workflows:
  - workflowId: seed
    summary: seed
    steps:
      - stepId: poll
        operationPath: ${path("seed")}
        successCriteria: ${OK}
        outputs: {id: "$response.body#/id"}
        onSuccess: [{name: again, type: goto, stepId: poll, criteria: [{condition: "$response.body#/ready == false"}]}]
  - workflowId: talk
    summary: talk
    steps:
      - stepId: enter
        operationPath: ${path("enter")}
        successCriteria: ${OK}
        outputs: {state: "$response.body#/state"}
        x-capacitylab-client: {retry: {maxAttempts: 3, on: ["503"], delay: 10ms}}
      - stepId: live
        operationPath: ${path("ws")}
        x-capacitylab-websocket: {messages: [{hold: 200ms}]}
        successCriteria: [{condition: "$statusCode == 101"}]
        onSuccess: [{name: stop, type: end, criteria: [{condition: "$steps.enter.outputs.state == 'done' && $statusCode == 101"}]}]
      - stepId: never
        operationPath: ${path("never")}
        successCriteria: ${OK}
  - workflowId: browse
    summary: browse
    inputs: {type: object, properties: {id: {type: string}}}
    steps:
      - stepId: view
        operationPath: ${path("view")}
        parameters: [{name: id, in: query, value: "$inputs.id"}]
        successCriteria: ${OK}
  - workflowId: refresh
    summary: refresh
    outputs: {ok: "$steps.reindex.outputs.ok"}
    steps:
      - stepId: reindex
        operationPath: ${path("reindex")}
        successCriteria: ${OK}
        outputs: {ok: "$response.body#/state"}
x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model: {kind: open, nominalRate: 4}
  objective: {kind: none}
  correlation: {profile: capacitylab_target_telemetry, traceContext: w3c, loadRunIdHeader: x-capacitylab-load-run-id}
  mix: {talk: 1, browse: 1}
  units: {talk: {one: talk, many: talks}, browse: {one: view, many: views}}
  setup: seed
  background: {refresh: {rate: 1}}
  inputs: {browse: {id: {kind: setup, from: "$steps.poll.outputs.id"}}}
`

test("structured setup, background and WebSocket run beside an ordinary list", async () => {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-mixed-"))
  const hits = new Map<string, number>()
  const ids = new Set<string | null>()
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, self) {
      const url = new URL(request.url)
      const count = (hits.get(url.pathname) ?? 0) + 1
      hits.set(url.pathname, count)
      if (url.pathname === "/ws") return self.upgrade(request) ? undefined : new Response("", { status: 400 })
      if (url.pathname === "/view") ids.add(url.searchParams.get("id"))
      if (url.pathname === "/enter" && count === 1) return new Response("", { status: 503 })
      return Response.json({ id: "p1", ready: count > 2, state: "done" })
    },
    websocket: { message() {} },
  })
  try {
    const target = `http://127.0.0.1:${server.port}`
    writeFileSync(
      join(dir, "README.md"),
      `---\ncapacitylab: "load-folder/1"\napplication: "mixed"\narazzo: "mixed.arazzo.yaml"\nopenapi: {kind: "none"}\nsecrets: []\n---\nMixed.\n`,
    )
    writeFileSync(join(dir, "mixed.arazzo.yaml"), document(target))
    const loaded = readLoadFolder(dir)
    if (Result.isFailure(loaded)) throw new Error(formatLoadFolderRefusal(loaded.failure))
    const compiled = compileExecutionSpec(loaded.success, { target, rps: 4, durationSeconds: 3 })
    if (Result.isFailure(compiled)) throw new Error(JSON.stringify(compiled.failure))
    const { plan } = compiled.success
    writeFileSync(join(dir, "plan.json"), JSON.stringify(plan))
    const engine = join(dir, "engine")
    const build = Bun.spawnSync(["go", "build", "-o", engine, "./cmd/capacitylab-engine"], {
      cwd: join(ROOT, "generator/engine"),
    })
    expect(build.exitCode).toBe(0)
    const run = Bun.spawn([engine, "run", "--plan", join(dir, "plan.json"), "--summary", join(dir, "summary.json")], {
      stdout: "ignore",
      stderr: "pipe",
    })
    const stderr = await new Response(run.stderr).text()
    if ((await run.exited) !== 0) throw new Error(stderr)
    const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"))
    expect(summary.setup).toMatchObject({ ok: true })
    expect(hits.get("/seed")).toBe(3)
    expect([...ids]).toEqual(["p1"])
    // Первый /enter ответил 503 и повторён клиентом: до WebSocket дошла каждая итерация, шаг после end не запускался.
    expect(summary.workflows).toEqual([
      expect.objectContaining({ workflow: "talk", iterations: hits.get("/ws") }),
      expect.objectContaining({ workflow: "browse", iterations: hits.get("/view") }),
    ])
    expect(hits.get("/enter")).toBe((hits.get("/ws") ?? 0) + 1)
    expect(hits.get("/ws")).toBeGreaterThan(3)
    expect(hits.has("/never")).toBe(false)
    expect(hits.get("/reindex")).toBeGreaterThan(0)
  } finally {
    await server.stop(true)
    rmSync(dir, { recursive: true, force: true })
  }
}, 120_000)
