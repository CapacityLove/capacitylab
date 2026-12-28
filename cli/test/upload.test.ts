// 5.21 distributed.local-to-cloud: what leaves this computer, and that nothing does without a yes.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Schema, SchemaAST } from "effect"
import { LocalRun, localRunOf, namesIn } from "../../shared/local-run.js"

const dir = mkdtempSync(join(tmpdir(), "capacitylab-upload-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const CLI = join(import.meta.dir, "../cli.ts")
const sample = JSON.parse(
  readFileSync(
    new URL("../../generator/engine/internal/summary/testdata/summary2-sample.json", import.meta.url).pathname,
    "utf8",
  ),
)
const operation = (name: string, requests = 100) => ({
  operation: name,
  method: "GET",
  path: `/secret/${name}`,
  requests,
  latency_ms: { med: 5, p95: 10, p99: 20 },
})
const summary = {
  ...sample,
  variables: { tenant: "variable-value" },
  started_at: "2026-12-01T10:00:00Z",
  operations: ["checkout-corp", "pay-corp"].map((name) => operation(name)),
  failures: [
    {
      ...operation("pay-corp"),
      latency_ms: undefined,
      failed: 3,
      reasons: { "500": 2, connect_error: 1 },
      texts: [{ reason: "500", text: "error-text of shop.corp", count: 2 }],
      transport: [{ phase: "connect", code: "ECONNREFUSED", side: "target", count: 1, sample: "10.1.2.3 refused" }],
    },
  ],
}
const file = {
  ...summary,
  run: {
    id: "local",
    status: "done",
    local: true,
    tags: ["corp-release"],
    target: {
      origin: "https://shop.corp",
      digest: "sha256:abc",
      rps: 10,
      duration_s: 60,
      planned_iterations: 600,
      smoke: false,
      workflows: [{ id: "buy-corp", name: "Buy at corp", steps: 2 }],
    },
  },
}
const path = join(dir, "summary.json")
writeFileSync(path, JSON.stringify(file))

async function upload(args: string[], options: { terminal?: string } = {}) {
  const asked: Array<{ call: string; key: string | null; body: string }> = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      asked.push({
        call: `${request.method} ${pathname}`,
        key: request.headers.get("authorization"),
        body: await request.text(),
      })
      return request.method === "POST"
        ? Response.json({ id: "run_9", upload_token: "one-time", expires_at: "2026-12-26T00:00:00Z" }, { status: 201 })
        : Response.json({ id: "run_9", status_url: "https://api.test/runs/run_9", report_url: "https://app.test/r" })
    },
  })
  const command = [process.execPath, CLI, "upload", path, ...args]
  const env = {
    ...process.env,
    HOME: dir,
    CAPACITYLAB_API_URL: `http://localhost:${server.port}`,
    CAPACITYLAB_KEY: "cl_key",
  }
  try {
    // `script` gives the command a terminal.
    const child = Bun.spawn(
      options.terminal === undefined ? command : ["script", "-qec", command.join(" "), "/dev/null"],
      {
        env,
        stdout: "pipe",
        stderr: "pipe",
        stdin: options.terminal === undefined ? "ignore" : new TextEncoder().encode(options.terminal),
      },
    )
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { out, err, code, asked }
  } finally {
    server.stop(true)
  }
}

test("without a yes there is not one connection", async () => {
  const blind = await upload([])
  expect([blind.code, blind.asked]).toEqual([2, []])
  expect(blind.out + blind.err).toContain("Nothing was sent")
  for (const answer of ["n\n", "\n"]) {
    const refused = await upload([], { terminal: answer })
    expect(refused.asked).toEqual([])
    expect(refused.out).toContain("Nothing was sent.")
  }
  expect((await upload([], { terminal: "y\n" })).asked.map(({ call }) => call)).toEqual([
    "POST /local-runs",
    "PUT /local-runs/run_9",
  ])
})

