// 6.1 cli.json-output, cli.regions-list: every command prints one envelope that its schema takes, on success and on
// failure, without the key.
import { afterAll, expect, test } from "bun:test"
import { once } from "node:events"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type ServerHttp2Stream } from "node:http2"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Schema } from "effect"
import { envelopeSchema } from "../output-schema.js"
import { cli as program } from "../program.js"

const dir = mkdtempSync(join(tmpdir(), "capacitylab-output-"))
const CLI = join(import.meta.dir, "../cli.ts")
const KEY = "cl_secret_aaaaaaaaaaaaaaaaaaaa"
const ISSUED = "cl_issued_bbbbbbbbbbbbbbbbbbbb"
const SIGNING = "whsec_cccccccccccccccccccccccc"
const NOW = "2026-12-20T02:00:00.000Z"

const summary = {
  schema: "capacitylab.summary/2",
  precision: "exact",
  requests: 10_000,
  statuses: { "2xx": 10_000 },
  failed_rate: 0,
  rps_actual: 10,
  duration_s: 1000,
  latency_ms: { avg: 50, min: 1, med: 40, p90: 100, p95: 100, p99: 100, max: 100 },
  unsent_dispatch: 0,
  unsent_slot: 0,
  captures: [{ name: "ids", format: "jsonl", rows: 1, bytes: 9, dropped: 0 }],
}
const run = {
  id: "run_1",
  status: "done",
  price: 2,
  refunded: 1,
  tags: [],
  summary,
  error: null,
  status_url: "http://127.0.0.1/runs/run_1",
  report_url: null,
  finished_at: NOW,
  target: { origin: "https://shop.example.com" },
}
const key = { id: "ak_1", label: "ci", hint: "aaaa", main: false, scopes: ["runs:read"], expires_at: null }
const accessKey = { ...key, revoked_at: null, last_used_at: null, created_at: NOW }
const hook = { url: "https://hooks.example.com", created_at: NOW, disabled_at: null }
const delivery = {
  id: "dlv_1",
  run_id: "run_1",
  status: "delivered",
  attempts: 1,
  last_status: 200,
  last_error: null,
  last_attempt_at: NOW,
  next_attempt_at: null,
  created_at: NOW,
}
const feedback = {
  id: "fb_1",
  status: "open",
  source: "agent",
  message: "hm",
  run_id: null,
  reply: null,
  created_at: NOW,
  updated_at: NOW,
  status_url: "s",
}
const me = {
  key_id: "k_1",
  label: "acc",
  balance: 10,
  allowed_hosts: [],
  host_proof: { line: "a", file_path: "/b", dns_name: "c" },
  max_rps: 1,
  max_duration_s: 1,
  max_concurrent_runs: 1,
  single_run_max_rps: 1,
  static_egress: true,
  static_egress_addresses: [{ region: "fra", ipv4: ["192.0.2.1"], ipv6: ["2001:db8::1"], max_connections: 1000 }],
  private_reports: false,
  region_access: [
    { code: "fra", available: true },
    { code: "nrt", available: false, unavailable_reason: "no static address" },
  ],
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
  access_key: { id: "ak_1", label: "ci", main: false, scopes: [], expires_at: NOW, expires_soon: true },
}
const notice = {
  id: "ntf_1",
  kind: "slack",
  host: "hooks.slack.com",
  ends_with: "XYZW",
  events: ["fail"],
  tags: [],
  hosts: [],
  created_at: NOW,
  disabled_at: null,
}
const suite = {
  id: "ste_1",
  suite: "release",
  order: "sequential",
  on_fail: "stop",
  status: "finished",
  price: 1,
  exit_code: 0,
  created_at: NOW,
  finished_at: NOW,
  runs: [{ name: "one", gate: true, price: 1, status: "finished", run_id: "run_1", outcome: "pass", exit_code: 0 }],
  status_url: "s",
}
const windows = { host: "shop.example.com", tz: "UTC", windows: [], open_now: true }

/** The largest answer a pipe has to take whole. */
const manyRuns = Array.from({ length: 6000 }, (_, at) => ({
  ...run,
  id: `run_${at}`,
  summary: null,
  note: "x".repeat(200),
}))

