import { describe, expect, it } from "vitest"
import { Schema } from "effect"
import { histogramOf } from "../shared/analysis/histogram"
import { Summary as SummarySchema, type Summary } from "../shared/analysis/summary"
import { renderStream } from "../shared/analysis/report"
import { mergeSummaries } from "../src/merge"
import { buildDossier } from "../shared/views/dossier"

const hist = (samples: ReadonlyArray<number>) =>
  histogramOf(
    samples.map((ms) => [ms * 1000, 1] as const),
    7,
  )

const baseSummary = (stream: Partial<NonNullable<Summary["stream"]>>): Summary =>
  ({
    schema: "capacitylab.summary/2",
    precision: "exact",
    requests: 100,
    failed_rate: 0,
    unsent_dispatch: 0,
    unsent_slot: 0,
    rps_actual: 10,
    duration_s: 10,
    latency_ms: { avg: 60, min: 5, med: 50, p90: 80, p95: 100, p99: 150, max: 500 },
    statuses: { "2xx": 100 },
    business_operations: 100,
    planned: 100,
    stream: {
      requests: 100,
      events: 1000,
      output_tokens: 4000,
      first_event_ms: { med: 100, p95: 200, p99: 300 },
      first_event_hist: hist([200]),
      no_first_event: 0,
      duration_ms: { avg: 2000, med: 1800, p95: 4000 },
      ...stream,
    },
  }) as unknown as Summary

