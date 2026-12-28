// capacitylab.summary/2: сводки, переведённые в D1 из прежнего формата, и бюджет размера худшего случая.
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { histogramOf, histogramTotal, type Histogram } from "../shared/analysis/histogram"
import { StoredSummary, Summary, SUMMARY_MAX_BYTES } from "../shared/analysis/summary"
import { diagnoseStreams } from "../shared/analysis/streams"
import { loadReason, REASON_HINTS_EN } from "../shared/analysis/texts"
import { renderStream } from "../shared/analysis/report"
import { mergeSummaries } from "../src/merge"
import { eq } from "drizzle-orm"
import { runs } from "../src/db"
import { call, db, fakeLauncher, issueKey, startRun, storeRawSummary } from "./helpers"
// Настоящие сводки прогонов своих ключей e2e-* по заглушкам (D1, 2026-11…12), от первой до последней версии
// прежнего генератора, в том виде, в каком их перевёл в summary/2 разовый перевод D1 (задача 22a):
// ступени, стримы, WebSocket, фон, soak, регионы, ошибки, кеш, сравнение, без гистограммы.
import real from "./fixtures/converted-summaries.json"

const fixtures = real as unknown as ReadonlyArray<{ covers: string[]; summary: Summary }>
const decode = Schema.decodeUnknownSync(Summary)

