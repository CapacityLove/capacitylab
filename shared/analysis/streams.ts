// Стримы (SSE и другие): разбор по ступеням, выводы, обрывы транспорта и предел таймаута шага.

import { Predicate } from "effect"
import { type StopCondition as SharedStopCondition, boundOf } from "../load-plan"
import { type StructuredFinding, generatorShortStage, raiseVUs } from "./findings"
import { type Knee, kneeOf } from "./knee"
import { stageElapsed, stageRan } from "./stages"
import type { StageSummary as SharedStageSummary, Summary as SharedSummary } from "./summary"

/**
 * Разбор стриминговых ступеней (LLM): сколько стримов шло одновременно, где первый токен начал
 * ждать очереди, где перестала расти выработка токенов и насколько медленнее стал каждый стрим.
 * Одновременные стримы — по закону Литтла: стримы в секунду × средняя длительность стрима.
 */
export type StreamStage<S extends SharedStageSummary = SharedStageSummary> = {
  readonly stage: S
  readonly elapsed: number
  /** Стримов одновременно, в среднем; undefined у генератора без длительности стрима. */
  readonly concurrency?: number
  readonly firstEventP95: number
  /** Токенов в секунду на всю ступень; undefined, если стрим не сообщал usage. */
  readonly tokensPerS?: number
  /** Токенов в секунду на один стрим после первого токена (скорость, которую видит пользователь). */
  readonly streamTokensPerS?: number
}

export type StreamAnalysis<S extends SharedStageSummary = SharedStageSummary> = {
  readonly stages: ReadonlyArray<StreamStage<S>>
  /** Ступень, где p95 первого токена вырос вдвое (и на 200 мс) от первой ступени и не вернулся. */
  readonly firstEventKnee?: Knee<StreamStage<S>>
  /** Нагрузка выросла хотя бы в 1,4 раза, а выработка токенов — меньше чем на 10%. */
  readonly tokenPlateau?: { readonly at: StreamStage<S>; readonly before: StreamStage<S> }
  /** Скорость одного стрима упала хотя бы на треть от первой ступени. */
  readonly streamSlowdown?: { readonly from: StreamStage<S>; readonly to: StreamStage<S> }
}

/** Меньше стольких стримов ступень не судится: её p95 случаен. */
export const MIN_STREAMS_PER_STAGE = 20

export function analyzeStreams<S extends SharedStageSummary>(
  stages: ReadonlyArray<S>,
  elapsed: ReadonlyArray<number> = stageElapsed(stages),
): StreamAnalysis<S> {
  const rows: StreamStage<S>[] = []
  stages.forEach((stage, index) => {
    const seconds = elapsed[index] ?? 0
    const stream = stage.stream
    if (!stageRan(seconds) || stream === undefined || stream.requests < MIN_STREAMS_PER_STAGE) return
    const durationS = stream.duration_ms === undefined ? undefined : stream.duration_ms.avg / 1000
    const tokensPerStream = stream.output_tokens / stream.requests
    const decodeS =
      stream.duration_ms === undefined ? undefined : (stream.duration_ms.med - stream.first_event_ms.med) / 1000
    rows.push({
      stage,
      elapsed: seconds,
      ...(durationS === undefined ? {} : { concurrency: (stream.requests / seconds) * durationS }),
      firstEventP95: stream.first_event_ms.p95,
      ...(stream.output_tokens > 0 ? { tokensPerS: stream.output_tokens / seconds } : {}),
      ...(stream.output_tokens > 0 && decodeS !== undefined && decodeS > 0.001
        ? { streamTokensPerS: tokensPerStream / decodeS }
        : {}),
    })
  })
  if (rows.length < 2) return { stages: rows }

  const firstEventKnee = kneeOf(rows, (row) => row.firstEventP95, 200)

  let tokenPlateau: StreamAnalysis<S>["tokenPlateau"]
  for (let i = 1; i < rows.length; i++) {
    const before = rows[i - 1]!
    const at = rows[i]!
    if (before.tokensPerS === undefined || at.tokensPerS === undefined) continue
    const offered = at.stage.stream!.requests / at.elapsed / (before.stage.stream!.requests / before.elapsed)
    if (offered >= 1.4 && at.tokensPerS < before.tokensPerS * 1.1) {
      tokenPlateau = { at, before }
      break
    }
  }

  let streamSlowdown: StreamAnalysis<S>["streamSlowdown"]
  const from = rows.find((row) => row.streamTokensPerS !== undefined)
  if (from !== undefined)
    for (const to of rows)
      if (to !== from && to.streamTokensPerS !== undefined && to.streamTokensPerS <= from.streamTokensPerS! * (2 / 3)) {
        streamSlowdown = { from, to }
        break
      }

  return {
    stages: rows,
    ...(firstEventKnee === undefined ? {} : { firstEventKnee }),
    ...(tokenPlateau === undefined ? {} : { tokenPlateau }),
    ...(streamSlowdown === undefined ? {} : { streamSlowdown }),
  }
}