describe("llm-inference-metrics: summary, merge, report, dossier", () => {
  it("merges cache and reasoning, and says when a provider reports neither", () => {
    const usage = {
      cache_read: 900,
      cache_write: 0,
      cache_input: 1000,
      cache_known: 1,
      cache_hits: 1,
      reasoning_known: 0,
      input_len: { med: 1000, p95: 1000 },
      input_len_hist: hist([1000]),
      first_event_hit_ms: { med: 50, p95: 50, p99: 50 },
      first_event_hit_hist: hist([50]),
    }
    const miss = {
      cache_read: 0,
      cache_write: 0,
      cache_input: 1000,
      cache_known: 1,
      cache_hits: 0,
      reasoning: 10,
      reasoning_output: 40,
      reasoning_known: 1,
      first_event_miss_ms: { med: 400, p95: 400, p99: 400 },
      first_event_miss_hist: hist([400]),
    }
    const merged = mergeSummaries([
      { region: "fra", weight: 1, summary: baseSummary({ usage }) },
      { region: "iad", weight: 1, summary: baseSummary({ usage: miss }) },
    ])!
    expect(Schema.is(SummarySchema)(merged)).toBe(true)
    expect(merged.stream?.usage).toMatchObject({ cache_read: 900, cache_input: 2000, cache_hits: 1, reasoning: 10 })
    expect(merged.stream?.usage?.input_len?.med).toBeCloseTo(1000, -1)
    const text = renderStream(merged)
    expect(text).toContain("prompt cache 45.0% of input tokens (of 2 streams that report it)")
    expect(text).toMatch(/first event p50 .* on a cache hit, .* on a miss/u)
    expect(text).toContain("reasoning 25.0% of output tokens (of 1 streams that report it)")
    const silent = renderStream(baseSummary({ usage: { cache_known: 0, reasoning_known: 0 } }))
    expect(silent).toContain("prompt cache not reported")
    expect(silent).not.toContain("prompt cache 0")
  })
  it("accepts new stream fields in the summary schema and merges them", () => {
    const a = baseSummary({
      itl_ms: { med: 20, p95: 60, p99: 90 },
      itl_gaps: 10,
      tpot_ms: { med: 30, p95: 45, p99: 50 },
      tpot_hist: hist([30, 40, 50]),
      no_tpot: 1,
      finish: { stop: 80, length: 20 },
      cost_micros: 135_000,
      priced_streams: 100,
      no_cost: 0,
    })
    const b = baseSummary({
      itl_ms: { med: 40, p95: 50, p99: 120 },
      itl_gaps: 5,
      tpot_ms: { med: 10, p95: 20, p99: 25 },
      tpot_hist: hist([10, 20, 40]),
      no_tpot: 2,
      finish: { stop: 10, tool_calls: 5, length: 5 },
      cost_micros: 65_000,
      priced_streams: 20,
      no_cost: 3,
    })
    expect(() => Schema.decodeUnknownSync(SummarySchema)(a)).not.toThrow()
    const merged = mergeSummaries([
      { region: "fra", weight: 60, summary: a },
      { region: "iad", weight: 40, summary: b },
    ])!
    expect(merged.stream!.itl_ms).toEqual({ med: 40, p95: 60, p99: 120 })
    expect(merged.stream!.itl_gaps).toBe(15)
    expect(merged.stream!.no_tpot).toBe(3)
    expect(merged.stream!.cost_micros).toBe(200_000)
    expect(merged.stream!.priced_streams).toBe(120)
    expect(merged.stream!.no_cost).toBe(3)
    expect(merged.stream!.finish).toEqual({ stop: 90, length: 25, tool_calls: 5 })
    expect(merged.stream!.tpot_hist).toBeDefined()
    expect(merged.stream!.tpot_ms!.p95).toBeGreaterThan(30)
    expect(() => Schema.decodeUnknownSync(SummarySchema)(merged)).not.toThrow()
  })

  it("re-folds more than 16 finish reasons deterministically after merge", () => {
    const finishA = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${String(i).padStart(2, "0")}`, 10 - i]))
    const finishB = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`k${String(i + 10).padStart(2, "0")}`, i + 1]),
    )
    const merged = mergeSummaries([
      { region: "fra", weight: 1, summary: baseSummary({ finish: finishA }) },
      { region: "iad", weight: 1, summary: baseSummary({ finish: finishB }) },
    ])!
    const finish = merged.stream!.finish!
    expect(Object.keys(finish)).toHaveLength(16)
    expect(finish["other"]).toBeGreaterThan(0)
    expect(merged.stream!.finish).toEqual(
      mergeSummaries([
        { region: "iad", weight: 1, summary: baseSummary({ finish: finishB }) },
        { region: "fra", weight: 1, summary: baseSummary({ finish: finishA }) },
      ])!.stream!.finish,
    )
  })

  it("renders ITL, TPOT, no_tpot, finish and cost while leaving old summaries unchanged", () => {
    const summary = baseSummary({
      itl_ms: { med: 20, p95: 60, p99: 90 },
      itl_gaps: 10,
      tpot_ms: { med: 30, p95: 45, p99: 50 },
      no_tpot: 2,
      finish: { stop: 90, length: 10 },
      cost_micros: 135_000,
      priced_streams: 98,
      no_cost: 2,
    })
    const html = renderStream(summary)
    expect(html).toContain("ITL p50 20 ms")
    expect(html).toContain("TPOT p50 30 ms/token")
    expect(html).toContain("2 without TPOT")
    expect(html).toContain("finish stop ×90, length ×10")
    expect(html).toContain("$0.135")
    expect(html).toContain("from provider usage and LOAD/ prices")
    const old = baseSummary({})
    const oldHtml = renderStream(old)
    expect(oldHtml).not.toContain("ITL")
    expect(oldHtml).not.toContain("TPOT")
    expect(oldHtml).not.toContain("estimated cost")
    expect(renderStream(baseSummary({ cost_micros: 1_350, priced_streams: 1 }))).toContain("$0.00135")
  })

  it("exposes the new stream fields in the operator dossier", () => {
    const summary = baseSummary({
      itl_ms: { med: 20, p95: 60, p99: 90 },
      tpot_ms: { med: 30, p95: 45, p99: 50 },
      no_tpot: 2,
      finish: { stop: 98, length: 2 },
      cost_micros: 135_000,
      priced_streams: 100,
      no_cost: 0,
    })
    const spec = {
      target_origin: "https://shop.example.com",
      target_origins: ["https://shop.example.com"],
      digest: "digest-1",
      workflows: [{ id: "w1", name: "Browse", steps: 1 }],
      operations: [],
      graph: { workflows: [] },
      schedule: [],
      rps: 10,
      duration_s: 10,
      planned_iterations: 100,
      smoke: false,
      region: "fra",
      tags: [],
      title: "Shop",
      capabilities: ["stream"],
    }
    const dossier = buildDossier({
      run: {
        id: "run_now",
        key_id: "key_1",
        status: "done",
        created_at: 1_700_000_000_000,
        finished_at: 1_700_000_010_000,
        price: 1,
        refunded: 0,
      },
      spec,
      owner: { key_id: "key_1", label: "Acme" },
      summary,
      feedback: [],
      comparable_total: 0,
    }) as any
    expect(dossier.facts.stream.itl_ms).toEqual({ med: 20, p95: 60, p99: 90 })
    expect(dossier.facts.stream.tpot_ms).toEqual({ med: 30, p95: 45, p99: 50 })
    expect(dossier.facts.stream.no_tpot).toBe(2)
    expect(dossier.facts.stream.finish).toEqual({ stop: 98, length: 2 })
    expect(dossier.facts.stream.cost_micros).toBe(135_000)
  })
})