const answers: ReadonlyArray<readonly [RegExp, () => Response]> = [
  [
    /^GET \/cli$/u,
    () =>
      Response.json({
        latest: "0.0.1",
        minimum: "0.0.1",
        install: "",
        update: "",
        regions: ["fra", "nrt"],
        region_list: [
          { code: "fra", city: "Frankfurt", static_egress: true },
          { code: "nrt", city: "Tokyo", static_egress: false },
        ],
      }),
  ],
  [
    /^POST \/local-runs$/u,
    () => Response.json({ id: "run_1", upload_token: "one-time", expires_at: NOW }, { status: 201 }),
  ],
  [/^PUT \/local-runs\/run_1$/u, () => Response.json({ id: "run_1", status_url: "s", report_url: null })],
  [/^GET \/me$/u, () => Response.json(me)],
  [/^GET \/runs\/run_1\/debug/u, () => new Response(`${JSON.stringify({ type: "end", failures: [], dropped: 2 })}\n`)],
  [
    /^GET \/runs\/run_1\/journal$/u,
    () => Response.json({ schema: "capacitylab.run-events/1", run_id: "run_1", events: [], skipped: 0, machines: [] }),
  ],
  [/^GET \/runs\/run_1\/captures\/ids$/u, () => new Response('{"id":1}\n')],
  [/^GET \/runs\/run_1\/log$/u, () => new Response("+00:00  load started\n")],
  [/^GET \/me\/webhook$/u, () => Response.json({ webhook: hook, deliveries: [delivery] })],
  [/^PUT \/me\/webhook$/u, () => Response.json({ ...hook, secret: SIGNING })],
  [/^DELETE \/me\/webhook$/u, () => Response.json({ removed: true })],
  [/^POST \/me\/webhook\/test$/u, () => Response.json(delivery)],
  [/^GET \/notifications$/u, () => Response.json({ notifications: [notice] })],
  [/^POST \/notifications$/u, () => Response.json({ ...notice, secret: SIGNING }, { status: 201 })],
  [/^POST \/notifications\/ntf_1\/test$/u, () => Response.json(delivery)],
  [/^DELETE \/notifications\/ntf_1$/u, () => Response.json({ id: "ntf_1", removed: true })],
  [/^POST \/suites$/u, () => Response.json({ ...suite, replayed: false }, { status: 202 })],
  [/^GET \/suites\/ste_1$/u, () => Response.json(suite)],
  [/^POST \/suites\/ste_1\/stop$/u, () => Response.json({ ...suite, status: "stopped", exit_code: 9 })],
  [
    /^GET \/trends$/u,
    () =>
      Response.json({
        metric: "p95",
        points: [{ run_id: "run_1", at: NOW, value: 100, comparable: true, tags: [], baseline: false }],
        noise: null,
        needed: 8,
      }),
  ],
  [/^PUT \/me\/windows/u, () => Response.json(windows)],
  [
    /^POST \/runs$/u,
    () => Response.json({ ...run, status: "queued", summary: null, finished_at: null }, { status: 202 }),
  ],
  [/^GET \/runs$/u, () => Response.json({ runs: manyRuns, next_cursor: null })],
  [/^DELETE \/runs\/run_1$/u, () => new Response(null, { status: 204 })],
  [/^(GET|PATCH) \/runs\/run_1$/u, () => Response.json(run)],
  [/^POST \/runs\/run_1\/control$/u, () => Response.json({ command_id: "c", applies_at: NOW })],
  [/^POST \/runs\/run_1\/start$/u, () => Response.json({ starts_at: "2026-12-26T02:00:00.000Z" })],
  [/^POST \/runs\/run_1\/stop$/u, () => Response.json({ ...run, status: "stopped" })],
  [
    /^POST \/runs\/run_1\/share$/u,
    () => Response.json({ run_id: "run_1", url: "u", report_url: "r", created_at: NOW }),
  ],
  [/^POST \/runs\/run_1\/baseline$/u, () => Response.json({ target: "t", run_id: "run_1", pinned_at: NOW })],
  [
    /^GET \/compare\//u,
    () =>
      Response.json({
        run_id: "run_1",
        base_run_id: "run_0",
        previous: {
          run_id: "run_0",
          created_at: NOW,
          explicit: true,
          same_scenario: true,
          same_schedule: true,
          latency_ms: summary.latency_ms,
          failed_rate: 0,
          rps_actual: 10,
        },
        factors: [],
        findings: [],
        unchanged: 3,
      }),
  ],
  [/^POST \/keys$/u, () => Response.json({ ...accessKey, key: ISSUED }, { status: 201 })],
  [/^GET \/keys$/u, () => Response.json({ keys: [accessKey] })],
  [/^POST \/keys\/ak_1\/revoke$/u, () => Response.json(accessKey)],
  [/^POST \/keys\/ak_1\/rotate$/u, () => Response.json({ ...accessKey, key: ISSUED })],
  [/^GET \/feedback/u, () => Response.json(feedback)],
  [/^POST \/feedback$/u, () => Response.json(feedback, { status: 201 })],
  [
    /^POST \/cli\/login$/u,
    () =>
      Response.json(
        {
          device_code: "d",
          user_code: "AAAA-BBBB",
          verification_uri_complete: "http://x",
          interval: 0,
          expires_in: 60,
        },
        { status: 201 },
      ),
  ],
  [
    /^POST \/mcp$/u,
    () => Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "find", inputSchema: {} }] } }),
  ],
  [
    /^POST \/cli\/login\/token$/u,
    () => Response.json({ key: ISSUED, id: "ak_1", label: "ci", scopes: ["runs:read"], expires_at: NOW }),
  ],
]
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const asked = `${request.method} ${new URL(request.url).pathname}`
    const answer = answers.find(([pattern]) => pattern.test(asked))
    return (
      answer?.[1]() ??
      Response.json({ error: { code: "not_found", message: "no" } }, { status: 404, headers: { "cf-ray": "ray-1" } })
    )
  },
})
afterAll(() => {
  void server.stop(true)
  rmSync(dir, { recursive: true, force: true })
})