/** Выводы разбора стримов: структурированные находки — источник истины для отчёта, CLI и досье. */
export function structuredStreamFindings(analysis: StreamAnalysis): StructuredFinding[] {
  const findings: StructuredFinding[] = []
  const round = (n: number) => (n >= 10 ? Math.round(n).toString() : n.toFixed(1))
  const at = (row: StreamStage) =>
    `stage ${row.stage.id}${row.concurrency === undefined ? "" : ` (~${round(row.concurrency)} streams at once)`}`
  const knee = analysis.firstEventKnee
  if (knee !== undefined) {
    const held = knee.before
    findings.push({
      rule: "stream_first_event_queue",
      severity: "warn",
      scope: { stage: knee.at.stage.id, before_stage: held.stage.id },
      evidence: {
        stage: knee.at.stage.id,
        ratio: knee.ratio,
        base_p95_ms: knee.base,
        p95_ms: knee.at.firstEventP95,
        ...(knee.at.concurrency === undefined ? {} : { concurrency: knee.at.concurrency }),
        before: {
          stage: held.stage.id,
          first_event_p95_ms: held.firstEventP95,
          ...(held.concurrency === undefined ? {} : { concurrency: held.concurrency }),
        },
      },
      message:
        `The first token started to queue at ${at(knee.at)}: its p95 grew ${knee.ratio.toFixed(1)}× (${Math.round(knee.base)} → ${Math.round(knee.at.firstEventP95)} ms). New requests wait for a free slot in the model server (a full batch or KV cache).` +
        (held.concurrency !== undefined
          ? ` It served about ${round(held.concurrency)} streams at once with the first token at p95 ${Math.round(held.firstEventP95)} ms: size replicas by that number.`
          : ""),
    })
  }
  const plateau = analysis.tokenPlateau
  if (plateau !== undefined) {
    findings.push({
      rule: "stream_token_plateau",
      severity: "warn",
      scope: { stage: plateau.at.stage.id, before_stage: plateau.before.stage.id },
      evidence: {
        stage: plateau.at.stage.id,
        before_stage: plateau.before.stage.id,
        before_tokens_per_s: plateau.before.tokensPerS,
        tokens_per_s: plateau.at.tokensPerS,
      },
      message: `Token throughput stopped growing at about ${round(plateau.before.tokensPerS!)} tokens/s (${at(plateau.at)}: ${round(plateau.at.tokensPerS!)} tokens/s for more load): the server's generation is saturated, more load only lengthens the queue. More replicas or a faster GPU raise it; a lower max_tokens frees slots sooner.`,
    })
  }
  const slowdown = analysis.streamSlowdown
  if (slowdown !== undefined) {
    findings.push({
      rule: "stream_slowdown",
      severity: "warn",
      scope: { stage: slowdown.to.stage.id, from_stage: slowdown.from.stage.id },
      evidence: {
        from_stage: slowdown.from.stage.id,
        to_stage: slowdown.to.stage.id,
        from_tokens_per_s: slowdown.from.streamTokensPerS,
        to_tokens_per_s: slowdown.to.streamTokensPerS,
      },
      message: `Each stream got slower: ${round(slowdown.from.streamTokensPerS!)} → ${round(slowdown.to.streamTokensPerS!)} tokens/s per stream at ${at(slowdown.to)}. Streams share the GPU, so a user reads the answer more slowly; check whether that speed is acceptable, not only the first token.`,
    })
  }
  const limitAt = [analysis.firstEventKnee?.at, analysis.tokenPlateau?.at, analysis.streamSlowdown?.to]
    .filter(Predicate.isNotUndefined)
    .sort((left, right) => analysis.stages.indexOf(left) - analysis.stages.indexOf(right))[0]
  const short = generatorShortStage(analysis.stages, limitAt)
  if (short !== undefined) {
    const peak = Math.max(...analysis.stages.map((row) => row.stage.target_rps))
    const durationMs = short.at.stage.stream?.duration_ms?.avg
    findings.push({
      rule: "stream_generator_short_stage",
      severity: "warn",
      scope: { stage: short.at.stage.id },
      evidence: {
        stage: short.at.stage.id,
        started: short.started,
        planned: short.planned,
        peak_rps: peak,
        ...(durationMs === undefined ? {} : { duration_ms_avg: durationMs }),
      },
      message:
        `The generator started only ${round(short.started)} of the planned ${round(short.planned)} streams/s at ${at(short.at)}: streams outlasted its VUs, so this and later stages did not reach their load and say nothing about the model server.` +
        (durationMs === undefined ? " Raise --max-vus." : raiseVUs(peak, durationMs, "streams")),
    })
  }
  if (findings.length === 0 && analysis.stages.length >= 2) {
    const last = analysis.stages[analysis.stages.length - 1]!
    findings.push({
      rule: "stream_headroom",
      severity: "ok",
      scope: { stage: last.stage.id },
      evidence: {
        stage: last.stage.id,
        first_event_p95_ms: last.firstEventP95,
        ...(last.tokensPerS === undefined ? {} : { tokens_per_s: last.tokensPerS }),
      },
      message: `The first token did not queue up to ${at(last)} (p95 ${Math.round(last.firstEventP95)} ms)${last.tokensPerS === undefined ? "" : `, ${round(last.tokensPerS)} tokens/s`}: the model server has room above this load.`,
    })
  }
  return findings
}

