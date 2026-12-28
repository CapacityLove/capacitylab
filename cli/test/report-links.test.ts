import { afterEach, expect, test } from "bun:test"
import { Result } from "effect"
import { formatLoadFolderRefusal } from "../folder.js"
import { adviceOf } from "../lint/index.js"
import { renderExamples } from "../../shared/analysis/examples.js"
import { renderWaterfall } from "../../shared/analysis/waterfall.js"
import { fillLink, linkIssue } from "../../shared/analysis/links.js"
import { measurementNotes, renderNotes } from "../../shared/analysis/notes.js"
import { reportParts } from "../../shared/analysis/report.js"
import { flowFolder, flowRefusal, removeFlowFolders, request } from "./flow-folder.js"

afterEach(removeFlowFolders)

const TRACE = "https://tempo.example.com/trace/{trace_id}"
const steps = [request("home")]
const opened = (load: Record<string, unknown>) => {
  const folder = flowFolder({ steps, load })
  if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
  return folder.success
}

test.each([
  ["javascript:alert(1)", "https address"],
  ["http://tempo.example.com/{trace_id}", "https address"],
  ["https://{step}.example.com/", "https address"],
  ["https://user@tempo.example.com/", "https address"],
  ["https://tempo.example.com/{password}", "Unknown {password}"],
  ["https://tempo.example.com/{trace_id", "no pair"],
  [`https://tempo.example.com/${"a".repeat(1100)}`, "1024"],
])("check refuses the link %s", (link, why) => {
  const refused = flowRefusal({ steps, load: { links: { trace: link } } })
  expect(refused).toContain("x-capacitylab-load/links/trace")
  expect(refused).toContain(why)
})

test("links stay out of the digest and of the plan", () => {
  const folder = opened({ links: { trace: TRACE } })
  expect(folder.links).toEqual({ trace: TRACE })
  expect(folder.digest).toBe(opened({}).digest)
  expect(flowRefusal({ steps, load: { links: { metrics: TRACE } } })).toContain("links")
})

test("values are encoded; a link without a value is not made", () => {
  const link = "https://logs.example.com/?step={step}&run={run_id}"
  expect(linkIssue(link)).toBeUndefined()
  const url = new URL(fillLink(link, { step: 'a&b="c"', run_id: "run_1" })!)
  expect([...url.searchParams]).toEqual([
    ["step", 'a&b="c"'],
    ["run", "run_1"],
  ])
  expect(fillLink(link, { run_id: "run_1" })).toBeUndefined()
})

const trace = (index: number) => index.toString(16).padStart(32, "0")
const exemplars = Array.from({ length: 10 }, (_, index) => ({
  kind: "slow" as const,
  operation: 'pay & "go"',
  at_s: index,
  status: 200,
  ms: 100,
  trace_id: trace(index),
  sampled: index === 3,
}))

test("only a recorded trace gets a link", () => {
  const html = renderExamples({ exemplars }, { links: { trace: TRACE }, runId: "r", startedAt: undefined })
  expect([...html.matchAll(/href="([^"]+)"/g)].map(([, href]) => href)).toEqual([
    `https://tempo.example.com/trace/${trace(3)}`,
  ])
  expect(html.match(/not recorded/g)).toHaveLength(9)
})

test("an iteration is drawn on one axis: phases, pauses, branches, what was not measured", () => {
  const iterations = [
    {
      workflow: "buy",
      stage: "peak",
      at_ms: 1500,
      duration_ms: 1000,
      outcome: "completed",
      trace_id: trace(3),
      sampled: true,
      spans: [
        {
          step: "pay",
          kind: "request" as const,
          start_ms: 0,
          duration_ms: 500,
          status: 200,
          phases: { blocked: 400, wait: 100 },
        },
        { step: "pay", kind: "pause" as const, start_ms: 500, duration_ms: 250 },
        { step: "feed", kind: "request" as const, branch: 2, start_ms: 750, duration_ms: 250, reason: "<reset>" },
      ],
      truncated: true as const,
    },
  ]
  const html = renderWaterfall({ iterations, exemplars }, { links: { trace: TRACE }, runId: "r", startedAt: undefined })
  expect(html).toContain(
    "pay: request, from 0 ms, 500 ms · status 200 · waiting for a connection 400 ms · wait for the answer 100 ms",
  )
  expect(html).toContain("pay: pause, from 500 ms, 250 ms</title>")
  expect(html).toContain("feed: request, from 750 ms, 250 ms · &#60;reset&#62; · phases not measured")
  expect(html).toContain('<rect x="190.0" y="3" width="240.0"')
  expect(html).toContain(`https://tempo.example.com/trace/${trace(3)}`)
  expect(html).toContain("Its request is among the request examples")
  expect(html).toContain("Only the first 64 parts are kept")
  expect(renderWaterfall({}, { links: undefined, runId: "r", startedAt: undefined })).toBe("")
})

