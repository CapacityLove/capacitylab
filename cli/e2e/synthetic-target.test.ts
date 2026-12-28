// Network matrix and stream scenarios.
// Every row runs the real Go stand and the released engine in isolation, resets the stand,
// applies a full profile via PUT, and asserts the analyzer/report result, not only wire formats.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { createServer } from "node:net"
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Result } from "effect"
import { readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"
import { printCloudRun } from "../commands/print.js"
import { insightsOf } from "../../shared/analysis/views/insights.js"
import { analyzeStreams } from "../../shared/analysis/streams.js"
import { renderStream } from "../../shared/analysis/report.js"
import { buildDossier } from "../../shared/views/dossier.js"

const ROOT = resolve(import.meta.dir, "../..")
const TOKEN = "synthetic-matrix-token"
let tmpRoot = ""
let standBin = ""
let engineBin = ""

async function runBuild(args: readonly string[], cwd: string, label: string): Promise<void> {
  const p = Bun.spawn([...args], { cwd, stdout: "ignore", stderr: "pipe" })
  const code = await p.exited
  if (code !== 0) {
    const err = await new Response(p.stderr).text()
    throw new Error(`${label} failed (exit ${code}): ${err}`)
  }
}

beforeAll(async () => {
  tmpRoot = mkdtempSync(join(tmpdir(), "capacitylab-synthetic-"))
  standBin = join(tmpRoot, "stand")
  engineBin = join(tmpRoot, "capacitylab-engine")
  await runBuild(["go", "build", "-o", standBin, "."], join(ROOT, "stand"), "go build stand")
  await runBuild(
    ["sh", "generator/fetch-engine.sh", engineBin, process.arch === "x64" ? "amd64" : "arm64"],
    ROOT,
    "the engine's download",
  )
}, 120_000)

afterAll(() => {
  if (tmpRoot !== "") rmSync(tmpRoot, { recursive: true, force: true })
})

const usedPorts = new Set<number>()
async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const allocated = Promise.withResolvers<number>()
    const srv = createServer()
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const value = typeof addr === "object" && addr !== null ? addr.port : 0
      srv.close(() => allocated.resolve(value))
    })
    srv.on("error", allocated.reject)
    const port = await allocated.promise
    if (!usedPorts.has(port)) {
      usedPorts.add(port)
      return port
    }
  }
  throw new Error("could not allocate a distinct local port")
}

type StepSpec = Readonly<{
  path?: string
  method?: string
  timeout?: number
}>

function loadYaml(target: string, steps: string): string {
  return `arazzo: 1.1.0
info: { title: synthetic-target, version: "1" }
sourceDescriptions:
  - { name: target, url: "${target}", type: openapi }
workflows:
  - workflowId: main
    summary: main
    steps:
${steps}
x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model: { kind: open, nominalRate: 1 }
  objective: { kind: none }
  correlation: { profile: capacitylab_target_telemetry, traceContext: w3c, loadRunIdHeader: x-capacitylab-load-run-id }
  mix: { main: 1 }
  units: { main: { one: op, many: op } }
  inputs: { main: {} }
`
}

function operationPath(path: string, method = "GET"): string {
  const ptr = path.replaceAll("~", "~0").replaceAll("/", "~1")
  return `{$sourceDescriptions.target.url}#/paths/${ptr}/${method.toLowerCase()}`
}

function simpleHttpYaml(target: string, spec: StepSpec = {}): string {
  const path = spec.path ?? "/api/work"
  const method = spec.method ?? "GET"
  const timeout = spec.timeout === undefined ? "" : `\n        timeout: ${spec.timeout}`
  return loadYaml(
    target,
    `      - stepId: op
        operationPath: "${operationPath(path, method)}"${timeout}
        successCriteria:
          - { condition: "$statusCode == 200" }`,
  )
}

function openAIYaml(
  target: string,
  opts: Readonly<{
    model?: string
    includeUsage?: boolean
    streamConfig?: string
    timeout?: number
    extraStep?: string
  }> = {},
): string {
  const model = opts.model ?? "default"
  const usage = opts.includeUsage === false ? "" : ", stream_options: { include_usage: true }"
  const timeout = opts.timeout === undefined ? "" : `\n        timeout: ${opts.timeout}`
  const streamConfig = opts.streamConfig ?? "          format: sse"
  return loadYaml(
    target,
    `      - stepId: chat
        operationPath: "${operationPath("/v1/chat/completions", "POST")}"${timeout}
        requestBody:
          contentType: application/json
          payload: { model: "${model}", stream: true${usage} }
        successCriteria:
          - { condition: "$statusCode == 200" }
        x-capacitylab-stream:
${streamConfig}${opts.extraStep ?? ""}`,
  )
}