/** Строковые выводы поверх структурированных находок (для отчёта и CLI). */
export function streamFindings(analysis: StreamAnalysis): string[] {
  return structuredStreamFindings(analysis).map((finding) => finding.message)
}

/** Транспортные находки потоков (буферизация прокси, idle-таймаут, fallback h2) структурированно. */
export function structuredStreamTransportFindings(summary: SharedSummary): StructuredFinding[] {
  const ops = (summary.operations ?? []).filter((op) => op.stream !== undefined)
  const targets =
    ops.length > 0
      ? ops.map((op) => ({
          label: ops.length > 1 ? `Step ${op.operation}` : undefined,
          operation: op.operation,
          stream: op.stream!,
        }))
      : summary.stream === undefined
        ? []
        : [{ label: undefined, operation: undefined, stream: summary.stream }]
  const out: StructuredFinding[] = []
  for (const { label, operation, stream } of targets) {
    const prefix = label === undefined ? "" : `${label}: `
    const scope = { scope: "run", ...(operation === undefined ? {} : { operation }) }
    const done = stream.endings?.done ?? 0
    const buffered = stream.buffered_streams ?? 0
    if (done >= 5 && buffered / done >= 0.5) {
      out.push({
        rule: "stream_proxy_buffering",
        severity: "warn",
        scope,
        evidence: { buffered_streams: buffered, done_streams: done, share: buffered / done },
        message: `${prefix}Proxy buffering suspected: ${buffered} of ${done} completed streams delivered all events in a burst at the end (first_event >= 90% of duration with tail <= 250 ms). Check proxy buffering settings (for example nginx proxy_buffering off or X-Accel-Buffering: no).`,
      })
    }
    const broken = stream.endings?.broken ?? 0
    const holdMs = stream.hold_ms ?? 0
    const bd = stream.broken_duration_ms
    if (
      holdMs > 0 &&
      broken >= 5 &&
      bd !== undefined &&
      bd.p10 >= 5000 &&
      bd.p90 < holdMs * 0.95 &&
      bd.p90 - bd.p10 <= 0.1 * bd.med
    ) {
      const approxS = Math.round(bd.med / 1000)
      out.push({
        rule: "stream_idle_timeout",
        severity: "warn",
        scope,
        evidence: {
          broken_streams: broken,
          p10_ms: bd.p10,
          med_ms: bd.med,
          p90_ms: bd.p90,
          hold_ms: holdMs,
          approx_s: approxS,
        },
        message: `${prefix}Feeds dropped consistently around ~${approxS} s (${broken} broken streams, p10 ${Math.round(bd.p10)} ms – p90 ${Math.round(bd.p90)} ms, hold ${Math.round(holdMs / 1000)} s): likely a proxy or load-balancer idle timeout (such as nginx proxy_read_timeout) or missing SSE keepalive comments.`,
      })
    }
    const http1 = stream.http1_streams ?? 0
    if (stream.requested_transport === "h2-multiplex" && http1 > 0) {
      out.push({
        rule: "stream_h2_fallback",
        severity: "warn",
        scope,
        evidence: { http1_streams: http1, requested_transport: "h2-multiplex" },
        message: `${prefix}Requested transport h2-multiplex fell back to HTTP/1.1 on ${http1} stream${http1 === 1 ? "" : "s"}: the target did not negotiate ALPN h2 (or used http:// without TLS).`,
      })
    }
  }
  return out
}

/** Диагностика прокси и транспорта потоков строками поверх структурированных находок. */
export function diagnoseStreams(summary: SharedSummary): string[] {
  return structuredStreamTransportFindings(summary).map((finding) => finding.message)
}

export type TimeoutStreamStep = {
  readonly workflow?: string
  readonly operation: string
  readonly stream?: unknown
  readonly timeoutMilliseconds?: number
}

/** Максимальный timeout целевого streaming-шага для tpot-условий, секунд (default 300). */
export function maxStreamTimeoutSeconds(
  conditions: ReadonlyArray<SharedStopCondition> | undefined,
  steps: ReadonlyArray<TimeoutStreamStep>,
): number {
  const tpotConditions = (conditions ?? []).filter((c) => boundOf(c, "tpot") !== undefined)
  if (tpotConditions.length === 0) return 0
  let maxMs = 0
  for (const condition of tpotConditions) {
    for (const step of steps) {
      if (step.stream === undefined) continue
      if (condition.operations !== undefined && !condition.operations.includes(step.operation)) continue
      if (
        condition.workflows !== undefined &&
        (step.workflow === undefined || !condition.workflows.includes(step.workflow))
      )
        continue
      const timeout =
        step.timeoutMilliseconds !== undefined && step.timeoutMilliseconds > 0 ? step.timeoutMilliseconds : 300_000
      maxMs = Math.max(maxMs, timeout)
    }
  }
  return maxMs === 0 ? 300 : maxMs / 1000
}