describe("сводки, переведённые в summary/2", () => {
  it("сводки всех версий прежнего генератора проходят схему summary/2 с пометкой «грубо»", () => {
    expect(new Set(fixtures.flatMap((row) => row.covers))).toEqual(
      new Set([
        "oldest",
        "background",
        "no_hist",
        "soak",
        "regions",
        "cache",
        "previous",
        "stream",
        "slo_stop",
        "stages",
        "websocket",
        "failures",
      ]),
    )
    for (const { covers, summary } of fixtures) {
      expect(() => decode(summary), covers.join()).not.toThrow()
      expect([summary.schema, summary.precision]).toEqual(["capacitylab.summary/2", "coarse"])
      expect(Schema.decodeUnknownSync(StoredSummary)(summary)).toBe(summary)
    }
  })

  it("одна сводка не summary/2 не роняет список, прогон и сравнение ключа: вместо неё null", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const finish = async (idem: string) => {
      const run = await startRun(fake, key, idem)
      const token = fake.state.started.at(-1)!.runToken
      await call(fake, "GET", `/runs/${run.body.id}/job`, { token })
      expect(
        (await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, body: fixtures[0]!.summary })).status,
      ).toBe(200)
      return run.body.id as string
    }
    const bad = await finish("bad-row-1")
    await db
      .update(runs)
      .set(await storeRawSummary(bad, JSON.stringify({ requests: 1, dropped: 0 })))
      .where(eq(runs.id, bad))
    const good = await finish("bad-row-2")
    const list = await call(fake, "GET", "/runs", { token: key })
    expect(list.status).toBe(200)
    expect(list.body.runs.map((run: { id: string }) => run.id)).toEqual(expect.arrayContaining([bad, good]))
    const one = await call(fake, "GET", `/runs/${bad}`, { token: key })
    expect([one.status, one.body.summary]).toEqual([200, null])
    // Сравнение следующего прогона пропускает испорченную строку, а не падает.
    expect((await call(fake, "GET", `/runs/${good}`, { token: key })).status).toBe(200)
    expect((await call(fake, "GET", `/reports/${good}`, { token: key })).status).toBe(200)
  })

  it("сводка не summary/2 — понятная ошибка, а не угаданный перевод", () => {
    const {
      schema: _schema,
      precision: _precision,
      unsent_dispatch: _dispatch,
      unsent_slot: _slot,
      ...old
    } = fixtures[0]!.summary
    expect(() => Schema.decodeUnknownSync(StoredSummary)({ ...old, dropped: 0 })).toThrow(
      "The run summary is not capacitylab.summary/2 (schema: null).",
    )
  })

  it("гистограмма вне 0,5 µs…2^40 µs не проходит схему: перцентиль всегда конечен", () => {
    expect(() => decode({ ...fixtures[0]!.summary, latency_hist: { scale: 7, offset: 6_000, counts: [1] } })).toThrow()
    expect(() => decode({ ...fixtures[0]!.summary, latency_hist: { scale: -10, offset: 1, counts: [1] } })).toThrow()
  })

  it("склейка точной и переведённой сводок — при масштабе переведённой и с пометкой «грубо»", () => {
    const coarse = fixtures.find(({ covers }) => covers.includes("stages"))!.summary
    const exact = { ...coarse, precision: "exact" as const, latency_hist: histogramOf([[40_000, coarse.requests]], 7) }
    const merged = mergeSummaries([
      { region: "fra", weight: 50, summary: exact },
      { region: "iad", weight: 50, summary: coarse },
    ])!
    expect([merged.precision, merged.latency_hist?.scale, merged.unsent_slot]).toEqual([
      "coarse",
      3,
      exact.unsent_slot + coarse.unsent_slot,
    ])
    expect(histogramTotal(merged.latency_hist!)).toBe(coarse.requests * 2)
  })

  it("блок otlp проходит схему и складывается по регионам; без экспорта его нет", () => {
    const base = fixtures[0]!.summary
    const fra = { ...base, otlp: { exported: { points: 10, spans: 2 }, dropped: { points: 0, spans: 0 } } }
    const iad = {
      ...base,
      otlp: {
        exported: { points: 5, spans: 1, seconds: 2 },
        dropped: { points: 3, spans: 4, seconds: 1 },
        last_error: "otlp: 503",
      },
    }
    expect(decode(iad).otlp).toEqual(iad.otlp)
    const merged = mergeSummaries([
      { region: "fra", weight: 50, summary: fra },
      { region: "iad", weight: 50, summary: iad },
    ])!
    expect(merged.otlp).toEqual({
      exported: { points: 15, spans: 3, seconds: 2 },
      dropped: { points: 3, spans: 4, seconds: 1 },
      last_error: "otlp: 503",
    })
    expect(mergeSummaries([{ region: "fra", weight: 1, summary: base }])!.otlp).toBeUndefined()
  })

  it("склейка stream складывает first_event_hist и no_first_event (включая пустой регион и разложение по шагам)", () => {
    const base = fixtures[0]!.summary
    const histA = histogramOf(
      [
        [150_000, 80],
        [300_000, 20],
      ],
      7,
    )
    const histChatA = histogramOf([[1_000_000, 100]], 7)
    const opLat = histogramOf([[5_000_000, 100]], 7)
    const stepLat = histogramOf([[5_000_000, 50]], 4)
    const partA: Summary = {
      ...base,
      precision: "exact",
      requests: 100,
      stream: {
        requests: 100,
        events: 500,
        output_tokens: 500,
        first_event_ms: { med: 150, p95: 300, p99: 300 },
        first_event_hist: histA,
        no_first_event: 0,
      },
      operations: [
        {
          operation: "chat",
          method: "POST",
          path: "/chat",
          requests: 100,
          latency_ms: { med: 5000, p95: 5000, p99: 5000 },
          latency_hist: opLat,
          stream: {
            requests: 100,
            events: 500,
            output_tokens: 500,
            first_event_ms: { med: 1000, p95: 1000, p99: 1000 },
            first_event_hist: histChatA,
            no_first_event: 0,
          },
        },
      ],
      stages: [
        {
          id: "s1",
          duration_s: 60,
          start_rps: 2,
          target_rps: 2,
          requests: 100,
          business_operations: 100,
          failed_rate: 0,
          latency_ms: { med: 5000, p95: 5000, p99: 5000 },
          latency_hist: opLat,
          stream: {
            requests: 100,
            events: 500,
            output_tokens: 500,
            first_event_ms: { med: 150, p95: 300, p99: 300 },
            first_event_hist: histA,
            no_first_event: 0,
          },
          steps: [
            {
              operation: "chat",
              requests: 100,
              failed: 0,
              latency_ms: { med: 5000, p95: 5000 },
              latency_hist: stepLat,
              stream: {
                requests: 100,
                events: 500,
                output_tokens: 500,
                first_event_ms: { med: 1000, p95: 1000, p99: 1000 },
                first_event_hist: histChatA,
                no_first_event: 0,
              },
            },
          ],
        },
      ],
    }
    // Регион B: 50 потоков дотаймаутились без первого токена (no_first_event: 50, first_event_hist отсутствует).
    const partB: Summary = {
      ...base,
      precision: "exact",
      requests: 50,
      stream: {
        requests: 50,
        events: 0,
        output_tokens: 0,
        first_event_ms: { med: 0, p95: 0, p99: 0 },
        no_first_event: 50,
      },
      operations: [
        {
          operation: "chat",
          method: "POST",
          path: "/chat",
          requests: 50,
          latency_ms: { med: 5000, p95: 5000, p99: 5000 },
          latency_hist: opLat,
          stream: {
            requests: 50,
            events: 0,
            output_tokens: 0,
            first_event_ms: { med: 0, p95: 0, p99: 0 },
            no_first_event: 50,
          },
        },
      ],
      stages: [
        {
          id: "s1",
          duration_s: 60,
          start_rps: 2,
          target_rps: 2,
          requests: 50,
          business_operations: 50,
          failed_rate: 1,
          latency_ms: { med: 5000, p95: 5000, p99: 5000 },
          latency_hist: opLat,
          stream: {
            requests: 50,
            events: 0,
            output_tokens: 0,
            first_event_ms: { med: 0, p95: 0, p99: 0 },
            no_first_event: 50,
          },
          steps: [
            {
              operation: "chat",
              requests: 50,
              failed: 50,
              latency_ms: { med: 5000, p95: 5000 },
              latency_hist: stepLat,
              stream: {
                requests: 50,
                events: 0,
                output_tokens: 0,
                first_event_ms: { med: 0, p95: 0, p99: 0 },
                no_first_event: 50,
              },
            },
          ],
        },
      ],
    }
    const merged = mergeSummaries([
      { region: "fra", weight: 50, summary: partA },
      { region: "iad", weight: 50, summary: partB },
    ])!
    expect(merged.stream?.no_first_event).toBe(50)
    expect(histogramTotal(merged.stream!.first_event_hist!)).toBe(100)
    expect(merged.stream!.first_event_ms.p95).toBeGreaterThan(250)
    expect(merged.operations?.[0]?.stream?.no_first_event).toBe(50)
    expect(histogramTotal(merged.operations![0]!.stream!.first_event_hist!)).toBe(100)
    expect(merged.stages?.[0]?.steps?.[0]?.stream?.no_first_event).toBe(50)
    expect(histogramTotal(merged.stages![0]!.steps![0]!.stream!.first_event_hist!)).toBe(100)

    expect(merged.stream?.tally).toBeUndefined()
    // Склейка tally на всех 4 уровнях StreamSummary (sse-events-and-outputs).
    const withTallyA = {
      ...partA,
      stream: { ...partA.stream!, tally: { tool_calls: 12, errors: 1 } },
      operations: [
        { ...partA.operations![0]!, stream: { ...partA.operations![0]!.stream!, tally: { tool_calls: 12 } } },
      ],
      stages: [
        {
          ...partA.stages![0]!,
          stream: { ...partA.stages![0]!.stream!, tally: { tool_calls: 12 } },
          steps: [
            {
              ...partA.stages![0]!.steps![0]!,
              stream: { ...partA.stages![0]!.steps![0]!.stream!, tally: { tool_calls: 12 } },
            },
          ],
        },
      ],
    }
    const withTallyB = {
      ...partB,
      stream: { ...partB.stream!, tally: { tool_calls: 5, quota: 3 } },
      operations: [
        { ...partB.operations![0]!, stream: { ...partB.operations![0]!.stream!, tally: { tool_calls: 5, quota: 3 } } },
      ],
      stages: [
        {
          ...partB.stages![0]!,
          stream: { ...partB.stages![0]!.stream!, tally: { tool_calls: 5, quota: 3 } },
          steps: [
            {
              ...partB.stages![0]!.steps![0]!,
              stream: { ...partB.stages![0]!.steps![0]!.stream!, tally: { tool_calls: 5, quota: 3 } },
            },
          ],
        },
      ],
    }
    const mergedTally = mergeSummaries([
      { region: "fra", weight: 1, summary: withTallyA },
      { region: "iad", weight: 1, summary: withTallyB },
    ])!
    expect(mergedTally.stream?.tally).toEqual({ tool_calls: 17, errors: 1, quota: 3 })
    expect(mergedTally.operations?.[0]?.stream?.tally).toEqual({ tool_calls: 17, quota: 3 })
    expect(mergedTally.stages?.[0]?.stream?.tally).toEqual({ tool_calls: 17, quota: 3 })
    expect(mergedTally.stages?.[0]?.steps?.[0]?.stream?.tally).toEqual({ tool_calls: 17, quota: 3 })
    // Склейка broken_duration_hist из 3 регионов по 3 обрыва (3+3+3=9 >= 5) + сохранение requested_transport и hold_ms.
    const brokenHist3 = histogramOf(
      [
        [59_900_000, 1],
        [60_000_000, 1],
        [60_100_000, 1],
      ],
      7,
    )
    const makeBrokenPart = (): Summary => ({
      ...partA,
      operations: [
        {
          ...partA.operations![0]!,
          stream: {
            ...partA.operations![0]!.stream!,
            endings: { broken: 3 },
            reconnects: 2,
            reconnect_failed: 1,
            http1_streams: 3,
            requested_transport: "h2-multiplex",
            hold_ms: 120_000,
            broken_duration_hist: brokenHist3,
          },
        },
      ],
    })
    const mergedBroken = mergeSummaries([
      { region: "fra", weight: 1, summary: makeBrokenPart() },
      { region: "iad", weight: 1, summary: makeBrokenPart() },
      { region: "sin", weight: 1, summary: makeBrokenPart() },
    ])!
    const opStream = mergedBroken.operations?.[0]?.stream
    expect(opStream?.endings?.broken).toBe(9)
    expect(opStream?.reconnects).toBe(6)
    expect(opStream?.reconnect_failed).toBe(3)
    expect(opStream?.http1_streams).toBe(9)
    expect(opStream?.requested_transport).toBe("h2-multiplex")
    expect(opStream?.hold_ms).toBe(120_000)
    expect(opStream?.broken_duration_ms?.p10).toBeGreaterThan(59_000)
    expect(opStream?.broken_duration_ms?.p90).toBeLessThan(61_000)
    // Если одна непустая часть старая (без no_first_event и first_event_hist) — fallback на Math.max.
    const legacyPart: Summary = {
      ...base,
      requests: 50,
      stream: { requests: 50, events: 200, output_tokens: 200, first_event_ms: { med: 400, p95: 900, p99: 1200 } },
    }
    const mixed = mergeSummaries([
      { region: "fra", weight: 50, summary: partA },
      { region: "iad", weight: 50, summary: legacyPart },
    ])!
    expect(mixed.stream?.first_event_hist).toBeUndefined()
    expect(mixed.stream?.first_event_ms).toEqual({ med: 400, p95: 900, p99: 1200 })

    // Склейка two-channel SSE reply_hist / reply_unanswered / moves и фикс websocket.reply_hist (sse-two-channel).
    const replyHistA = histogramOf(
      [
        [50_000, 40],
        [120_000, 10],
      ],
      7,
    )
    const replyHistB = histogramOf(
      [
        [80_000, 30],
        [300_000, 20],
      ],
      7,
    )
    const twoChanA: Summary = {
      ...partA,
      stream: {
        ...partA.stream!,
        endings: { done: 48, closed_early: 1, refused: 1 },
        reply_ms: { med: 50, p95: 120, p99: 120 },
        reply_hist: replyHistA,
        reply_unanswered: 2,
        moves: {
          tools_call: {
            step: "mcp",
            sent: 52,
            replies: 50,
            unanswered: 2,
            reply_ms: { med: 50, p95: 120, p99: 120 },
            reply_hist: replyHistA,
          },
        },
      },
      websocket: {
        sessions: 50,
        dropped: 0,
        messages: 100,
        connect_ms: { med: 20, p95: 30, p99: 40 },
        reply_ms: { med: 50, p95: 120, p99: 120 },
        reply_hist: replyHistA,
        session_ms: { avg: 1000, med: 1000, p95: 1200 },
      },
    }
    const twoChanB: Summary = {
      ...partB,
      stream: {
        ...partB.stream!,
        endings: { done: 50 },
        reply_ms: { med: 80, p95: 300, p99: 300 },
        reply_hist: replyHistB,
        reply_unanswered: 3,
        moves: {
          tools_call: {
            step: "mcp",
            sent: 53,
            replies: 50,
            unanswered: 3,
            reply_ms: { med: 80, p95: 300, p99: 300 },
            reply_hist: replyHistB,
          },
        },
      },
      websocket: {
        sessions: 50,
        dropped: 0,
        messages: 100,
        connect_ms: { med: 20, p95: 30, p99: 40 },
        reply_ms: { med: 80, p95: 300, p99: 300 },
        reply_hist: replyHistB,
        session_ms: { avg: 1000, med: 1000, p95: 1200 },
      },
    }
    const mergedTwo = mergeSummaries([
      { region: "fra", weight: 1, summary: twoChanA },
      { region: "iad", weight: 1, summary: twoChanB },
    ])!
    expect(() => decode(mergedTwo)).not.toThrow()
    expect(mergedTwo.stream?.endings).toEqual({ done: 98, closed_early: 1, refused: 1 })
    expect(mergedTwo.stream?.reply_unanswered).toBe(5)
    expect(histogramTotal(mergedTwo.stream!.reply_hist!)).toBe(100)
    expect(mergedTwo.stream!.reply_ms!.p95).toBeGreaterThan(250)
    expect(mergedTwo.stream?.moves?.["tools_call"]?.sent).toBe(105)
    expect(mergedTwo.stream?.moves?.["tools_call"]?.replies).toBe(100)
    expect(mergedTwo.stream?.moves?.["tools_call"]?.unanswered).toBe(5)
    expect(histogramTotal(mergedTwo.websocket!.reply_hist!)).toBe(100)
    // Если у одного из регионов с ответами нет reply_hist, mergeStream не искажает перцентили неполной суммой.
    const partialReply = mergeSummaries([
      { region: "fra", weight: 1, summary: twoChanA },
      {
        region: "iad",
        weight: 1,
        summary: {
          ...twoChanB,
          stream: { ...twoChanB.stream!, reply_hist: undefined, reply_ms: { med: 200, p95: 400, p99: 500 } },
        },
      },
    ])!
    expect(partialReply.stream?.reply_hist).toBeUndefined()
    expect(partialReply.stream?.reply_ms?.p95).toBe(400)
    expect(REASON_HINTS_EN["refused"]).toBeDefined()
    expect(loadReason("refused")).toBe(false)
    const rendered = renderStream(mergedTwo)
    expect(rendered).toContain("tools_call")
    expect(rendered).toContain("command reply")

    // diagnoseStreams: буферизация прокси (без ложных срабатываний на reasoning LLM), idle-таймаут с выбросом и fallback h2-multiplex на одноступенчатом прогоне.
    const proxyRun: Summary = {
      ...base,
      stream: {
        requests: 20,
        events: 400,
        output_tokens: 0,
        first_event_ms: { med: 100, p95: 200, p99: 300 },
        endings: { done: 10, broken: 20 },
        buffered_streams: 8,
        http1_streams: 20,
        requested_transport: "h2-multiplex",
        hold_ms: 120_000,
        // 19 обрывов на ~60s + 1 выброс на 2s: p10..p90 всё равно плотно у 60s!
        broken_duration_ms: { p10: 59_500, med: 60_000, p90: 60_500 },
      },
    }
    const diags = diagnoseStreams(proxyRun)
    expect(diags.some((d) => d.toLowerCase().includes("buffering"))).toBe(true)
    expect(diags.some((d) => d.toLowerCase().includes("idle timeout"))).toBe(true)
    expect(diags.some((d) => d.includes("HTTP/1.1"))).toBe(true)
    // Reasoning LLM с buffered_streams = 0 не получает ложного совета про proxy_buffering.
    const reasoningRun: Summary = {
      ...base,
      stream: {
        requests: 20,
        events: 400,
        output_tokens: 400,
        first_event_ms: { med: 15_000, p95: 15_200, p99: 15_400 },
        duration_ms: { avg: 15_500, med: 15_500, p95: 15_800 },
        endings: { done: 20 },
        buffered_streams: 0,
      },
    }
    expect(diagnoseStreams(reasoningRun)).toEqual([])
  })
})