function writeLoadFolder(dir: string, yaml: string): void {
  writeFileSync(
    join(dir, "README.md"),
    `---
capacitylab: "load-folder/1"
application: "synthetic-stand"
arazzo: "scenario.arazzo.yaml"
openapi:
  kind: "none"
secrets: []
---
Synthetic stand matrix scenario.
`,
  )
  writeFileSync(join(dir, "scenario.arazzo.yaml"), yaml)
}

type CompileSpec = Readonly<{
  rps?: number
  durationSeconds?: number
  stages?: readonly Readonly<{ targetRps: number; durationSeconds: number }>[]
}>
type Sample = Readonly<{ active: number; queued: number; guard: string }>
type RowResult = Readonly<{ summary: any; insights: any[]; analysis: any; samples: Sample[] }>

function deepMerge(base: any, patch: any): any {
  if (patch === null || patch === undefined) return base
  if (typeof patch !== "object" || Array.isArray(patch)) return patch
  const out: Record<string, any> = { ...(base && typeof base === "object" ? base : {}) }
  for (const [key, value] of Object.entries(patch)) {
    out[key] = deepMerge(out[key], value)
  }
  return out
}

async function runRow(row: {
  readonly name: string
  readonly profile: Record<string, any>
  readonly yaml: (target: string) => string
  readonly compile: CompileSpec
  readonly watchStatus?: boolean
  readonly verify: (result: RowResult) => void
}): Promise<void> {
  const port = await freePort()
  const target = `http://127.0.0.1:${port}`
  const dir = mkdtempSync(join(tmpRoot, `row-${row.name}-`))
  const stand = Bun.spawn([standBin], {
    env: { ...process.env, LISTEN_ADDR: `127.0.0.1:${port}`, CONTROL_TOKEN: TOKEN },
    stdout: "ignore",
    stderr: "pipe",
  })
  try {
    writeLoadFolder(dir, row.yaml(target))
    const loaded = readLoadFolder(dir)
    if (Result.isFailure(loaded)) throw new Error(`${row.name}: readLoadFolder: ${JSON.stringify(loaded.failure)}`)
    const compiled = compileExecutionSpec(loaded.success, {
      target,
      ...(row.compile.rps === undefined ? {} : { rps: row.compile.rps }),
      ...(row.compile.durationSeconds === undefined ? {} : { durationSeconds: row.compile.durationSeconds }),
      ...(row.compile.stages === undefined ? {} : { stages: row.compile.stages }),
    })
    if (Result.isFailure(compiled)) throw new Error(`${row.name}: compile: ${compiled.failure}`)
    const planPath = join(dir, "plan.json")
    const summaryPath = join(dir, "summary.json")
    writeFileSync(planPath, JSON.stringify(compiled.success.plan))

    let healthy = false
    for (let i = 0; i < 150; i++) {
      try {
        const r = await fetch(target + "/healthz")
        if (r.ok) {
          healthy = true
          break
        }
      } catch {
        // server still starting
      }
      await Bun.sleep(20)
    }
    if (!healthy) throw new Error(`${row.name}: stand did not become healthy`)

    const auth = { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }
    const initialResp = await fetch(target + "/__control", { headers: auth })
    const initial = (await initialResp.json()) as any
    const resetResp = await fetch(target + "/__reset", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ profile: "defaults" }),
    })
    if (!resetResp.ok) throw new Error(`${row.name}: reset ${resetResp.status}`)
    const afterReset = (await resetResp.json()) as any
    expect(afterReset.state_id).not.toBe(initial.state_id)
    const statusAfterReset = (await (await fetch(target + "/__status")).json()) as any
    expect(statusAfterReset.elapsed_s).toBeLessThan(1)
    const fullProfile = deepMerge(afterReset.profile, row.profile)
    const putResp = await fetch(target + "/__control", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify(fullProfile),
    })
    if (!putResp.ok) throw new Error(`${row.name}: PUT profile ${putResp.status} ${await putResp.text()}`)

    const samples: Sample[] = []
    const engine = Bun.spawn([engineBin, "run", "--allow-parallel", "--plan", planPath, "--summary", summaryPath], {
      stdout: "ignore",
      stderr: "pipe",
    })
    let polling = true
    const poll = (async () => {
      while (polling) {
        try {
          const resp = await fetch(target + "/__status")
          if (resp.ok) {
            const st = (await resp.json()) as any
            samples.push({
              active: st.classes?.stream?.active ?? 0,
              queued: st.classes?.stream?.queued ?? 0,
              guard: st.host_guard?.status ?? "",
            })
          }
        } catch {
          // stand stopped or busy
        }
        await Bun.sleep(50)
      }
    })()
    const code = await engine.exited
    polling = false
    await poll
    const engineErr = await new Response(engine.stderr).text()
    if (code !== 0) throw new Error(`${row.name}: engine exit ${code}: ${engineErr}`)
    const summary = JSON.parse(readFileSync(summaryPath, "utf8"))
    const insights = insightsOf(summary) as any[]
    const analysis = analyzeStreams(
      summary.stages ?? [],
      (summary.stages ?? []).map((s: any) => s.duration_s),
    )
    row.verify({ summary, insights, analysis, samples })
  } finally {
    stand.kill()
    await stand.exited
  }
}

