import { describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { generatorShortStage } from "../../shared/analysis/findings.js"
import { runFlaw, runHeld } from "../../shared/analysis/run-flaw.js"
import { detectSoakDrift, findLimitingStep } from "../../shared/analysis/stages.js"
import { analyzeStaircase, lastHeldStage } from "../../shared/analysis/staircase.js"
import { analyzeStreams, streamFindings } from "../../shared/analysis/streams.js"
import { analyzeWebsockets, websocketFindings } from "../../shared/analysis/websockets.js"
import {
  capacityVerdict,
  renderLatencyBreakdown,
  renderReport,
  renderSoakQuarters,
  renderStream,
  renderWebsocket,
} from "../../shared/analysis/report.js"
import { readLoadFolder } from "../folder.js"
import { initLoadFolder } from "../init.js"
import { formatSampleWarnings, sampleWarningsForCompiled, sampleWarningsForFolder } from "../samples.js"
import { compileExecutionSpec } from "../spec.js"

describe("Step 3: soak drift, smart staircase, sample warnings", () => {
  it("detects sustained soak latency drift q1 -> q4 and ignores interrupted soaks", () => {
    const drifting = {
      soak_quarters: [
        { quarter: "q1" as const, requests: 500, failed_rate: 0, latency_ms: { med: 40, p95: 80, p99: 110 } },
        { quarter: "q2" as const, requests: 500, failed_rate: 0, latency_ms: { med: 50, p95: 105, p99: 140 } },
        { quarter: "q3" as const, requests: 500, failed_rate: 0, latency_ms: { med: 65, p95: 130, p99: 180 } },
        { quarter: "q4" as const, requests: 500, failed_rate: 0, latency_ms: { med: 80, p95: 170, p99: 240 } },
      ],
    }
    const drift = detectSoakDrift(drifting)
    expect(drift).toBeDefined()
    expect(drift!.start_p95_ms).toBe(80)
    expect(drift!.end_p95_ms).toBe(170)
    expect(
      renderSoakQuarters({
        ...drifting,
        requests: 2000,
        failed_rate: 0,
        schema: "capacitylab.summary/2" as const,
        precision: "exact" as const,
        unsent_dispatch: 0,
        unsent_slot: 0,
        rps_actual: 10,
        duration_s: 3600,
        latency_ms: { avg: 60, min: 10, med: 55, p90: 120, p95: 140, p99: 200, max: 300 },
        statuses: { "2xx": 2000 },
      }),
    ).toContain("Latency drifted over time")

    // Interrupted soak (q3/q4 empty): never flags drift.
    const interrupted = {
      soak_quarters: [
        { quarter: "q1" as const, requests: 500, failed_rate: 0, latency_ms: { med: 40, p95: 80, p99: 110 } },
        { quarter: "q2" as const, requests: 0, failed_rate: 0, latency_ms: { med: 0, p95: 0, p99: 0 } },
        { quarter: "q3" as const, requests: 0, failed_rate: 0, latency_ms: { med: 0, p95: 0, p99: 0 } },
        { quarter: "q4" as const, requests: 0, failed_rate: 0, latency_ms: { med: 0, p95: 0, p99: 0 } },
      ],
    }
    expect(detectSoakDrift(interrupted)).toBeUndefined()
  })

  it("smart staircase: confirms degradation (transient dip is not limit), finds latency knee and limiting step", () => {
    const stages = [
      {
        id: "s1",
        duration_s: 60,
        start_rps: 10,
        target_rps: 10,
        requests: 600,
        business_operations: 600,
        failed_rate: 0,
        latency_ms: { med: 20, p95: 40, p99: 60 },
      },
      // Transient dip on s2 (2% errors), but s3 holds cleanly!
      {
        id: "s2",
        duration_s: 60,
        start_rps: 20,
        target_rps: 20,
        requests: 1200,
        business_operations: 1200,
        failed_rate: 0.02,
        latency_ms: { med: 25, p95: 50, p99: 80 },
      },
      // s3 holds errors <1%, and latency knee starts here (40 -> 130 ms, > 2x & +50ms)
      {
        id: "s3",
        duration_s: 60,
        start_rps: 40,
        target_rps: 40,
        requests: 2400,
        business_operations: 2400,
        failed_rate: 0,
        latency_ms: { med: 70, p95: 130, p99: 200 },
      },
      {
        id: "s4",
        duration_s: 60,
        start_rps: 80,
        target_rps: 80,
        requests: 4800,
        business_operations: 4800,
        failed_rate: 0.08,
        latency_ms: { med: 200, p95: 500, p99: 900 },
      },
    ]
    const analysis = analyzeStaircase({ stages, duration_s: 240 }, undefined)
    expect(analysis.transientDips.map((s) => s.id)).toEqual(["s2"])
    expect(analysis.held?.id).toBe("s3")
    expect(analysis.breaker?.stage.id).toBe("s4")
    expect(analysis.knee?.at.id).toBe("s3")

    const limiter = findLimitingStep({
      failures: [
        {
          operation: "checkout",
          method: "POST",
          path: "/checkout",
          requests: 1000,
          failed: 95,
          reasons: { "503": 95 },
        },
      ],
    })
    expect(limiter?.operation).toBe("checkout")
    const verdict = capacityVerdict(
      {
        stages,
        duration_s: 240,
        failures: [
          {
            operation: "checkout",
            method: "POST",
            path: "/checkout",
            requests: 1000,
            failed: 95,
            reasons: { "503": 95 },
          },
        ],
      },
      undefined,
    )
    expect(verdict).toContain("a one-off spike at s2")
    expect(verdict).toContain("latency knee at s3")
    expect(verdict).toContain("POST /checkout")
  })

  it("pre-flight sample warnings flag stages with < 100 planned iterations (non-blocking)", () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-samples-"))
    try {
      const loadDir = join(dir, "LOAD")
      initLoadFolder(loadDir, { application: "shop.example.com" })
      writeFileSync(
        join(loadDir, "scenario.arazzo.yaml"),
        `arazzo: "1.1.0"
info:
  title: "sample-test"
  version: "1"
sourceDescriptions:
  - name: "target"
    url: "./openapi.yaml"
    type: "openapi"
workflows:
  - workflowId: "browse"
    summary: "Open home page"
    steps:
      - stepId: "home"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1/get"
        successCriteria:
          - condition: "$statusCode == 200"
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  model:
    kind: "open"
    nominalRate: 2
  mix:
    browse: 100
  objective:
    kind: "none"
  units:
    browse:
      one: "visit"
      many: "visits"
  correlation:
    loadRunIdHeader: "x-capacitylab-load-run-id"
    profile: "capacitylab_target_telemetry"
    traceContext: "w3c"
  runs:
    tiny:
      rps: 2
      duration: "20s"
    good:
      rps: 10
      duration: "30s"
`,
        "utf8",
      )
      const parsed = readLoadFolder(loadDir)
      expect(Result.isSuccess(parsed)).toBe(true)
      if (Result.isFailure(parsed)) return
      const folderWarnings = sampleWarningsForFolder(parsed.success)
      expect(folderWarnings.map((w) => w.scope)).toEqual(["profile tiny"])
      expect(formatSampleWarnings(folderWarnings)).toContain("profile tiny")

      const compiled = compileExecutionSpec(parsed.success, {
        target: "https://shop.example.com",
        rps: 2,
        durationSeconds: 20,
      })
      expect(Result.isSuccess(compiled)).toBe(true)
      if (Result.isFailure(compiled)) return
      expect(sampleWarningsForCompiled(compiled.success, parsed.success)).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("the limit is a rate the target held, and one outcome for every reader of a run", () => {
  const stage = (id: string, start: number, target: number, seconds: number, failed = 0) => ({
    id,
    duration_s: seconds,
    start_rps: start,
    target_rps: target,
    requests: Math.round(((start + target) / 2) * seconds),
    business_operations: Math.round(((start + target) / 2) * seconds),
    failed_rate: failed,
    latency_ms: { med: 20, p95: 40, p99: 60 },
  })
  // The staircase the CLI itself recommends: ramp to a rate, then hold it.
  const rampHold = [
    stage("stage_1", 5, 5, 10),
    stage("stage_2", 5, 5, 60),
    stage("stage_3", 5, 10, 10),
    stage("stage_4", 10, 10, 60),
    stage("stage_5", 10, 20, 10),
  ]
  const summary = {
    requests: 1,
    failed_rate: 0,
    schema: "capacitylab.summary/2" as const,
    precision: "exact" as const,
    unsent_dispatch: 0,
    unsent_slot: 0,
    rps_actual: 1,
    duration_s: 0,
    latency_ms: { avg: 1, min: 1, med: 1, p90: 1, p95: 1, p99: 1, max: 1 },
    statuses: {},
  }

  it("a first stage short of iterations while the generator warms up does not hide the stages that held", () => {
    // A live run: the first 10 s at 2 it/s started 16 of 20 iterations, then every stage up to 10 it/s
    // held, and the run stopped on its SLO at 20 it/s. The report used to say no stage held.
    const warm = { ...stage("stage_1", 2, 2, 10), requests: 16, business_operations: 16 }
    const stages = [
      warm,
      stage("stage_2", 2, 2, 60),
      stage("stage_3", 2, 5, 10),
      stage("stage_4", 5, 5, 60),
      stage("stage_5", 5, 10, 10),
      stage("stage_6", 10, 10, 60),
      stage("stage_7", 10, 20, 10),
      stage("stage_8", 20, 20, 60),
    ]
    const stopped = {
      ...summary,
      duration_s: 250,
      stages,
      slo_stop: { stage_id: "stage_8", breached: ["p95 3386 ms >= 3000 ms"] },
    }
    expect(lastHeldStage(stopped, undefined)?.id).toBe("stage_6")
    expect(capacityVerdict(stopped, undefined)).toContain("The target met the SLO up to 10 it/s (stage stage_6")
    // A first stage that failed on errors is not a warm-up: it stays the stage that did not hold.
    expect(
      lastHeldStage(
        { ...summary, duration_s: 70, stages: [stage("a", 2, 2, 10, 0.3), stage("b", 2, 2, 60)] },
        undefined,
      ),
    ).toBeUndefined()
    // A middle stage that dips before the SLO stop, with the next stage held, is a one-off.
    const dip = [stage("s1", 5, 5, 60), stage("s2", 10, 10, 60, 0.02), stage("s3", 15, 15, 60), stage("s4", 20, 20, 60)]
    expect(
      lastHeldStage(
        { ...summary, duration_s: 240, stages: dip, slo_stop: { stage_id: "s4", breached: ["p95"] } },
        undefined,
      )?.id,
    ).toBe("s3")
    // Only the warm-up stage is forgiven: a short first stage followed by a failed one held nothing.
    expect(
      lastHeldStage({ ...summary, duration_s: 70, stages: [warm, stage("b", 2, 2, 60, 0.3)] }, undefined),
    ).toBeUndefined()
  })

  it("a healthy ramp to the rate whose hold failed is not the limit", () => {
    const failedHold = [...rampHold, stage("stage_6", 20, 20, 60, 0.2)]
    expect(lastHeldStage({ ...summary, duration_s: 210, stages: failedHold }, undefined)?.id).toBe("stage_4")
    const stopped = {
      ...summary,
      duration_s: 180,
      stages: failedHold,
      slo_stop: { stage_id: "stage_6", breached: ["p95 900 ms >= 800 ms"] },
    }
    expect(lastHeldStage(stopped, undefined)?.id).toBe("stage_4")
    expect(capacityVerdict(stopped, undefined)).toContain("The target met the SLO up to 10 it/s (stage stage_4")
    // A plain staircase of ramps keeps its meaning: the rate reached before the ramp that failed.
    const ramps = [stage("s1", 50, 50, 60), stage("s2", 50, 100, 60), stage("s3", 100, 200, 60, 0.08)]
    expect(lastHeldStage({ ...summary, duration_s: 180, stages: ramps }, undefined)?.id).toBe("s2")
    // The hold at the very first rate failed: nothing held.
    expect(
      lastHeldStage(
        { ...summary, duration_s: 70, stages: [stage("a", 5, 5, 10), stage("b", 5, 5, 60, 0.3)] },
        undefined,
      ),
    ).toBeUndefined()
  })

  it("runFlaw and runHeld: what is not a measurement, and what held a constant rate", () => {
    expect(runFlaw(summary)).toBeUndefined()
    expect(runFlaw({ ...summary, setup: { ok: false } })).toBe("setup_failed")
    expect(runFlaw({ ...summary, target_stop: { reason: "no_response" } })).toBe("target_stop")
    expect(runFlaw({ ...summary, generator_abort: { exit_code: 108 } })).toBe("generator_abort")
    expect(runFlaw({ ...summary, requests: 0 })).toBe("no_requests")
    const regions = [
      { region: "fra", weight: 60, share: 0.6, requests: 1 },
      { region: "iad", weight: 40, share: 0.4, lost: true as const },
    ]
    expect(runFlaw({ ...summary, regions })).toBe("lost_region")
    // After an SLO stop the Worker destroys the other machines itself: that is not a loss.
    expect(runFlaw({ ...summary, regions, slo_stop: { breached: ["x"] } })).toBeUndefined()

    expect(runHeld({ ...summary, requests: 6000 })).toBe(true)
    expect(runHeld({ ...summary, slo_stop: { breached: ["x"] } })).toBe(false)
    expect(runHeld({ ...summary, failed_rate: 0.01 })).toBe(false)
    expect(runHeld({ ...summary, requests: 6000, business_operations: 6000, unsent_slot: 200 })).toBe(true)
    expect(runHeld({ ...summary, requests: 6000, business_operations: 6000, unsent_slot: 9000 })).toBe(false)
  })
})

it("a run without a summary renders its status page instead of crashing the report", () => {
  const html = renderReport(
    {
      id: "run_x",
      status: "stopped",
      error: "stopped_by_user",
      price: 1,
      refunded: 1,
      createdAt: 0,
      spec: "{}",
      summary: null,
    },
    "",
  )
  expect(html).toContain("run_x")
})

it("a failed hold after a held ramp to the same rate is not called the first stage", () => {
  const stage = (id: string, from: number, to: number, failed_rate: number) => ({
    id,
    duration_s: 60,
    start_rps: from,
    target_rps: to,
    requests: ((from + to) / 2) * 60,
    business_operations: ((from + to) / 2) * 60,
    failed_rate,
    latency_ms: { med: 10, p95: 20, p99: 30 },
  })
  const verdict = capacityVerdict(
    { stages: [stage("ramp", 0, 50, 0), stage("hold", 50, 50, 0.3)], duration_s: 120 },
    undefined,
  )
  expect(verdict).toContain("No rate held")
  expect(verdict).not.toContain("first stage")
})

describe("streaming report", () => {
  it("shows time to first event and the reported token rate, and nothing without streams", () => {
    const base = {
      requests: 120,
      failed_rate: 0,
      schema: "capacitylab.summary/2" as const,
      precision: "exact" as const,
      unsent_dispatch: 0,
      unsent_slot: 0,
      rps_actual: 2,
      duration_s: 60,
      latency_ms: { avg: 3000, min: 900, med: 2800, p90: 4000, p95: 4500, p99: 5200, max: 6000 },
      statuses: { "2xx": 120 },
    }
    expect(renderStream(base)).toBe("")
    const html = renderStream({
      ...base,
      stream: { requests: 120, events: 9000, output_tokens: 6000, first_event_ms: { med: 310, p95: 820, p99: 1400 } },
    })
    expect(html).toContain("<h2>Streaming</h2>")
    expect(html).toContain("820 ms")
    expect(html).toContain("6000 (100/s)")
    expect(
      renderStream({
        ...base,
        stream: { requests: 1, events: 3, output_tokens: 0, first_event_ms: { med: 1, p95: 1, p99: 1 } },
      }),
    ).toContain("not reported")
  })

  it("shows per-step SSE metrics in Streaming (when >1 SSE step) and in operations breakdown", () => {
    const base = {
      requests: 200,
      failed_rate: 0,
      schema: "capacitylab.summary/2" as const,
      precision: "exact" as const,
      unsent_dispatch: 0,
      unsent_slot: 0,
      rps_actual: 4,
      duration_s: 50,
      latency_ms: { avg: 3000, min: 900, med: 2800, p90: 4000, p95: 4500, p99: 5200, max: 6000 },
      statuses: { "2xx": 200 },
      stream: {
        requests: 200,
        events: 5000,
        output_tokens: 5000,
        first_event_ms: { med: 500, p95: 1500, p99: 2000 },
        no_first_event: 3,
      },
      operations: [
        {
          operation: "suggest",
          method: "POST",
          path: "/suggest",
          requests: 100,
          latency_ms: { med: 800, p95: 1200, p99: 1500 },
          stream: {
            requests: 100,
            events: 1000,
            output_tokens: 1000,
            first_event_ms: { med: 150, p95: 220, p99: 300 },
            no_first_event: 0,
            endings: { done: 100 },
          },
        },
        {
          operation: "chat",
          method: "POST",
          path: "/chat",
          requests: 100,
          latency_ms: { med: 5000, p95: 8000, p99: 9000 },
          stream: {
            requests: 100,
            events: 4000,
            output_tokens: 4000,
            first_event_ms: { med: 1100, p95: 1800, p99: 2100 },
            no_first_event: 3,
            endings: { done: 97, timeout: 3 },
          },
        },
      ],
    }
    const streamHtml = renderStream(base)
    expect(streamHtml).toContain("<th>Step</th>")
    expect(streamHtml).toContain("suggest")
    expect(streamHtml).toContain("chat")
    expect(streamHtml).toContain("3 without first event")
    expect(streamHtml).toContain("timeout ×3")

    const opsHtml = renderLatencyBreakdown(base)
    expect(opsHtml).toContain("first event p50 150 ms, p95 220 ms")
    expect(opsHtml).toContain("first event p50 1100 ms, p95 1800 ms, 3 without first event")
  })
})

describe("stream analysis", () => {
  // A vLLM-like server: 60 s stages; streams last ~1 s until 8 at once, then the first token queues.
  const stage = (id: string, rps: number, firstP95: number, durationMs: number, tokensPerStream: number) => ({
    id,
    duration_s: 60,
    start_rps: rps,
    target_rps: rps,
    requests: rps * 60,
    business_operations: rps * 60,
    failed_rate: 0,
    latency_ms: { med: durationMs, p95: durationMs * 1.2, p99: durationMs * 1.4 },
    stream: {
      requests: rps * 60,
      events: rps * 60 * tokensPerStream,
      output_tokens: rps * 60 * tokensPerStream,
      first_event_ms: { med: firstP95 * 0.7, p95: firstP95, p99: firstP95 * 1.2 },
      duration_ms: { avg: durationMs, med: durationMs, p95: durationMs * 1.2 },
    },
  })
  it("finds where the first token queues, the concurrency before it, a token plateau and slower streams", () => {
    const stages = [
      stage("s1", 2, 200, 1000, 50),
      stage("s2", 4, 220, 1000, 50),
      stage("s3", 8, 900, 2600, 50),
      stage("s4", 12, 1800, 4000, 50),
      stage("s5", 18, 2600, 5000, 34),
    ]
    const analysis = analyzeStreams(stages)
    expect(analysis.stages.map((row) => Math.round(row.concurrency!))).toEqual([2, 4, 21, 48, 90])
    expect(analysis.firstEventKnee?.at.stage.id).toBe("s3")
    expect(analysis.firstEventKnee?.before?.stage.id).toBe("s2")
    expect(analysis.tokenPlateau?.at.stage.id).toBe("s5")
    expect(analysis.streamSlowdown?.to.stage.id).toBe("s3")
    const text = streamFindings(analysis).join("\n")
    expect(text).toContain("The first token started to queue at stage s3")
    expect(text).toContain("It served about 4.0 streams at once")
    expect(text).toContain("Token throughput stopped growing")
    expect(text).toContain("Each stream got slower")
  })
  it("says there is room when nothing queued, and skips stages with too few streams", () => {
    const analysis = analyzeStreams([
      stage("s1", 2, 200, 1000, 50),
      stage("s2", 4, 210, 1000, 50),
      { ...stage("s0", 0.1, 5000, 1000, 50) },
    ])
    expect(analysis.stages).toHaveLength(2)
    expect(streamFindings(analysis)).toEqual([
      "The first token did not queue up to stage s2 (~4.0 streams at once) (p95 210 ms), 200 tokens/s: the model server has room above this load.",
    ])
  })
})

describe("websocket analysis", () => {
  // Sessions of 30 s on 60 s stages: 2 sessions/s keep ~60 connections open.
  const stage = (id: string, rps: number, connectP95: number, replyP95: number, dropped = 0) => ({
    id,
    duration_s: 60,
    start_rps: rps,
    target_rps: rps,
    requests: rps * 60,
    business_operations: rps * 60,
    failed_rate: dropped / (rps * 60),
    latency_ms: { med: connectP95 / 2, p95: connectP95, p99: connectP95 },
    websocket: {
      sessions: rps * 60,
      dropped,
      messages: rps * 60 * 10,
      connect_ms: { med: connectP95 / 2, p95: connectP95, p99: connectP95 * 1.2 },
      reply_ms: { med: replyP95 / 2, p95: replyP95, p99: replyP95 * 1.2 },
      session_ms: { avg: 30_000, med: 30_000, p95: 30_000 },
    },
  })
  it("finds the reply knee with the connections before it, a slow handshake and drops", () => {
    const analysis = analyzeWebsockets([
      stage("s1", 2, 40, 20),
      stage("s2", 4, 45, 25),
      stage("s3", 8, 300, 140, 0),
      stage("s4", 16, 900, 600, 40),
    ])
    expect(analysis.stages.map((row) => Math.round(row.connections))).toEqual([60, 120, 240, 480])
    expect(analysis.replyKnee?.at.stage.id).toBe("s3")
    expect(analysis.connectKnee?.at.stage.id).toBe("s3")
    expect(analysis.drops?.at.stage.id).toBe("s4")
    const text = websocketFindings(analysis).join("\n")
    expect(text).toContain("The server started closing sessions early at stage s4 (~480 connections open)")
    expect(text).toContain("Message handling started to queue at stage s3")
    expect(text).toContain("It answered within p95 25 ms at ~120 connections")
    expect(text).toContain("Accepting connections slowed at stage s3")
  })
  it("reads drops from the first stage as a timeout, and says there is room when nothing happened", () => {
    expect(
      websocketFindings(analyzeWebsockets([stage("s1", 2, 40, 20, 30), stage("s2", 4, 40, 20, 60)])).join(" "),
    ).toContain("idle timeout")
    expect(websocketFindings(analyzeWebsockets([stage("s1", 2, 40, 20), stage("s2", 4, 42, 22)]))).toEqual([
      "Replies and handshakes did not queue and no session dropped up to stage s2 (~120 connections open) (reply p95 22 ms): the server has room above this load.",
    ])
  })
  it("says the generator, not the server, ran short when a stage did not start its sessions", () => {
    // The live run of the stub: 160 VUs, 10 s sessions, stages planned up to 40 sessions/s.
    const short = { ...stage("s3", 20, 40, 20), start_rps: 10, business_operations: 13 * 60 }
    short.websocket = { ...short.websocket, session_ms: { avg: 10_000, med: 10_000, p95: 10_000 } }
    const text = websocketFindings(analyzeWebsockets([stage("s1", 5, 40, 20), stage("s2", 8, 40, 20), short])).join(" ")
    expect(text).toContain("The generator started only 13 of the planned 15 sessions/s at stage s3")
    expect(text).toContain("Raise --max-vus to about 240")
    expect(text).not.toContain("has room")
  })
  it("generator-engine, A game longer than a stage", () => {
    // Sessions of 8 minutes on 2-minute stages: every tick started (planned − unsent = planned), few finished in the stage.
    const game = (id: string, rps: number) => ({
      ...stage(id, rps, 40, 20),
      duration_s: 120,
      business_operations: 0,
      planned: rps * 120,
      unsent_dispatch: 0,
      unsent_slot: 0,
    })
    const text = websocketFindings(
      analyzeWebsockets([game("s1", 2), game("s2", 4), game("s3", 8)], [120, 120, 120]),
    ).join(" ")
    expect(text).not.toContain("The generator started only")
  })
  it("load-rooms, a stage drained past its schedule is not short of the generator", () => {
    // The live check: 0.1 rooms/s for 90 s, 9 planned and started, the stage measured with its 34 s drain.
    const row = {
      stage: {
        ...stage("stage_1", 0.1, 40, 20),
        start_rps: 0.1,
        duration_s: 90,
        business_operations: 9,
        planned: 9,
        unsent_dispatch: 0,
        unsent_slot: 0,
      },
      elapsed: 124,
    }
    expect(generatorShortStage([row])).toBeUndefined()
    expect(generatorShortStage([{ ...row, stage: { ...row.stage, unsent_slot: 3 } }])?.started).toBeCloseTo(6 / 90)
  })
  it("a stage stopped early by slo_stop with drain is not blamed on VUs when unsent_slot and unsent_dispatch are zero", () => {
    // Live check R15: 8 it/s planned for 30 s, stopped by slo_stop at ~20 s (162/162 ticks started), drained 3 s -> elapsed 23 s.
    const row = {
      stage: {
        id: "stage_1",
        duration_s: 30,
        start_rps: 8,
        target_rps: 8,
        requests: 162,
        business_operations: 162,
        failed_rate: 0,
        latency_ms: { med: 1553, p95: 3006, p99: 3023 },
        planned: 162,
        unsent_dispatch: 0,
        unsent_slot: 0,
        stream: {
          requests: 162,
          events: 324,
          output_tokens: 3564,
          first_event_ms: { med: 203, p95: 512, p99: 520 },
          no_first_event: 0,
          duration_ms: { avg: 2250, med: 1553, p95: 3006 },
        },
      },
      elapsed: 23,
    }
    expect(generatorShortStage([row])).toBeUndefined()
    expect(streamFindings(analyzeStreams([row.stage], [23])).join(" ")).not.toContain("The generator started only")
  })
  it("counts a room's seats in the advice to raise --max-vus", () => {
    const short = { ...stage("s3", 20, 40, 20), start_rps: 10, business_operations: 13 * 60 }
    short.websocket = { ...short.websocket, session_ms: { avg: 10_000, med: 10_000, p95: 10_000 } }
    const text = websocketFindings(
      analyzeWebsockets([stage("s1", 5, 40, 20), stage("s2", 8, 40, 20), short], undefined, 10),
    ).join(" ")
    expect(text).toContain("Raise --max-vus to about 2400")
  })
  it("does not blame the generator for a stage the server had already slowed", () => {
    // Replies queue at s2; at s3 slow sessions hold the VUs and fewer start: that is the server.
    const late = { ...stage("s3", 20, 300, 600), start_rps: 10, business_operations: 13 * 60 }
    const text = websocketFindings(
      analyzeWebsockets([stage("s1", 5, 40, 20), { ...stage("s2", 8, 40, 200) }, late]),
    ).join(" ")
    expect(text).toContain("Message handling started to queue at stage s2")
    expect(text).not.toContain("The generator started only")
  })
  it("renders the WebSocket section only when the run had sessions", () => {
    const base = {
      requests: 120,
      failed_rate: 0,
      schema: "capacitylab.summary/2" as const,
      precision: "exact" as const,
      unsent_dispatch: 0,
      unsent_slot: 0,
      rps_actual: 2,
      duration_s: 120,
      latency_ms: { avg: 40, min: 10, med: 30, p90: 50, p95: 60, p99: 80, max: 90 },
      statuses: { "1xx": 120 },
    }
    expect(renderWebsocket(base)).toBe("")
    const html = renderWebsocket({
      ...base,
      stages: [stage("s1", 2, 40, 20), stage("s2", 4, 42, 22)],
      websocket: stage("s2", 4, 42, 22).websocket,
    })
    expect(html).toContain("<h2>WebSocket</h2>")
    expect(html).toContain("Open at once")
  })
})