const erf = (x: number) => {
  const t = 1 / (1 + 0.3275911 * Math.abs(x))
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x)
  return x >= 0 ? y : -y
}
/** Доля ответов не дольше 2^log2us µs. */
type Shape = (log2us: number) => number
/** Обычное широкое распределение: лог-нормальное, медиана 60 мс, σ = 1. */
const lognormal: Shape = (log2us) => 0.5 * (1 + erf((log2us * Math.LN2 - Math.log(60_000)) / Math.SQRT2))
/** Крайнее: равномерно по логарифму от 1 мс до 60 с (кеш вперемешку с таймаутами за коленом). */
const logUniform: Shape = (log2us) =>
  Math.min(1, Math.max(0, (log2us - Math.log2(1_000)) / (Math.log2(60_000_000) - Math.log2(1_000))))

/** Гистограмма n ответов формы `shape`: ожидаемый счётчик каждой корзины (плотнее любой выборки того же n). */
function analytic(shape: Shape, n: number, scale: number): Histogram {
  const step = 1 / 2 ** scale
  const counts = new Map<number, number>()
  for (let j = 0; j * step < 30; j++) {
    const count = Math.round(n * (shape((j + 1) * step) - shape(j * step)))
    if (count > 0) counts.set(j, count)
  }
  const offset = Math.min(...counts.keys())
  return {
    scale,
    offset,
    counts: Array.from({ length: Math.max(...counts.keys()) - offset + 1 }, (_, i) => counts.get(offset + i) ?? 0),
  }
}