const spawn = (args: readonly string[], extra: Record<string, string> = {}, command = [process.execPath, CLI]) =>
  Bun.spawn([...command, ...args], {
    cwd: dir,
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: dir,
      XDG_CONFIG_HOME: join(dir, "config"),
      CAPACITYLAB_API_URL: server.url.origin,
      CAPACITYLAB_KEY: KEY,
      SLACK_URL: "https://hooks.slack.com/secret",
      ...extra,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
async function cli(args: readonly string[], extra: Record<string, string> = {}, command?: string[]) {
  const child = spawn(args, extra, command)
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { out, err, code }
}

/** Every command that does something, with its parents: `keys create`. A group that only holds others is not one. */
type Tree = { name: string; subcommands: ReadonlyArray<{ commands: ReadonlyArray<Tree> }> }
const namesOf = (tree: Tree, parents: string[] = []): string[] =>
  tree.subcommands
    .flatMap(({ commands }) => commands)
    .flatMap((command) => {
      const path = [...parents, command.name]
      const inner = namesOf(command, path)
      return inner.length === 0 || ["runs", "suite"].includes(command.name) ? [path.join(" "), ...inner] : inner
    })

const read = (out: string, command: string, failed: boolean) => {
  expect(out.endsWith("\n")).toBe(true)
  expect(out.trimEnd().includes("\n")).toBe(false)
  const schema = envelopeSchema(command, failed)
  if (schema === undefined) throw new Error(`${command} has no schema in cli/output-schema.ts`)
  return Schema.decodeUnknownSync(Schema.fromJsonString(schema as Schema.Codec<Record<string, any>>), {
    onExcessProperty: "error",
  })(out)
}

const LOAD = join(dir, "LOAD")
const summaryFile = join(dir, "run.json")
const log = join(dir, "access.log")
const rawFile = join(dir, "raw.jsonl")
writeFileSync(
  rawFile,
  '{"schema":"capacitylab.samples/1","fields":["t","step","ms"]}\n{"t":"2026-12-01T10:00:00.000Z","step":"pay","ms":5}\n',
)
writeFileSync(summaryFile, JSON.stringify(run))
const localFile = join(dir, "local.json")
writeFileSync(localFile, JSON.stringify({ ...run, local: true }))
writeFileSync(
  log,
  `${Array.from({ length: 20 }, (_, at) => `10.0.0.1 - - [20/Dec/2026:02:00:${String(at).padStart(2, "0")} +0000] "GET /items HTTP/1.1" 200 12 "-" "x"`).join("\n")}\n`,
)

/** Per command: the arguments that work, and the ones that do not. */
const scenario = join(dir, "LOAD.ts")
writeFileSync(
  scenario,
  `import { load, step, workflow } from "@capacitylab/load"
export default load({ target: "shop", mix: { home: 1 } }, [workflow("home", {}, () => [step("home").get("/").expect(200)])])
`,
)
const cases: Record<string, readonly [good: string[], bad: string[]]> = {
  init: [[LOAD, "--app", "shop.example.com"], [LOAD]],
  check: [[LOAD], ["./none"]],
  describe: [[LOAD], ["./none"]],
  echo: [[], ["--port", "70000"]],
  compile: [[LOAD, "--target", "https://shop.example.com", "--out", join(dir, "plan.json")], [LOAD]],
  import: [["-", "--from", "nope"], ["-"]],
  generate: [[scenario, "--out", join(dir, "generated"), "--no-typecheck"], ["./none.ts"]],
  "mcp serve": [[], ["--root", "./none"]],
  "mcp describe": [[`${server.url.origin}/mcp`], ["nope"]],
  "profile-from-log": [[log], [join(dir, "none.log")]],
  login: [["--no-browser"], ["--ttl", "x"]],
  logout: [[], ["--nope"]],
  whoami: [[], ["--nope"]],
  "local check": [["./LOAD"], ["./none"]],
  "local run": [[], ["./none"]],
  run: [
    [LOAD, "--target", "https://shop.example.com", "--region", "fra"],
    [LOAD, "--nope"],
  ],
  quick: [["https://shop.example.com/", "--region", "fra"], ["nope"]],
  captures: [["run_1", "--dir", join(dir, "CAPTURED")], ["run_404"]],
  status: [["run_1"], ["run_404"]],
  start: [["run_1"], ["run_404"]],
  stop: [["run_1"], ["run_404"]],
  control: [
    ["run_1", "rate", "5", "--over", "30s"],
    ["run_1", "rate"],
  ],
  runs: [[], ["--limit", "x"]],
  "runs delete": [["run_1"], ["run_404"]],
  report: [[summaryFile], [join(dir, "none.json")]],
  "samples convert": [
    ["--to", "jtl", rawFile, join(dir, "out.jtl")],
    ["--to", "jtl", summaryFile, join(dir, "bad.jtl")],
  ],
  note: [["run_1", "why"], ["run_1"]],
  share: [["run_1"], ["run_404"]],
  me: [[], ["--nope"]],
  window: [[], ["shop.example.com", "--allow", "x"]],
  baseline: [["run_1"], ["run_404"]],
  compare: [["run_0", "run_1"], ["run_0"]],
  "keys create": [
    ["--label", "ci", "--scope", "runs:read"],
    ["--label", "ci", "--nope"],
  ],
  "keys list": [[], ["--nope"]],
  "keys revoke": [["ak_1"], ["ak_404"]],
  "keys rotate": [["ak_1"], ["ak_404"]],
  features: [[], ["--nope"]],
  regions: [
    ["--target", server.url.origin],
    ["--target", "nope"],
  ],
  egress: [[], ["--nope"]],
  upload: [[localFile, "--yes"], [localFile]],
  "webhook set": [["https://hooks.example.com"], []],
  "webhook test": [[], ["--nope"]],
  "webhook deliveries": [[], ["--nope"]],
  "webhook remove": [[], ["--nope"]],
  "notify add": [
    ["slack", "--url-env", "SLACK_URL"],
    ["slack", "--url-env", "NO_SUCH"],
  ],
  "notify list": [[], ["--nope"]],
  "notify test": [["ntf_1"], ["ntf_404"]],
  "notify remove": [["ntf_1"], ["ntf_404"]],
  suite: [["suite.yaml", "--max-credits", "100"], ["suite.yaml"]],
  "suite check": [["suite.yaml"], ["none.yaml"]],
  "suite status": [["ste_1"], ["ste_404"]],
  "suite stop": [["ste_1"], ["ste_404"]],
  trends: [
    ["--tag", "nightly"],
    ["--metric", "nope"],
  ],
  feedback: [["hm"], []],
  "feedback-status": [["fb_1"], []],
  schema: [["arazzo"], ["arazo"]],
  "agent install": [["--for", "claude"], ["--nope"]],
  "agent status": [[], ["--nope"]],
  failures: [["run_1"], ["run_404"]],
  docs: [
    ["load-format", "3.6"],
    ["load-format", "99"],
  ],
  completion: [["bash"], ["bash"]],
  version: [[], ["--nope"]],
  update: [[], ["--version", "x"]],
  help: [["exit-codes"], ["nope"]],
  extract: [[], []],
  correlate: [[], ["./none"]],
  ping: [[], ["nowhere"]],
  "grpc describe": [[], ["nowhere"]],
}

test("every command has a case", () => {
  expect(namesOf(program as unknown as Tree).toSorted()).toEqual(Object.keys(cases).toSorted())
})

writeFileSync(
  join(dir, "suite.yaml"),
  "suite: release\nruns:\n  - {name: one, folder: ./LOAD, target: https://shop.example.com, region: fra}\n",
)

// Import needs a source; its good case is made here.
writeFileSync(join(dir, "one.sh"), "curl https://shop.example.com/items\n")
cases["import"] = [
  ["one.sh", "--out", join(dir, "IMPORTED"), "--from", "curl", "--report", join(dir, "IMPORTED/.import-report.json")],
  ["-"],
]

await cli(["import-status", "IMPORTED", "--resolve", "1", "--reason", "one curl, run by hand"])
// The first question is answered here, the second one by the case.
await cli(["import-status", "IMPORTED", "--resolve", "1", "--reason", "one curl, run by hand"])
cases["import-status"] = [["IMPORTED", "--resolve", "1", "--reason", "one user is enough"], ["NONE"]]

// A server with reflection and one service: the list of services first, then the file that has it.
const grpcFrame = (message: Uint8Array) => {
  const head = Buffer.alloc(5)
  head.writeUInt32BE(message.length, 1)
  return Buffer.concat([head, message])
}
const field = (id: number, value: Uint8Array | string) => {
  const bytes = Buffer.from(value)
  return Buffer.concat([Buffer.from([(id << 3) | 2, bytes.length]), bytes])
}
const described = Buffer.concat([
  field(1, "shop.proto"),
  field(2, "shop"),
  field(4, field(1, "Item")),
  field(
    6,
    Buffer.concat([
      field(1, "Shop"),
      field(2, Buffer.concat([field(1, "Get"), field(2, ".shop.Item"), field(3, ".shop.Item")])),
    ]),
  ),
  field(12, "proto3"),
])
const reflection = createServer()
reflection.on("stream", (stream: ServerHttp2Stream) => {
  const answers = [field(6, field(1, field(1, "shop.Shop"))), field(4, field(1, described))]
  stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true })
  stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }))
  stream.on("data", () => stream.write(grpcFrame(answers.shift()!)))
  stream.on("end", () => stream.end())
})
await once(reflection.listen(0, "127.0.0.1"), "listening")
afterAll(() => void reflection.close())
cases["grpc describe"] = [[`http://127.0.0.1:${(reflection.address() as AddressInfo).port}`], ["nowhere"]]