function expectRules(result: RowResult, expected: readonly string[], extraAllowed: readonly string[] = []): void {
  const rules = result.insights.map((i) => i.rule as string)
  for (const rule of expected) expect(rules).toContain(rule)
  for (const rule of rules) expect([...expected, ...extraAllowed]).toContain(rule)
  expect(rules.length).toBeLessThanOrEqual(4)
}

function ruleOf(result: RowResult, rule: string): any {
  return result.insights.find((i) => i.rule === rule)
}

function dossierOf(summary: any): any {
  const spec = {
    target_origin: "http://127.0.0.1:1",
    target_origins: ["http://127.0.0.1:1"],
    digest: "synthetic-digest",
    workflows: [{ id: "main", name: "main", steps: 1 }],
    operations: [],
    graph: { workflows: [] },
    schedule: [],
    rps: 1,
    duration_s: 1,
    planned_iterations: 1,
    smoke: false,
    region: "local",
    tags: [],
    title: "synthetic",
    capabilities: ["stream"],
  }
  return buildDossier({
    run: {
      id: "run_synthetic",
      key_id: "key_1",
      status: "done",
      created_at: 1_700_000_000_000,
      finished_at: 1_700_000_001_000,
      price: 0,
      refunded: 0,
    },
    spec,
    owner: { key_id: "key_1", label: "Synthetic" },
    summary,
    feedback: [],
    comparable_total: 0,
  }) as any
}

function cliPrint(summary: any): string {
  const lines: string[] = []
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.join(" "))
  })
  const err = spyOn(console, "error").mockImplementation(() => {})
  try {
    printCloudRun({
      id: "run_synthetic",
      status: "done",
      price: 0,
      refunded: 0,
      summary,
      error: null,
      status_url: "",
      report_url: null,
    } as any)
  } finally {
    log.mockRestore()
    err.mockRestore()
  }
  return lines.join("\n")
}