/**
 * Масштабы — бюджет движка. По умолчанию: итог прогона, шаги за прогон и ступени — scale 7, шаг внутри ступени —
 * scale 4 (ошибка до 2,2%), intended внутри ступени — только у первого шага. Не помещается — движок спускается
 * по лестнице: шаг внутри ступени — scale 3, ступени — scale 6.
 */
type Scales = { readonly operations: number; readonly stages: number; readonly steps: number }
const DEFAULT_SCALES: Scales = { operations: 7, stages: 7, steps: 4 }
const LOWERED_SCALES: Scales = { operations: 7, stages: 6, steps: 3 }

/** Худший случай из дизайна: 8 шагов × 14 ступеней × 3 часа, с настоящим числом ответов в каждой гистограмме. */
function worstCase(shape: Shape, scales: Scales): Summary {
  const steps = Array.from({ length: 8 }, (_, i) => `checkout_step_${i + 1}`)
  const stages = Array.from({ length: 14 }, (_, i) => `stage_${i + 1}`)
  const traceId = (i: number) => i.toString(16).padStart(32, "0")
  const triple = { med: 61.2, p95: 312.7, p99: 611.4 }
  return {
    schema: "capacitylab.summary/2",
    precision: "exact",
    requests: 9_000_000,
    failed_rate: 0.0123,
    rps_actual: 833.3,
    duration_s: 10_800,
    latency_ms: { avg: 98.1, min: 2.1, max: 9_812.3, p90: 201.3, ...triple },
    statuses: { "2xx": 8_889_000, "4xx": 1_000, "5xx": 100_000, no_response: 10_000 },
    business_operations: 1_125_000,
    planned: 1_130_000,
    unsent_dispatch: 120,
    unsent_slot: 4_880,
    latency_hist: analytic(shape, 9_000_000, 7),
    stages: stages.map((id, s) => ({
      id,
      duration_s: 771.4,
      start_rps: 10 * s,
      target_rps: 10 * (s + 1),
      requests: 640_000,
      business_operations: 80_000,
      failed_rate: 0.0123,
      latency_ms: triple,
      latency_hist: analytic(shape, 640_000, scales.stages),
      planned: 80_400,
      unsent_dispatch: 9,
      unsent_slot: 391,
      dispatch_delay_p99_ms: 0.81,
      slot_wait_p99_ms: 12.4,
      steps: steps.map((operation, i) => ({
        operation,
        requests: 80_000,
        failed: 984,
        latency_ms: { med: 61.2, p95: 312.7 },
        latency_hist: analytic(shape, 80_000, scales.steps),
        ...(i === 0 ? { intended_hist: analytic(shape, 80_000, scales.steps) } : {}),
      })),
    })),
    operations: steps.map((operation, i) => ({
      operation,
      method: "POST",
      path: `/api/v2/checkout/${operation}/{id}`,
      requests: 1_125_000,
      latency_ms: triple,
      latency_hist: analytic(shape, 1_125_000, scales.operations),
      ...(i === 0 ? { intended_hist: analytic(shape, 1_125_000, scales.operations) } : {}),
    })),
    failures: steps.map((operation) => ({
      operation,
      method: "POST",
      path: `/api/v2/checkout/${operation}/{id}`,
      requests: 1_125_000,
      failed: 13_837,
      reasons: { "502": 9_000, "503": 3_000, timeout: 1_500, no_response: 337 },
    })),
    timeline: Array.from({ length: 300 }, (_, i) => ({
      t_s: i * 36,
      seconds: 36,
      sent: 30_000,
      failed: 369,
      rps: 833.3,
      med_ms: 61.23,
      p99_ms: 611.47,
      in_flight: 1_234,
      dispatch_delay_p99_ms: 0.812,
      slot_wait_p99_ms: 12.41,
      invalid_seconds: 0,
    })),
    generator: { lag_p99_ms: 0.7, sched_p99_max_ms: 1.3, cpu_pct_max: 71.2, rss_max_mb: 812, invalid_seconds: 0 },
    exemplars: Array.from({ length: 600 }, (_, i) => ({
      kind: i % 3 === 0 ? ("error" as const) : ("slow" as const),
      operation: steps[i % 8]!,
      stage_id: stages[i % 14]!,
      at_s: 10_123.4 + i,
      status: i % 3 === 0 ? 502 : 200,
      ms: 1_234.5,
      trace_id: traceId(i + 1),
      sampled: true,
      timing_ms: { dns: 1.2, connect: 3.4, tls: 5.6, wait: 1_200.1, receive: 2.3 },
    })),
  }
}