// The engine a test may have: it answers `extract` and nothing else.
const engineFile = join(dir, "engine")
writeFileSync(
  engineFile,
  `#!/bin/sh\ncase "$1" in extract) echo '{"found":true,"count":1,"picked":0,"type":"number","value":7}';; *) exit 1;; esac\n`,
  { mode: 0o755 },
)
writeFileSync(join(dir, "answer.json"), '{"id":7}')
cases["extract"] = [
  ["--from", "answer.json", "--type", "jsonpath", "--selector", "$.id", "--engine-file", engineFile],
  ["--from", "none.json", "--type", "jsonpath", "--selector", "$.id", "--engine-file", engineFile],
]

for (const [name, [good, bad]] of Object.entries(cases)) {
  // This CLI runs on Bun itself, so `update` refuses; the good case is in release.test.ts.
  // `completion` prints a script and refuses --json; `correlate` and `ping` need an engine that plays the scenario;
  // `echo` serves until it is stopped (echo.test.ts); `local run` has local-command.test.ts.
  if (!["update", "completion", "correlate", "echo", "local run", "ping"].includes(name))
    test(`${name}: success`, async () => {
      const { out, err, code } = await cli([...name.split(" "), ...good, "--json"])
      expect([err, code]).toEqual([err, 0])
      const line = read(out, name, false)
      expect(line).toMatchObject({ command: name, reason: "passed", exit_code: 0 })
      expect(line["error"]).toBeUndefined()
      for (const secret of [KEY, ISSUED, SIGNING]) expect(out).not.toContain(secret)
    }, 60_000)
  test(`${name}: failure`, async () => {
    const { out, err, code } = await cli([...name.split(" "), ...bad, "--json"])
    const line = read(out, name, true)
    expect(line).toMatchObject({ command: name, exit_code: code })
    expect(code).toBeGreaterThan(0)
    expect(line["error"].code).not.toBe("")
    expect(err).not.toBe("")
    expect(out + err).not.toContain(KEY)
  }, 60_000)
}