const row = {
  holds: {
    name: "holds",
    profile: { http: { delay_ms: 0 } },
    yaml: (t: string) => simpleHttpYaml(t),
    compile: { rps: 20, durationSeconds: 15 },
    verify: (r: RowResult) => {
      expectRules(r, ["holds"])
      expect(r.summary.failed_rate).toBe(0)
      expect(r.summary.requests).toBe(300)
    },
  },
  errors: {
    name: "errors",
    profile: { http: { delay_ms: 50, error_delay_ms: 50, error_ratio: 0.1, error_status: 503 } },
    yaml: (t: string) => simpleHttpYaml(t),
    compile: { rps: 50, durationSeconds: 20 },
    verify: (r: RowResult) => {
      expectRules(r, ["errors"])
      expect(r.summary.requests).toBe(1000)
      expect(r.summary.failed_rate).toBeGreaterThan(0.05)
      expect(r.summary.failed_rate).toBeLessThan(0.15)
      expect(r.summary.statuses?.["503"]).toBeGreaterThan(0)
    },
  },
  fast_fail: {
    name: "fast_fail_distortion",
    profile: { http: { delay_ms: 200, error_ratio: 0.3, error_status: 503, error_delay_ms: 0 } },
    yaml: (t: string) => simpleHttpYaml(t),
    compile: { rps: 5, durationSeconds: 20 },
    verify: (r: RowResult) => {
      expectRules(r, ["fast_fail_distortion", "errors"])
      expect(r.summary.requests).toBe(100)
      const rule = ruleOf(r, "fast_fail_distortion")
      expect(rule.err_p50_ms).toBeLessThan(0.5 * rule.ok_p50_ms)
      expect(rule.ok_p50_ms - rule.err_p50_ms).toBeGreaterThanOrEqual(20)
    },
  },
  timeout: {
    name: "timeout_distortion",
    profile: { http: { delay_ms: 50, hang_ratio: 0.2, hang_ms: 1500 } },
    yaml: (t: string) => simpleHttpYaml(t, { timeout: 500 }),
    compile: { rps: 5, durationSeconds: 20 },
    verify: (r: RowResult) => {
      expectRules(r, ["timeout_distortion", "errors"])
      expect(r.summary.requests).toBe(100)
      const rule = ruleOf(r, "timeout_distortion")
      expect(rule.err_p95_ms).toBeGreaterThanOrEqual(3 * rule.ok_p95_ms)
      expect(rule.total_p99_ms - rule.ok_p99_ms).toBeGreaterThanOrEqual(Math.max(100, 0.5 * rule.ok_p99_ms))
    },
  },
  cache: {
    name: "cache",
    profile: { http: { cache_share: 0.8 } },
    yaml: (t: string) => simpleHttpYaml(t, { path: "/api/cache" }),
    compile: { rps: 10, durationSeconds: 20 },
    verify: (r: RowResult) => {
      expectRules(r, ["cache"])
      const rule = ruleOf(r, "cache")
      expect(rule.share).toBeGreaterThanOrEqual(0.5)
      expect(r.summary.requests).toBe(200)
    },
  },
  payload: {
    name: "payload_anomaly",
    profile: { http: { payload_base_bytes: 1024, payload_after_requests: 100, payload_change_ratio: 4 } },
    yaml: (t: string) => simpleHttpYaml(t, { path: "/api/payload" }),
    compile: {
      stages: [
        { targetRps: 10, durationSeconds: 10 },
        { targetRps: 10, durationSeconds: 10 },
      ],
    },
    verify: (r: RowResult) => {
      expectRules(r, ["payload_anomaly"])
      const stages = r.summary.stages ?? []
      expect(stages).toHaveLength(2)
      expect(r.summary.failed_rate).toBeLessThan(0.01)
      const avg = (stage: any) => {
        const step = stage.steps?.[0]
        expect(step?.requests).toBeGreaterThanOrEqual(50)
        expect(step.failed / step.requests).toBeLessThan(0.01)
        return step.bytes_in / step.requests
      }
      expect(avg(stages[0])).toBeCloseTo(1024, 0)
      expect(avg(stages[1])).toBeCloseTo(4096, 0)
      expect(ruleOf(r, "payload_anomaly").kind).toBe("growth")
    },
  },
  bimodal: {
    name: "bimodal",
    profile: { http: { delay_ms: 0, bimodal_share: 0.2, bimodal_fast_ms: 5, bimodal_slow_ms: 300 } },
    yaml: (t: string) => simpleHttpYaml(t),
    compile: { rps: 100, durationSeconds: 25 },
    verify: (r: RowResult) => {
      expectRules(r, ["bimodal"])
      expect(r.summary.requests).toBeGreaterThanOrEqual(2000)
      expect(r.summary.failed_rate).toBeLessThan(0.05)
      expect(ruleOf(r, "bimodal").modes).toHaveLength(2)
    },
  },
  knee: {
    name: "knee",
    profile: {
      http: {
        capacity: { slots: 4, overload: "queue", queue_limit: 1000, queue_timeout_ms: 60000 },
        delay_ms: 200,
      },
    },
    yaml: (t: string) => simpleHttpYaml(t),
    compile: {
      stages: [
        { targetRps: 15, durationSeconds: 20 },
        { targetRps: 30, durationSeconds: 20 },
      ],
    },
    verify: (r: RowResult) => {
      expectRules(r, ["knee"], ["faster", "tail_shape", "timing_phase"])
      const knee = ruleOf(r, "knee")
      expect(knee.stage).toBe("stage_2")
      expect(knee.ratio).toBeGreaterThanOrEqual(2)
      expect(r.summary.failed_rate).toBe(0)
    },
  },
  timing_phase: {
    name: "timing_phase",
    profile: {
      http: {
        capacity: { slots: 4, overload: "queue", queue_limit: 500, queue_timeout_ms: 30000 },
        delay_ms: 100,
        body_ms: 0,
      },
    },
    yaml: (t: string) => simpleHttpYaml(t),
    compile: {
      stages: [
        { targetRps: 20, durationSeconds: 10 },
        { targetRps: 60, durationSeconds: 10 },
      ],
    },
    verify: (r: RowResult) => {
      expectRules(r, ["timing_phase"], ["knee", "faster", "tail_shape"])
      const rule = ruleOf(r, "timing_phase")
      expect(rule.phase).toBe("wait")
      expect(rule.delta_ms).toBeGreaterThanOrEqual(30)
      expect(rule.from_stage).toBe("stage_1")
      expect(rule.to_stage).toBe("stage_2")
      expect(r.summary.failed_rate).toBe(0)
    },
  },
  failure_onset: {
    name: "failure_onset",
    profile: { http: { delay_ms: 50, error_ratio: 0.3, error_status: 503, error_delay_ms: 50, error_after_s: 20 } },
    yaml: (t: string) => simpleHttpYaml(t),
    compile: { rps: 20, durationSeconds: 45 },
    verify: (r: RowResult) => {
      expectRules(r, ["failure_onset", "errors"])
      const rule = ruleOf(r, "failure_onset")
      expect(rule.kind).toBe("immediate_errors")
      expect(rule.at_s).toBeGreaterThanOrEqual(15)
      expect(rule.at_s).toBeLessThanOrEqual(25)
      expect(r.summary.requests).toBe(900)
    },
  },
  drift: {
    name: "drift",
    profile: { http: { delay_ms: 20 }, drift_ms_per_sec: 2 },
    yaml: (t: string) => simpleHttpYaml(t),
    compile: { rps: 20, durationSeconds: 70 },
    verify: (r: RowResult) => {
      expectRules(r, ["drift"])
      expect(r.summary.duration_s).toBeGreaterThanOrEqual(60)
      const rule = ruleOf(r, "drift")
      expect(rule.end_p95_ms).toBeGreaterThan(rule.start_p95_ms)
      expect(r.summary.failed_rate).toBe(0)
    },
  },
  changepoint: {
    name: "changepoint",
    profile: { http: { delay_ms: 20 }, changepoint_after_s: 30, changepoint_delta_ms: 300 },
    yaml: (t: string) => simpleHttpYaml(t),
    compile: { rps: 20, durationSeconds: 70 },
    verify: (r: RowResult) => {
      expectRules(r, ["changepoint"])
      expect(r.summary.duration_s).toBeGreaterThanOrEqual(60)
      const rule = ruleOf(r, "changepoint")
      expect(rule.at_s).toBeGreaterThanOrEqual(25)
      expect(rule.at_s).toBeLessThanOrEqual(35)
      expect(rule.after_p95_ms).toBeGreaterThan(rule.before_p95_ms)
    },
  },
  periodic_spikes: {
    name: "periodic_spikes",
    profile: { http: { delay_ms: 20 }, spike_period_s: 20, spike_ms: 400, spike_window_ms: 500 },
    yaml: (t: string) => simpleHttpYaml(t),
    compile: { rps: 20, durationSeconds: 100 },
    verify: (r: RowResult) => {
      expectRules(r, ["periodic_spikes"])
      expect(r.summary.duration_s).toBeGreaterThanOrEqual(90)
      const rule = ruleOf(r, "periodic_spikes")
      expect(rule.count).toBeGreaterThanOrEqual(3)
      expect(rule.period_s).toBeGreaterThanOrEqual(15)
      expect(rule.period_s).toBeLessThanOrEqual(25)
      expect(r.summary.failed_rate).toBeLessThan(0.05)
    },
  },

  openai_metrics: {
    name: "openai_metrics",
    profile: { stream: { first_ms: 40, chunk_ms: 20, chunks: 10, input_tokens: 1000, output_tokens: 0 } },
    yaml: (t: string) =>
      openAIYaml(t, {
        streamConfig: `          format: sse
          pricing: { input_per_mtok: 0.15, output_per_mtok: 0.6 }
          assert:
            - { pointer: /finish, equals: stop }
            - { pointer: /text, contains: "tok10" }`,
      }),
    compile: { rps: 1, durationSeconds: 1 },
    verify: (r: RowResult) => {
      const st = r.summary.stream
      expect(r.summary.failed_rate).toBe(0)
      expect(st.requests).toBe(1)
      expect(st.events).toBe(10)
      expect(st.output_tokens).toBe(10)
      expect(st.input_tokens).toBe(1000)
      expect(st.itl_gaps).toBe(9)
      expect(st.itl_ms).toBeDefined()
      expect(st.tpot_ms.med).toBeGreaterThanOrEqual(15)
      expect(st.tpot_ms.med).toBeLessThanOrEqual(30)
      expect(st.finish).toEqual({ stop: 1 })
      expect(st.cost_micros).toBe(156)
      expect(st.priced_streams).toBe(1)
      expect(st.no_tpot).toBe(0)
      const html = renderStream(r.summary)
      expect(html).toContain("ITL p50")
      expect(html).toContain("TPOT p50")
      expect(html).toContain("finish stop")
      expect(html).toContain("$0.000156")
      const dossier = dossierOf(r.summary)
      expect(dossier.facts.stream.itl_ms).toEqual(st.itl_ms)
      expect(dossier.facts.stream.tpot_ms).toEqual(st.tpot_ms)
      expect(dossier.facts.stream.cost_micros).toBe(156)
      expect(dossier.facts.stream.finish).toEqual({ stop: 1 })
      const cli = cliPrint(r.summary)
      expect(cli).toContain("ITL p50=")
      expect(cli).toContain("TPOT p50=")
      expect(cli).toContain("finish stop×1")
      expect(cli).toContain("estimated cost=$0.000156")
    },
  },
  no_usage: {
    name: "no_usage",
    profile: { stream: { first_ms: 0, chunk_ms: 10, chunks: 5, input_tokens: 1000, output_tokens: 0 } },
    yaml: (t: string) =>
      openAIYaml(t, {
        model: "no-usage",
        streamConfig: `          format: sse
          pricing: { input_per_mtok: 0.15, output_per_mtok: 0.6 }
          assert:
            - { pointer: /usage, present: false }
            - { pointer: /text, contains: "tok5" }`,
      }),
    compile: { rps: 1, durationSeconds: 1 },
    verify: (r: RowResult) => {
      expect(r.summary.failed_rate).toBe(0)
      const st = r.summary.stream
      expect(st.requests).toBe(1)
      expect(st.output_tokens).toBe(0)
      expect(st.input_tokens).toBeUndefined()
      expect(st.no_tpot).toBe(1)
      expect(st.no_cost).toBe(1)
      expect(st.priced_streams).toBe(0)
      expect(st.cost_micros).toBe(0)
      expect(st.tpot_ms).toBeUndefined()
      expect(renderStream(r.summary)).toContain("without TPOT")
      const dossier = dossierOf(r.summary)
      expect(dossier.facts.stream.no_tpot).toBe(1)
    },
  },
  length: {
    name: "length",
    profile: { stream: { first_ms: 0, chunk_ms: 10, chunks: 5, output_tokens: 0 } },
    yaml: (t: string) =>
      openAIYaml(t, {
        model: "length",
        streamConfig: `          format: sse
          assert:
            - { pointer: /finish, equals: length }
            - { pointer: /text, contains: "tok5" }`,
      }),
    compile: { rps: 1, durationSeconds: 1 },
    verify: (r: RowResult) => {
      expect(r.summary.failed_rate).toBe(0)
      const st = r.summary.stream
      expect(st.finish).toEqual({ length: 1 })
      expect(st.first_text_ms).toBeDefined()
      expect(st.requests).toBe(1)
    },
  },
  reasoning_tool: {
    name: "reasoning_tool",
    profile: { stream: { first_ms: 0, chunk_ms: 10, chunks: 3, reasoning: true, tool_calls: true } },
    yaml: (t: string) =>
      loadYaml(
        t,
        `      - stepId: chat
        operationPath: "${operationPath("/v1/chat/completions", "POST")}"
        requestBody:
          contentType: application/json
          payload: { model: default, stream: true }
        successCriteria:
          - { condition: "$statusCode == 200" }
        x-capacitylab-stream:
          format: sse
          assert:
            - { pointer: /reasoning, present: true }
            - { pointer: /tool_calls/0/name, equals: search }
            - { pointer: /text, contains: "tok1" }
        outputs:
          text: "$stream.text"
          reasoning: "$stream.reasoning"
          tools: "$stream.tool_calls"
      - stepId: consume
        operationPath: "${operationPath("/api/work", "POST")}"
        requestBody:
          contentType: application/json
          payload: { text: "$steps.chat.outputs.text", tools: "$steps.chat.outputs.tools" }
        successCriteria:
          - { condition: "$statusCode == 200" }`,
      ),
    compile: { rps: 1, durationSeconds: 1 },
    verify: (r: RowResult) => {
      expect(r.summary.failed_rate).toBe(0)
      expect(r.summary.requests).toBe(2)
      const st = r.summary.stream
      expect(st.requests).toBe(1)
      expect(st.tool_calls).toBe(1)
      expect(st.first_text_ms).toBeDefined()
      expect(st.first_tool_ms).toBeDefined()
    },
  },
  assert_check: {
    name: "assert_check",
    profile: { stream: { first_ms: 0, chunk_ms: 0, chunks: 2 } },
    yaml: (t: string) =>
      openAIYaml(t, {
        streamConfig: `          format: sse
          assert:
            - { pointer: /finish, equals: length }`,
      }),
    compile: { rps: 1, durationSeconds: 1 },
    verify: (r: RowResult) => {
      expect(r.summary.failed_rate).toBe(1)
      expect(r.summary.failures?.[0]?.reasons?.check).toBe(1)
    },
  },
  dograh: {
    name: "dograh",
    profile: { stream: { first_ms: 0, chunk_ms: 10, chunks: 10, input_tokens: 20, output_tokens: 0 } },
    yaml: (t: string) =>
      loadYaml(
        t,
        `      - stepId: init
        operationPath: "${operationPath("/api/v1/public/embed/init", "POST")}"
        requestBody: { contentType: application/json, payload: { token: "embed-test" } }
        successCriteria: [{ condition: "$statusCode == 200" }]
        outputs:
          session_token: "$response.body#/session_token"
          revision: "$response.body#/chat_session/revision"
      - stepId: turn
        operationPath: "${operationPath("/api/v1/public/embed/chat/{session_token}/messages/stream", "POST")}"
        parameters:
          - { name: session_token, in: path, value: "$steps.init.outputs.session_token" }
        requestBody:
          contentType: application/json
          payload: { text: "Hello", expected_revision: "$steps.init.outputs.revision" }
        successCriteria: [{ condition: "$statusCode == 200" }]
        x-capacitylab-stream:
          format: sse
          pricing: { input_per_mtok: 0.15, output_per_mtok: 0.6 }
          accumulate:
            text:
              - { when: { pointer: /type, equals: message }, pointer: /message/text }
          assert:
            - { pointer: /text, contains: "How can I help" }
            - { pointer: /reasoning, equals: "" }
        outputs:
          answer: "$stream.text"`,
      ),
    compile: { rps: 1, durationSeconds: 1 },
    verify: (r: RowResult) => {
      expect(r.summary.failed_rate).toBe(0)
      expect(r.summary.requests).toBe(2)
      const st = r.summary.stream
      expect(st.requests).toBe(1)
      expect(st.output_tokens).toBe(10)
      expect(st.input_tokens).toBe(20)
      expect(st.cost_micros).toBe(9)
      expect(st.priced_streams).toBe(1)
      expect(st.first_text_ms).toBeDefined()
      expect(st.events).toBeGreaterThanOrEqual(10)
    },
  },
  generic: {
    name: "generic",
    profile: { stream: { first_ms: 0, chunk_ms: 10, chunks: 3 } },
    yaml: (t: string) =>
      loadYaml(
        t,
        `      - stepId: stream
        operationPath: "${operationPath("/generic/stream", "GET")}"
        successCriteria: [{ condition: "$statusCode == 200" }]
        x-capacitylab-stream:
          format: sse
          assert:
            - { pointer: /text, contains: "chunk1" }
            - { pointer: /text, contains: "chunk3" }
        outputs:
          text: "$stream.text"`,
      ),
    compile: { rps: 1, durationSeconds: 1 },
    verify: (r: RowResult) => {
      expect(r.summary.failed_rate).toBe(0)
      const st = r.summary.stream
      expect(st.requests).toBe(1)
      expect(st.events).toBe(3)
      expect(st.output_tokens).toBe(0)
      expect(st.no_tpot).toBe(1)
    },
  },
  stream_knee: {
    name: "stream_knee",
    profile: {
      stream: {
        capacity: { slots: 2, queue_limit: 500, queue_timeout_ms: 60000, overload: "queue" },
        first_ms: 50,
        chunk_ms: 20,
        chunks: 10,
        input_tokens: 1000,
        output_tokens: 0,
      },
    },
    yaml: (t: string) =>
      openAIYaml(t, {
        timeout: 60000,
        streamConfig: `          format: sse
          assert:
            - { pointer: /finish, equals: stop }`,
      }),
    compile: {
      stages: [
        { targetRps: 4, durationSeconds: 20 },
        { targetRps: 12, durationSeconds: 20 },
      ],
    },
    verify: (r: RowResult) => {
      expect(r.summary.failed_rate).toBe(0)
      const stages = r.summary.stages ?? []
      expect(stages).toHaveLength(2)
      for (const stage of stages) {
        expect(stage.stream?.requests).toBeGreaterThanOrEqual(20)
        expect(stage.stream?.endings?.done).toBe(stage.stream?.requests)
      }
      const knee = r.analysis.firstEventKnee
      expect(knee).toBeDefined()
      expect(knee.at.stage.id).toBe("stage_2")
      expect(knee.ratio).toBeGreaterThanOrEqual(2)
      expect(knee.at.firstEventP95 - knee.before.firstEventP95).toBeGreaterThanOrEqual(200)
    },
  },
  stream_saturation: {
    name: "stream_saturation",
    watchStatus: true,
    profile: {
      stream: {
        capacity: { slots: 2, queue_limit: 500, queue_timeout_ms: 60000, overload: "queue" },
        first_ms: 50,
        chunk_ms: 20,
        chunks: 10,
        input_tokens: 1000,
        output_tokens: 0,
      },
    },
    yaml: (t: string) =>
      openAIYaml(t, {
        timeout: 60000,
        streamConfig: `          format: sse
          assert:
            - { pointer: /finish, equals: stop }`,
      }),
    compile: {
      stages: [
        { targetRps: 8, durationSeconds: 15 },
        { targetRps: 14, durationSeconds: 15 },
      ],
    },
    verify: (r: RowResult) => {
      expect(r.summary.failed_rate).toBe(0)
      expect(r.samples.some((s) => s.active === 2 && s.queued > 0)).toBe(true)
      const stages = r.summary.stages ?? []
      expect(stages).toHaveLength(2)
      for (const stage of stages) {
        expect(stage.stream?.requests).toBeGreaterThanOrEqual(20)
        expect(stage.stream?.endings?.done).toBe(stage.stream?.requests)
      }
      expect(stages[1].stream.requests / stages[1].duration_s).toBeLessThan(14)
    },
  },
  stream_degrade: {
    name: "stream_degrade",
    watchStatus: true,
    profile: {
      stream: {
        capacity: {
          slots: 2,
          queue_limit: 0,
          queue_timeout_ms: 60000,
          overload: "degrade",
          degrade_factor: 2,
          degrade_cap_ms: 60,
        },
        first_ms: 40,
        chunk_ms: 20,
        chunks: 4,
        input_tokens: 1000,
        output_tokens: 0,
      },
    },
    yaml: (t: string) =>
      openAIYaml(t, {
        timeout: 5000,
        streamConfig: `          format: sse
          assert:
            - { pointer: /finish, equals: stop }`,
      }),
    compile: {
      stages: [
        { targetRps: 4, durationSeconds: 20 },
        { targetRps: 30, durationSeconds: 20 },
      ],
    },
    verify: (r: RowResult) => {
      expect(r.summary.failed_rate).toBe(0)
      const slowdown = r.analysis.streamSlowdown
      expect(slowdown).toBeDefined()
      expect(slowdown.from.stage.id).toBe("stage_1")
      expect(slowdown.to.stage.id).toBe("stage_2")
      const from = r.analysis.stages.find((s: any) => s.stage.id === "stage_1")
      const to = r.analysis.stages.find((s: any) => s.stage.id === "stage_2")
      expect(from?.streamTokensPerS).toBeDefined()
      expect(to?.streamTokensPerS).toBeLessThanOrEqual(from.streamTokensPerS * (2 / 3))
      expect(r.samples.length).toBeGreaterThan(0)
      expect(r.samples.every((s) => s.guard === "normal")).toBe(true)
    },
  },
  reconnect: {
    name: "reconnect",
    profile: { stream: { first_ms: 0, chunk_ms: 0, chunks: 1 } },
    yaml: (t: string) =>
      loadYaml(
        t,
        `      - stepId: stream
        operationPath: "${operationPath("/api/events/stream", "GET")}"
        parameters:
          - { name: session, in: query, value: "S" }
          - { name: events, in: query, value: "5" }
          - { name: every_ms, in: query, value: "20" }
          - { name: drop_after, in: query, value: "2" }
        successCriteria: [{ condition: "$statusCode == 200" }]
        x-capacitylab-stream:
          format: sse
          reconnect: { maxAttempts: 2, on: [broken] }`,
      ),
    compile: { rps: 1, durationSeconds: 1 },
    verify: (r: RowResult) => {
      expect(r.summary.failed_rate).toBe(0)
      const st = r.summary.stream
      expect(st.reconnects).toBeGreaterThanOrEqual(1)
      expect(st.events).toBe(5)
      expect(st.endings?.done).toBe(1)
      expect(st.first_event_ms).toBeDefined()
      expect(st.duration_ms).toBeDefined()
    },
  },
  commands: {
    name: "commands",
    profile: { stream: { command_reply_ms: 50 } },
    yaml: (t: string) =>
      loadYaml(
        t,
        `      - stepId: stream
        operationPath: "${operationPath("/mcp/sse", "GET")}"
        parameters:
          - { name: session, in: query, value: "S" }
        successCriteria: [{ condition: "$statusCode == 200" }]
        x-capacitylab-stream:
          format: sse
          capture:
            - when: { event: endpoint }
              set: { endpoint: "$data" }
          commands:
            - expect: { event: endpoint }
              timeout: 5s
            - send:
                method: post
                path: "$session.endpoint"
                body: { id: 1, method: "tools/call" }
              statuses: [202]
              reply: { pointer: /id, equals: 1 }
              timeout: 5s
              name: tools_call`,
      ),
    compile: { rps: 1, durationSeconds: 1 },
    verify: (r: RowResult) => {
      expect(r.summary.failed_rate).toBe(0)
      const st = r.summary.stream
      expect(st.reply_ms?.med).toBeGreaterThanOrEqual(30)
      expect(st.reply_ms?.med).toBeLessThanOrEqual(120)
      expect(st.reply_unanswered).toBe(0)
      expect(st.moves?.tools_call?.sent).toBe(1)
      expect(st.moves?.tools_call?.replies).toBe(1)
      expect(st.moves?.tools_call?.unanswered).toBe(0)
    },
  },
}

describe("synthetic-target network and stream matrix", () => {
  test("runs every HTTP and stream row through the engine and analyzers", async () => {
    const rows = Object.values(row)
    const settled = await Promise.allSettled(rows.map((r) => runRow(r)))
    const failures = settled.flatMap((result, index) => {
      if (result.status === "fulfilled") return []
      const name = rows[index]?.name ?? String(index)
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason)
      return [`${name}: ${reason}`]
    })
    expect(failures).toEqual([])
  }, 180_000)
})