describe("размер summary/2", () => {
  const bytesOf = (summary: Summary) => new TextEncoder().encode(JSON.stringify(summary)).byteLength

  it("8 шагов × 14 ступеней × 3 часа помещаются в предел: обычное распределение — при масштабах по умолчанию", () => {
    const summary = worstCase(lognormal, DEFAULT_SCALES)
    expect(() => decode(summary)).not.toThrow()
    expect(bytesOf(summary)).toBeLessThanOrEqual(SUMMARY_MAX_BYTES)
  })

  it("крайнее распределение пробивает предел при масштабах по умолчанию и помещается на ступень ниже", () => {
    expect(bytesOf(worstCase(logUniform, DEFAULT_SCALES))).toBeGreaterThan(SUMMARY_MAX_BYTES)
    const lowered = worstCase(logUniform, LOWERED_SCALES)
    expect(() => decode(lowered)).not.toThrow()
    expect(bytesOf(lowered)).toBeLessThanOrEqual(SUMMARY_MAX_BYTES)
  })

  it("ws-named-moves: 16 ходов с гистограммой у прогона и без неё у 14 ступеней помещаются вместе с худшим случаем", () => {
    const moves = (hist: boolean) =>
      Object.fromEntries(
        Array.from({ length: 16 }, (_, i) => [
          `move_number_${String(i).padStart(2, "0")}_long_name`,
          {
            step: "play_the_game_step",
            sent: 1_125_000,
            replies: 1_110_000,
            unanswered: 15_000,
            reply_ms: { med: 61.2, p95: 312.7, p99: 611.4 },
            ...(hist ? { reply_hist: analytic(lognormal, 1_110_000, DEFAULT_SCALES.steps) } : {}),
          },
        ]),
      )
    const websocket = (hist: boolean) => ({
      sessions: 1_125_000,
      dropped: 1_200,
      messages: 90_000_000,
      connect_ms: { med: 61.2, p95: 312.7, p99: 611.4 },
      reply_ms: { med: 61.2, p95: 312.7, p99: 611.4 },
      session_ms: { avg: 600_000, med: 600_000, p95: 1_200_000 },
      answer_unanswered: 15_000,
      moves: moves(hist),
    })
    const base = worstCase(lognormal, DEFAULT_SCALES)
    const summary = {
      ...base,
      websocket: websocket(true),
      stages: (base.stages ?? []).map((stage) => ({ ...stage, websocket: websocket(false) })),
    } as Summary
    expect(() => decode(summary)).not.toThrow()
    expect(bytesOf(summary)).toBeLessThanOrEqual(SUMMARY_MAX_BYTES)
  })

  it("8 SSE-шагов × 14 ступеней с first_event_hist, tpot_hist, finish и cost помещаются в предел 512 KB на лестнице масштабов", () => {
    const ladderScales: Scales = { operations: 6, stages: 6, steps: 0 }
    const base = worstCase(lognormal, ladderScales)
    const sseTriple = { med: 180.5, p95: 620.4, p99: 1120.8 }
    const sseDur = { avg: 8_200.1, med: 7_900.4, p95: 14_500.2 }
    const tally8 = { t1: 100, t2: 200, t3: 300, t4: 400, t5: 500, t6: 600, t7: 700, t8: 800 }
    const finish16 = Object.fromEntries(
      Array.from({ length: 16 }, (_, i) => [`reason_${String(i).padStart(2, "0")}`, 1000 + i]),
    )
    const streamOf = (n: number, scale: number, tpotHist = false) => ({
      requests: n,
      events: n * 40,
      output_tokens: n * 40,
      first_event_ms: sseTriple,
      first_event_hist: analytic(lognormal, n, scale),
      no_first_event: 0,
      itl_ms: sseTriple,
      itl_gaps: n * 40,
      tpot_ms: sseTriple,
      ...(tpotHist ? { tpot_hist: analytic(lognormal, n, scale) } : {}),
      no_tpot: 0,
      finish: finish16,
      cost_micros: 1_000_000,
      priced_streams: n,
      no_cost: 0,
      duration_ms: sseDur,
      endings: { done: n },
      tally: tally8,
    })
    // У SSE-шагов нет timing_ms у примеров и intended_hist на шагах 2..8; зато добавляются stream-поля по сводке, ступеням и шагам.
    const sse: Summary = {
      ...base,
      stream: streamOf(9_000_000, ladderScales.operations, true),
      stages: base.stages!.map((stage) => ({
        ...stage,
        stream: streamOf(640_000, ladderScales.stages, true),
        steps: stage.steps!.map((step) => ({ ...step, stream: streamOf(80_000, ladderScales.steps, true) })),
      })),
      operations: base.operations!.map((op) => ({ ...op, stream: streamOf(1_125_000, ladderScales.operations) })),
      exemplars: base.exemplars!.map(({ timing_ms: _timing, ...ex }) => ex),
    }
    expect(() => decode(sse)).not.toThrow()
    expect(bytesOf(sse)).toBeLessThanOrEqual(SUMMARY_MAX_BYTES)
  })

  it("8 двухканальных SSE-шагов × 14 ступеней с tally, moves и reply_hist помещаются в предел 512 KB на лестнице масштабов", () => {
    // По лестнице масштабов движка (summary.go ladder): Run 6, Stage 6, StepStage 0 (ещё до сброса примеров).
    const ladderScales: Scales = { operations: 6, stages: 6, steps: 0 }
    const base = worstCase(lognormal, ladderScales)
    const sseTriple = { med: 180.5, p95: 620.4, p99: 1120.8 }
    const sseDur = { avg: 8_200.1, med: 7_900.4, p95: 14_500.2 }
    const tally8 = { t1: 100, t2: 200, t3: 300, t4: 400, t5: 500, t6: 600, t7: 700, t8: 800 }
    const moves16 = (withHist: boolean) =>
      Object.fromEntries(
        Array.from({ length: 16 }, (_, i) => [
          `cmd_move_${String(i).padStart(2, "0")}`,
          {
            step: `checkout_step_${(i % 8) + 1}`,
            sent: 100_000,
            replies: 99_500,
            unanswered: 500,
            reply_ms: sseTriple,
            ...(withHist ? { reply_hist: analytic(lognormal, 99_500, ladderScales.steps) } : {}),
          },
        ]),
      )
    const streamOf = (n: number, scale: number, opts: { moves?: boolean; moveHist?: boolean } = {}) => ({
      requests: n,
      events: n * 10,
      output_tokens: 0,
      first_event_ms: sseTriple,
      first_event_hist: analytic(lognormal, n, scale),
      no_first_event: 0,
      duration_ms: sseDur,
      endings: { done: n },
      tally: tally8,
      reply_ms: sseTriple,
      reply_hist: analytic(lognormal, n, scale),
      reply_unanswered: 0,
      ...(opts.moves ? { moves: moves16(opts.moveHist === true) } : {}),
    })
    // По спецификации moves живут только на summary.stream (с reply_hist) и stages[].stream (без reply_hist);
    // на stages[].steps[].stream и operations[].stream moves не дублируются.
    const twoChan: Summary = {
      ...base,
      stream: streamOf(9_000_000, ladderScales.operations, { moves: true, moveHist: true }),
      stages: base.stages!.map((stage) => ({
        ...stage,
        stream: streamOf(640_000, ladderScales.stages, { moves: true, moveHist: false }),
        steps: stage.steps!.map((step) => ({ ...step, stream: streamOf(80_000, ladderScales.steps) })),
      })),
      operations: base.operations!.map((op) => ({ ...op, stream: streamOf(1_125_000, ladderScales.operations) })),
      exemplars: base.exemplars!.map(({ timing_ms: _timing, ...ex }) => ex),
    }
    expect(() => decode(twoChan)).not.toThrow()
    expect(bytesOf(twoChan)).toBeLessThanOrEqual(SUMMARY_MAX_BYTES)
  })

  it("испорченная summary/2 с полем dropped не проходит как прежняя сводка", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "summary-v2-bad")
    const token = fake.state.started[0]!.runToken
    await call(fake, "GET", `/runs/${run.body.id}/job`, { token })
    const { unsent_dispatch: _dispatch, ...bad } = worstCase(lognormal, DEFAULT_SCALES)
    const put = await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, body: { ...bad, dropped: 0 } })
    expect(put.status).toBe(400)
  })

  it("Worker принимает такую сводку от генератора и хранит её как прислана", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "summary-v2-size")
    const token = fake.state.started[0]!.runToken
    await call(fake, "GET", `/runs/${run.body.id}/job`, { token })
    const summary = worstCase(lognormal, DEFAULT_SCALES)
    expect((await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, body: summary })).status).toBe(200)
    const stored = (await call(fake, "GET", `/runs/${run.body.id}`, { token: key })).body.summary
    expect([stored.timeline.length, stored.exemplars.length, stored.stages[13].steps[0].intended_hist]).toEqual([
      300,
      600,
      summary.stages![13]!.steps![0]!.intended_hist,
    ])
  })
})