test("a refusal of the service keeps its code and the request id", async () => {
  const { out } = await cli(["status", "run_404", "--json"])
  expect(JSON.parse(out).error).toMatchObject({ code: "not_found", request_id: "ray-1" })
}, 30_000)

test("check lists every error with its file", async () => {
  const broken = join(dir, "BROKEN")
  mkdirSync(broken)
  copyFileSync(join(LOAD, "README.md"), join(broken, "README.md"))
  for (const file of new Bun.Glob("*.yaml").scanSync(LOAD))
    writeFileSync(
      join(broken, file),
      (await Bun.file(join(LOAD, file)).text())
        .replaceAll("$statusCode", "$nope")
        .replace(/stepId: (\S+)/u, "stepId: '1 $1'"),
    )
  const { out, code } = await cli(["check", broken, "--json"])
  const line = read(out, "check", true)
  expect(code).toBe(2)
  expect(line["data"].issues.length).toBeGreaterThan(0)
  expect(line["error"]).toEqual(line["data"].issues[0])
  expect(line["error"].file).toStartWith("LOAD/")
}, 30_000)

test("regions: no key means no `available`; a closed port means no time and code 0", async () => {
  const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
  const url = closed.url.origin
  await closed.stop(true)
  const bare = await cli(["regions", "--target", url, "--json"], {
    CAPACITYLAB_KEY: "",
    XDG_CONFIG_HOME: join(dir, "no"),
  })
  expect(bare.code).toBe(0)
  expect(JSON.parse(bare.out).data.regions).toEqual([
    { code: "fra", city: "Frankfurt", static_egress: true },
    { code: "nrt", city: "Tokyo", static_egress: false },
  ])
  const mine = JSON.parse((await cli(["regions", "--target", server.url.origin, "--json"])).out).data.regions
  expect(mine[1]).toMatchObject({ available: false, unavailable_reason: "no static address" })
  expect(mine[0].rtt_from_here_ms).toBeGreaterThan(0)
}, 30_000)

test("a slow pipe gets the whole line, a closed one does not change the code", async () => {
  const child = spawn(["runs", "--json"])
  await Bun.sleep(3000)
  const out = await new Response(child.stdout).text()
  expect(out.length).toBeGreaterThan(2 * 1024 * 1024)
  expect(JSON.parse(out).data.runs).toHaveLength(manyRuns.length)
  expect(await child.exited).toBe(0)
  const codes = join(dir, "codes")
  const piped = await cli(
    [`${process.execPath} ${CLI} runs --json | head -c 1; echo "\${PIPESTATUS[0]}" > ${codes}`],
    {},
    ["bash", "-c"],
  )
  expect([piped.out, existsSync(codes) && (await Bun.file(codes).text()).trim()]).toEqual(["{", "0"])
}, 60_000)

test("egress: a key's addresses one a line, in text and in the envelope", async () => {
  const text = await cli(["egress"])
  expect(text.out).toContain(
    "fra: up to 1000 connections and sessions to one target address\n  192.0.2.1\n  2001:db8::1\n",
  )
  expect(JSON.parse((await cli(["egress", "--json"])).out).data).toEqual({
    static_egress: true,
    addresses: me.static_egress_addresses,
  })
})
