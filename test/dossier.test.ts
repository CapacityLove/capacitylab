import { describe, expect, it } from "vitest"
import { buildDossier } from "../shared/views/dossier"
import { triggeredInsightsOf, selectInsights, insightsOf } from "../shared/analysis/views/insights"
import {
  comparableFactsFromSummary,
  comparableFactsOf,
  comparableReason,
  comparabilityColumnsOf,
  noiseComparable,
} from "../shared/analysis/comparability"
import { structuredStreamFindings, streamFindings, analyzeStreams } from "../shared/analysis/streams"
import type { Summary } from "../shared/analysis/summary"

const baseSummary = (extra: Record<string, unknown> = {}): Summary =>
  ({
    schema: "capacitylab.summary/2",
    precision: "exact",
    requests: 1000,
    failed_rate: 0.02,
    unsent_dispatch: 0,
    unsent_slot: 0,
    rps_actual: 20,
    duration_s: 50,
    latency_ms: { avg: 60, min: 5, med: 50, p90: 80, p95: 100, p99: 150, max: 500 },
    statuses: { "2xx": 980, "5xx": 20 },
    business_operations: 1000,
    planned: 1000,
    failures: [{ operation: "op1", method: "GET", path: "/a", requests: 1000, failed: 20, reasons: { "500": 20 } }],
    operations: [
      { operation: "op1", method: "GET", path: "/a", requests: 1000, latency_ms: { med: 50, p95: 100, p99: 150 } },
    ],
    workflows: [{ workflow: "w1", iterations: 1000, duration_ms: { med: 500, p95: 800, p99: 1200 } }],
    stream: {
      requests: 1000,
      events: 4000,
      output_tokens: 50000,
      first_event_ms: { med: 100, p95: 200, p99: 300 },
      duration_ms: { avg: 2000, med: 1800, p95: 4000 },
    },
    websocket: {
      sessions: 500,
      dropped: 0,
      messages: 3000,
      connect_ms: { med: 20, p95: 40, p99: 60 },
      reply_ms: { med: 10, p95: 30, p99: 50 },
      session_ms: { avg: 2000, med: 1800, p95: 4000 },
    },
    ...extra,
  }) as unknown as Summary

const spec = {
  target_origin: "https://shop.example.com",
  target_origins: ["https://shop.example.com"],
  digest: "digest-1",
  workflows: [{ id: "w1", name: "Browse", steps: 1 }],
  operations: [{ id: "op1", name: "GET /a", workflow: "w1", method: "GET", path: "/a" }],
  graph: { workflows: [] },
  schedule: [
    {
      id: "w1",
      role: "load",
      phases: [{ startsAfterSeconds: 0, durationSeconds: 50, startRateMilli: 20000, rateMilli: 20000 }],
    },
  ],
  rps: 20,
  duration_s: 50,
  planned_iterations: 1000,
  smoke: false,
  region: "fra",
  tags: ["release"],
  title: "Shop",
  capabilities: ["stream", "websocket"],
}