test("the list on the screen is the body: every name of it and no other", async () => {
  const sent = await upload(["--yes", "--name", "release 4.2"])
  expect(sent.code, sent.err).toBe(0)
  expect(sent.asked.map(({ key }) => key)).toEqual(["Bearer cl_key", "Bearer one-time"])
  const body = Schema.decodeUnknownSync(LocalRun)(JSON.parse(sent.asked[1]!.body))
  const shown = sent.out
    .split("\n")
    .filter((line) => line.startsWith("  "))
    .flatMap((line) => JSON.parse(`[${line.slice(line.indexOf(":") + 1)}]`) as string[])
  expect(shown.sort()).toEqual(Object.values(namesIn(body)).flat().sort())
  for (const name of ["https://shop.corp", "checkout-corp", "buy-corp", "Buy at corp", "corp-release", "release 4.2"])
    expect(shown).toContain(name)
  expect(sent.asked[1]!.body).not.toMatch(/variable-value|error-text|10\.1\.2\.3|2026-12-01/u)
  expect((await upload(["--yes", "--with-errors"])).asked[1]!.body).toMatch(/error-text.*|10\.1\.2\.3/u)
})

test("--no-source: no name of the scenario, the same aliases in every run of it", async () => {
  const sent = (await upload(["--yes", "--no-source", "--with-errors"])).asked[1]!.body
  expect(sent).not.toMatch(/corp|secret|error-text|10\.1\.2\.3/u)
  const body = JSON.parse(sent)
  expect(body.target.origins).toEqual(["target-1"])
  expect(body.summary.failures[0]).toMatchObject({ operation: "step-2", path: "path-2", reasons: { "500": 2 } })
  const other = localRunOf(
    {
      ...file.run,
      status: "done",
      summary: {
        ...summary,
        failures: [],
        operations: ["checkout-corp", "pay-corp"].map((name) => operation(name, 0)),
      },
    },
    { source: false, errors: false },
  )
  expect(other.summary.operations?.map(({ operation }) => operation)).toEqual(["step-1", "step-2"])
})

/** A value with every optional field, a marker in every free string and in every key of a dictionary. */
function filled(ast: SchemaAST.AST, path: string): unknown {
  if (SchemaAST.isSuspend(ast)) return filled(ast.thunk(), path)
  // An example of an error is the only kind that leaves.
  if (SchemaAST.isUnion(ast))
    return filled(
      ast.types.find((type) => SchemaAST.isLiteral(type) && type.literal === "error") ?? ast.types[0]!,
      path,
    )
  if (SchemaAST.isLiteral(ast)) return ast.literal
  if (SchemaAST.isString(ast)) return `mark<${path}>`
  if (SchemaAST.isNumber(ast)) return 1
  if (SchemaAST.isBoolean(ast)) return false
  if (SchemaAST.isArrays(ast)) return [...ast.elements, ...ast.rest].map((type) => filled(type, path))
  if (!SchemaAST.isObjects(ast)) return undefined
  return Object.fromEntries([
    ...ast.propertySignatures.map(({ name, type }) => [String(name), filled(type, `${path}.${String(name)}`)]),
    ...ast.indexSignatures.map(({ type }) => [`mark<${path}{}>`, filled(type, path)]),
  ])
}

test("--no-source over every field of the schema: only the engine's codes keep their value", () => {
  const { target, summary: all } = filled(SchemaAST.toType(LocalRun.ast), "") as LocalRun
  const run = localRunOf({ status: "done", tags: ["mark<tag>"], target, summary: all }, { source: false, errors: true })
  const kept = new Set(
    [...JSON.stringify(run).matchAll(/mark<([^>]*)>/gu)].map(([, where]) => where!.split(".").at(-1)),
  )
  expect([...kept].sort()).toEqual(
    // Коды движка и протокола; каждая новая строка сводки, которой здесь нет, уходит под номером.
    "capabilities_used cause cipher closed{} codes{} commit counts{} cut digest dns_select encodings{} endings{} finish{} fn http_versions{} kind marks method metric not_after phase preview purpose sources{} stat statuses{} tls{} trace_id version what".split(
      " ",
    ),
  )
})