const summary = {
  schema: "capacitylab.summary/2",
  precision: "exact",
  requests: 100,
  requests_sent: 100,
  failed: 0,
  failed_rate: 0,
  rps_actual: 1,
  latency_ms: { avg: 1, med: 1, p90: 1, p95: 1, p99: 1, max: 1 },
  statuses: { "2xx": 100 },
  unsent: 0,
  unsent_dispatch: 0,
  unsent_slot: 0,
  duration_s: 60,
  exemplars,
}
const partsOf = (shared: boolean) =>
  reportParts(
    {
      id: "run_x",
      status: "done",
      error: null,
      price: 0,
      refunded: 0,
      createdAt: 0,
      startedAt: 1_700_000_000_000,
      summary: null,
      spec: JSON.stringify({
        target_origin: "https://t.test",
        digest: "d",
        workflows: [],
        rps: 1,
        duration_s: 60,
        local: true,
        client: {
          cli_version: "1",
          command: "run",
          settings: [],
          links: { trace: TRACE, logs: "https://logs.example.com/?from={from}&to={to}" },
          notes_off: { few_rows: "the catalogue has ten goods" },
        },
      }),
    },
    JSON.stringify(summary),
    { shared },
  )

test("a public page has neither links nor reasons", () => {
  const own = partsOf(false)
  expect(own.header).toContain("https://logs.example.com/?from=1700000000000&#38;to=1700000060000")
  expect(own.body).toContain("tempo.example.com")
  expect(own.body).toContain("few_rows is turned off: the catalogue has ten goods")
  const shared = partsOf(true)
  expect(shared.header + shared.body).not.toMatch(/tempo|logs\.example|ten goods/)
})

const p95 = [{ label: "p95", bounds: [{ metric: "latency", percentile: 95, maxMs: 500 }] }] as const
const stage = (requests: number, over = {}) => ({ id: "s", duration_s: 60, requests, ...over })
const rules = (over: object, conditions: Parameters<typeof measurementNotes>[1] = p95) =>
  measurementNotes({ duration_s: 60, precision: "exact", ...over } as never, conditions).map(({ rule }) => rule)

test("every rule of the measurement has a case with and without it", () => {
  expect(rules({ stages: [stage(100)] })).toEqual([])
  expect(rules({}, [])).toEqual(["no_slo"])
  expect(rules({ stages: [stage(72)] })).toEqual(["few_samples"])
  expect(rules({ stages: [stage(72, { measure: false })] })).toEqual([])
  expect(rules({ precision: "coarse" })).toEqual(["old_engine"])
  expect(renderNotes([], measurementNotes({ duration_s: 60, precision: "coarse" }, p95), { old_engine: "known" })).toBe(
    '<h2>Notes</h2>\n<ul class="diagnostics"><li class="muted">old_engine is turned off: known</li></ul>',
  )
})

test("check names a profile without a limit, unless it says so or has a gate", () => {
  const advised = (load: Record<string, unknown>) => adviceOf(opened(load)).some(({ code }) => code === "no_slo")
  const run = { rps: 10, duration: "1m" }
  const stop = { when: [{ name: "slow", p95: "800ms" }] }
  expect(advised({ runs: { load: run } })).toBe(true)
  expect(advised({})).toBe(false)
  expect(advised({ stop, runs: { load: run } })).toBe(false)
  expect(advised({ runs: { load: { ...run, stop: "none" } } })).toBe(false)
  expect(advised({ runs: { load: { ...run, gate: true } } })).toBe(false)
  expect(advised({ runs: { load: run }, lint: { no_slo: "a warm-up of the stand" } })).toBe(false)
  expect(opened({ lint: { knee: "known since spring" } }).lint).toEqual({ knee: "known since spring" })
})