describe("operator dossier", () => {
  it("keeps units/denominators/scope separate and puts comparison at the top level", () => {
    const summary = baseSummary({
      previous: {
        run_id: "run_prev",
        created_at: "2026-01-01T00:00:00.000Z",
        explicit: false,
        same_scenario: true,
        same_schedule: true,
        rps_actual: 20,
        failed_rate: 0.01,
        latency_ms: { med: 40, p95: 90, p99: 120 },
      },
      noise: { runs: 3, p95: 0.1, operations: {}, workflows: {} },
    })
    const dossier = buildDossier({
      run: {
        id: "run_now",
        key_id: "key_1",
        status: "done",
        created_at: 1_700_000_000_000,
        finished_at: 1_700_000_050_000,
        price: 5,
        refunded: 0,
      },
      spec,
      owner: { key_id: "key_1", label: "Acme" },
      summary,
      feedback: [
        {
          id: "fb_1",
          run_id: "run_now",
          source: "agent",
          status: "open",
          message: "help",
          reply: null,
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
        },
      ],
      comparable_total: 3,
    }) as any
    expect(dossier.schema).toBe("capacitylab.dossier/1")
    expect(dossier.owner).toEqual({ key_id: "key_1", label: "Acme" })
    expect(JSON.stringify(dossier.owner)).not.toContain("email")
    expect(dossier.plan.digest).toBe("digest-1")
    expect(dossier.facts.iterations.unit).toBe("workflow_iterations")
    expect(dossier.facts.requests.value).toBe(1000)
    expect(dossier.facts.latency.scope).toBe("run")
    expect(dossier.facts.latency.precision).toBe("exact")
    expect(dossier.facts.latency.samples).toBe(1000)
    expect(dossier.facts.stream.samples).toBe(1000)
    expect(dossier.facts.stream.unit).toBe("streams")
    expect(dossier.facts.websocket.unit).toBe("websocket_sessions")
    expect(dossier.facts.websocket.messages.unit).toBe("websocket_messages")
    expect(dossier.comparison).toMatchObject({
      previous: { run_id: "run_prev", same_scenario: true },
      baseline: null,
      noise: { runs: 3 },
    })
    expect(dossier.history).toMatchObject({ comparable_total: 3, query: { key_id: "key_1", digest: "digest-1" } })
    expect(dossier.feedback).toHaveLength(1)
    expect(dossier.gaps.join(" ")).toContain("client")
  })

  it("keeps all triggered diagnostics and marks the ones hidden by the cabinet quota", () => {
    const failures = ["a", "b", "c", "d", "e"].map((operation) => ({
      operation,
      method: "GET",
      path: "/" + operation,
      requests: 1000,
      failed: 50,
      reasons: { "500": 50 },
    }))
    const stages = [
      {
        id: "s1",
        duration_s: 10,
        start_rps: 10,
        target_rps: 10,
        requests: 100,
        business_operations: 100,
        failed_rate: 0,
        latency_ms: { med: 40, p95: 100, p99: 120 },
        steps: [{ operation: "op1", requests: 100, failed: 0, latency_ms: { med: 30, p95: 100 } }],
      },
      {
        id: "s2",
        duration_s: 10,
        start_rps: 20,
        target_rps: 20,
        requests: 200,
        business_operations: 200,
        failed_rate: 0,
        latency_ms: { med: 60, p95: 260, p99: 400 },
        steps: [{ operation: "op1", requests: 200, failed: 0, latency_ms: { med: 30, p95: 260 } }],
      },
    ]
    const summary = baseSummary({
      stages,
      failures,
      duration_s: 20,
      requests: 300,
      planned: 300,
      business_operations: 300,
    })
    const triggered = triggeredInsightsOf(summary)
    const selected = selectInsights(triggered)
    expect(insightsOf(summary).filter((i) => i.rule !== "holds")).toEqual(selected)
    expect(triggered.length).toBeGreaterThan(4)
    const dossier = buildDossier({
      run: { id: "run_now", key_id: "key_1", status: "done", created_at: 1, finished_at: 2, price: 1, refunded: 0 },
      spec,
      owner: { key_id: "key_1", label: "Acme" },
      summary,
      feedback: [],
      comparable_total: 0,
    }) as any
    const diag = dossier.diagnostics.filter((d: any) => d.rule === "errors")
    expect(diag.length).toBe(5)
    expect(diag.slice(4).some((d: any) => d.shown_in_cabinet === false)).toBe(true)
    expect(diag.every((d: any) => typeof d.doc === "string" && d.scope && d.evidence)).toBe(true)
  })

  it("names dynamic gaps (overlapped, coarse, baseline, run flaw, few answers, missing generator)", () => {
    const summary = baseSummary({
      precision: "coarse",
      requests: 50,
      planned: 50,
      business_operations: 50,
      failures: [],
      operations: [],
      workflows: [],
      stream: undefined,
      websocket: undefined,
      generator_abort: { exit_code: 1, reason: "stopped" },
      duration_s: 10,
    })
    const dossier = buildDossier({
      run: { id: "run_gap", key_id: "key_1", status: "done", created_at: 1, finished_at: 2, price: 1, refunded: 0 },
      spec: { ...spec, overlapped: true },
      owner: { key_id: "key_1", label: "Acme" },
      summary,
      feedback: [],
      comparable_total: 0,
    }) as any
    const gaps = dossier.gaps.join("\n")
    expect(gaps).toContain("overlapped")
    expect(gaps).toContain("coarse")
    expect(gaps).toContain("baseline")
    expect(gaps).toContain("generator_abort")
    expect(gaps).toContain("too few answers")
    expect(gaps).toContain("summary.generator")
  })

  it("returns an empty diagnostics list when nothing fired (no synthetic holds)", () => {
    const summary = baseSummary({
      failed_rate: 0,
      failures: [],
      requests: 100,
      operations: [],
      workflows: [],
      stream: undefined,
      websocket: undefined,
      duration_s: 10,
    })
    const dossier = buildDossier({
      run: { id: "run_now", key_id: "key_1", status: "done", created_at: 1, finished_at: 2, price: 1, refunded: 0 },
      spec,
      owner: { key_id: "key_1", label: "Acme" },
      summary,
      feedback: [],
      comparable_total: 0,
    }) as any
    expect(dossier.diagnostics).toEqual([])
  })

  it("private_reports returns metadata only and never plan/facts/history", () => {
    const dossier = buildDossier({
      run: { id: "run_priv", key_id: "key_1", status: "done", created_at: 1, finished_at: 2, price: 1, refunded: 0 },
      spec: { ...spec, private_reports: true },
      owner: { key_id: "key_1", label: "Acme" },
      summary: baseSummary(),
      feedback: [
        {
          id: "fb_1",
          run_id: "run_priv",
          source: "agent",
          status: "open",
          message: "help",
          reply: null,
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
        },
      ],
      comparable_total: 5,
    }) as any
    expect(dossier).toMatchObject({
      schema: "capacitylab.dossier/1",
      analysis_available: false,
      reason: "private_reports",
    })
    expect(dossier.plan).toBeUndefined()
    expect(dossier.facts).toBeUndefined()
    expect(dossier.diagnostics).toBeUndefined()
    expect(dossier.comparison).toBeUndefined()
    expect(dossier.history).toBeUndefined()
    expect(dossier.feedback).toHaveLength(1)
    expect(dossier.owner).toEqual({ key_id: "key_1", label: "Acme" })
  })
})

describe("comparability and structured findings", () => {
  const facts = (over: Record<string, unknown> = {}) => ({
    status: "done",
    hasSummary: true,
    smoke: false,
    targetOrigins: ["https://a.example"],
    region: "fra",
    digest: "d1",
    rps: 10,
    durationS: 30,
    plannedIterations: 300,
    runFlaw: undefined,
    sloStopped: false,
    unsentShare: 0,
    ...over,
  })
  it("uses one predicate for comparable/noise and keeps reasons without self/other_key", () => {
    const current = facts()
    expect(comparableReason(current, facts({ digest: "d2", durationS: 60 }))).toEqual({
      comparable: true,
      same_scenario: false,
      same_schedule: false,
      reasons: [],
    })
    const other = comparableReason(
      current,
      facts({
        status: "stopped",
        smoke: true,
        overlapped: true,
        targetOrigins: ["https://b.example"],
        region: "iad",
        runFlaw: "generator_abort",
        sloStopped: true,
        unsentShare: 0.2,
        privateReports: true,
      }),
    )
    expect(other.comparable).toBe(false)
    expect(other.reasons).toEqual([
      "smoke",
      "unfinished",
      "overlapped",
      "other_origin",
      "other_region",
      "run_flaw",
      "slo_stop",
      "overloaded",
      "private_reports",
    ])
    expect(other.reasons).not.toContain("self")
    expect(other.reasons).not.toContain("other_key")
    expect(noiseComparable(comparableReason(current, facts({ digest: "d1" })))).toBe(true)
    expect(noiseComparable(comparableReason(current, facts({ digest: "d2" })))).toBe(false)
    expect(comparabilityColumnsOf(baseSummary())).toMatchObject({ runFlaw: null, sloStopped: false })
    expect(comparableFactsOf(spec)).toMatchObject({
      status: "done",
      hasSummary: true,
      targetOrigins: ["https://shop.example.com"],
      digest: "digest-1",
      region: "fra",
      rps: 20,
      durationS: 50,
      plannedIterations: 1000,
    })
    expect(comparableFactsFromSummary(spec, baseSummary())).toMatchObject({
      status: "done",
      hasSummary: true,
      sloStopped: false,
      unsentShare: 0,
    })
  })

  it("structured stream findings are the source of the string findings", () => {
    const stage = (id: string, rate: number, p95: number) => ({
      id,
      duration_s: 10,
      start_rps: rate,
      target_rps: rate,
      requests: rate * 10,
      business_operations: rate * 10,
      failed_rate: 0,
      latency_ms: { med: 10, p95: 20, p99: 30 },
      stream: {
        requests: 100,
        events: 100,
        output_tokens: 1000,
        first_event_ms: { med: 50, p95, p99: p95 * 1.2 },
        duration_ms: { avg: 1000, med: 1000, p95: 2000 },
      },
    })
    const analysis = analyzeStreams([stage("s1", 10, 100), stage("s2", 20, 400)] as any)
    const structured = structuredStreamFindings(analysis)
    expect(structured.length).toBeGreaterThan(0)
    expect(streamFindings(analysis)).toEqual(structured.map((finding) => finding.message))
    expect(structured[0]).toMatchObject({ rule: "stream_first_event_queue", severity: "warn" })
  })
})
