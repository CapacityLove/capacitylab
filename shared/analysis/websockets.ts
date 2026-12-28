// WebSocket: разбор сессий по ступеням, выводы и счётчики.

import { Predicate } from "effect"
import { type StructuredFinding, generatorShortStage, raiseVUs } from "./findings"
import { type Knee, kneeOf } from "./knee"
import { MAX_HEALTHY_FAILED_RATE, stageElapsed, stageRan } from "./stages"
import type { StageSummary as SharedStageSummary } from "./summary"

/**
 * Разбор ступеней с WebSocket-шагами: соединений одновременно (сессий в секунду × средняя длина
 * сессии), где встала в очередь обработка сообщений, где замедлилось принятие соединений и где сервер
 * начал обрывать сессии.
 */
export type WebsocketStage<S extends SharedStageSummary = SharedStageSummary> = {
  readonly stage: S
  readonly elapsed: number
  readonly connections: number
  readonly connectP95: number
  readonly replyP95: number
  readonly droppedShare: number
  readonly messagesPerS: number
}

export type WebsocketAnalysis<S extends SharedStageSummary = SharedStageSummary> = {
  readonly stages: ReadonlyArray<WebsocketStage<S>>
  /** Слотов in-flight на итерацию: комната занимает size, итерация без комнаты — 1. */
  readonly slotsPerIteration?: number
  readonly replyKnee?: Knee<WebsocketStage<S>>
  readonly connectKnee?: Knee<WebsocketStage<S>>
  /** Первая ступень, где сервер оборвал не меньше 1% сессий. */
  readonly drops?: { readonly at: WebsocketStage<S>; readonly first: boolean }
}

/** Меньше стольких сессий ступень не судится. */
export const MIN_SESSIONS_PER_STAGE = 20

/**
 * Слотов на итерацию прогона: у прогона с комнатами (room_members_max) — участников на комнату, оценка по сессиям
 * на итерацию; иначе 1.
 */
export function slotsPerIteration(summary: {
  readonly room_members_max?: number
  readonly business_operations?: number
  readonly websocket?: { readonly sessions: number }
}): number {
  const rooms = summary.business_operations ?? 0
  if (summary.room_members_max === undefined || rooms === 0) return 1
  return Math.max(1, Math.round((summary.websocket?.sessions ?? 0) / rooms))
}

export function analyzeWebsockets<S extends SharedStageSummary>(
  stages: ReadonlyArray<S>,
  elapsed: ReadonlyArray<number> = stageElapsed(stages),
  slots = 1,
): WebsocketAnalysis<S> {
  const rows: WebsocketStage<S>[] = []
  stages.forEach((stage, index) => {
    const seconds = elapsed[index] ?? 0
    const socket = stage.websocket
    if (!stageRan(seconds) || socket === undefined || socket.sessions < MIN_SESSIONS_PER_STAGE) return
    rows.push({
      stage,
      elapsed: seconds,
      connections: (socket.sessions / seconds) * (socket.session_ms.avg / 1000),
      connectP95: socket.connect_ms.p95,
      replyP95: socket.reply_ms.p95,
      droppedShare: socket.dropped / socket.sessions,
      messagesPerS: socket.messages / seconds,
    })
  })
  if (rows.length === 0) return { stages: rows }
  const dropsAt = rows.findIndex((row) => row.droppedShare >= MAX_HEALTHY_FAILED_RATE)
  const replyKnee = kneeOf(rows, (row) => row.replyP95, 50)
  const connectKnee = kneeOf(rows, (row) => row.connectP95, 100)
  return {
    stages: rows,
    ...(slots > 1 ? { slotsPerIteration: slots } : {}),
    ...(replyKnee === undefined ? {} : { replyKnee }),
    ...(connectKnee === undefined ? {} : { connectKnee }),
    ...(dropsAt === -1 ? {} : { drops: { at: rows[dropsAt]!, first: dropsAt === 0 } }),
  }
}

/** Выводы разбора WebSocket: структурированные находки — источник истины. */
export function structuredWebsocketFindings(analysis: WebsocketAnalysis): StructuredFinding[] {
  const findings: StructuredFinding[] = []
  const round = (n: number) => (n >= 10 ? Math.round(n).toString() : n.toFixed(1))
  const at = (row: WebsocketStage) => `stage ${row.stage.id} (~${round(row.connections)} connections open)`
  const drops = analysis.drops
  if (drops !== undefined) {
    findings.push({
      rule: drops.first ? "websocket_drops_early" : "websocket_drops",
      severity: "warn",
      scope: { stage: drops.at.stage.id },
      evidence: {
        stage: drops.at.stage.id,
        dropped_share: drops.at.droppedShare,
        connections: drops.at.connections,
        first: drops.first,
      },
      message: drops.first
        ? `The server closed ${(drops.at.droppedShare * 100).toFixed(1)}% of sessions early already at ${at(drops.at)}: not load but a timeout or a rule. Usually a proxy or load balancer idle timeout shorter than the scenario's hold (nginx proxy_read_timeout is 60 s), or the server closes after it answered; send pings or shorten the hold to tell.`
        : `The server started closing sessions early at ${at(drops.at)}: ${(drops.at.droppedShare * 100).toFixed(1)}% dropped. A connection limit is the usual cause: open files (nofile) of the server or proxy, a proxy's max connections, a per-instance socket limit, or memory per connection.`,
    })
  }
  const reply = analysis.replyKnee
  if (reply !== undefined) {
    findings.push({
      rule: "websocket_reply_queue",
      severity: "warn",
      scope: {
        stage: reply.at.stage.id,
        before_stage: reply.before.stage.id,
      },
      evidence: {
        stage: reply.at.stage.id,
        base_p95_ms: reply.base,
        reply_p95_ms: reply.at.replyP95,
        connections: reply.at.connections,
        before: {
          stage: reply.before.stage.id,
          reply_p95_ms: reply.before.replyP95,
          connections: reply.before.connections,
        },
      },
      message:
        `Message handling started to queue at ${at(reply.at)}: reply p95 ${Math.round(reply.base)} → ${Math.round(reply.at.replyP95)} ms.` +
        ` It answered within p95 ${Math.round(reply.before.replyP95)} ms at ~${round(reply.before.connections)} connections: size instances by that number.` +
        ` Look at what a message waits for: the event loop, a database or broker call in the handler, or fan-out to many connections.`,
    })
  }
  const connect = analysis.connectKnee
  if (connect !== undefined) {
    findings.push({
      rule: "websocket_connect_queue",
      severity: "warn",
      scope: { stage: connect.at.stage.id },
      evidence: {
        stage: connect.at.stage.id,
        base_p95_ms: connect.base,
        connect_p95_ms: connect.at.connectP95,
        connections: connect.at.connections,
      },
      message: `Accepting connections slowed at ${at(connect.at)}: handshake p95 ${Math.round(connect.base)} → ${Math.round(connect.at.connectP95)} ms. TLS termination, authentication on upgrade or the proxy's accept queue is the limit, not the messages.`,
    })
  }
  const limitAt = [analysis.replyKnee?.at, analysis.connectKnee?.at, analysis.drops?.at]
    .filter(Predicate.isNotUndefined)
    .sort((left, right) => analysis.stages.indexOf(left) - analysis.stages.indexOf(right))[0]
  const short = generatorShortStage(analysis.stages, limitAt)
  if (short !== undefined) {
    const peak = Math.max(...analysis.stages.map((row) => row.stage.target_rps))
    findings.push({
      rule: "websocket_generator_short_stage",
      severity: "warn",
      scope: { stage: short.at.stage.id },
      evidence: {
        stage: short.at.stage.id,
        started: short.started,
        planned: short.planned,
        peak_rps: peak,
        slots_per_iteration: analysis.slotsPerIteration ?? 1,
        session_ms_avg: short.at.stage.websocket!.session_ms.avg,
      },
      message: `The generator started only ${round(short.started)} of the planned ${round(short.planned)} sessions/s at ${at(short.at)}: sessions outlasted its VUs, so this and later stages did not reach their load and say nothing about the server.${raiseVUs(peak * (analysis.slotsPerIteration ?? 1), short.at.stage.websocket!.session_ms.avg, "hold")}`,
    })
  }
  if (findings.length === 0 && analysis.stages.length >= 2) {
    const last = analysis.stages[analysis.stages.length - 1]!
    findings.push({
      rule: "websocket_headroom",
      severity: "ok",
      scope: { stage: last.stage.id },
      evidence: { stage: last.stage.id, reply_p95_ms: last.replyP95, connections: last.connections },
      message: `Replies and handshakes did not queue and no session dropped up to ${at(last)} (reply p95 ${Math.round(last.replyP95)} ms): the server has room above this load.`,
    })
  }
  return findings
}

/** Строковые выводы поверх структурированных находок WebSocket (для отчёта и CLI). */
export function websocketFindings(analysis: WebsocketAnalysis): string[] {
  return structuredWebsocketFindings(analysis).map((finding) => finding.message)
}

const kib = (bytes: number) => `${Math.round(bytes / 1024)} KiB`

type NamedSessionCounts = Readonly<{
  opened: number
  dropped_idle: number
  forgotten: number
  lookback_hits: number
  lookback_evicted: number
}>
/** Сессии между шагами: у сокета и у потока одни слова. */
export const namedSessionsTexts = (named: NamedSessionCounts | undefined): readonly string[] =>
  named === undefined
    ? []
    : [
        `${named.opened} sessions kept between steps, ${named.dropped_idle} broke while idle, ${named.forgotten} left open at the end of the iteration`,
        ...(named.lookback_hits + named.lookback_evicted > 0
          ? [`look back found ${named.lookback_hits} messages and dropped ${named.lookback_evicted}`]
          : []),
      ]

/** Счётчики игровой сессии: отменённые комнатой, нераскодированные кадры, ответы и `tally` — одной фразой. */
export function websocketCounters(socket: {
  readonly endings?: { readonly cancelled?: number; readonly room_wait?: number; readonly send_backlog?: number }
  readonly undecoded?: number
  readonly binary?: number
  readonly repeats?: Readonly<{ rounds: number; late: number; unmet: number }>
  readonly send_queue?: Readonly<{ max_bytes: number; avg_bytes: number; delayed: number }>
  readonly named?: NamedSessionCounts
  readonly compression?: Readonly<{
    negotiated: number
    refused: number
    sent_raw: number
    sent_wire: number
    received_wire: number
    received_raw: number
  }>
  readonly socketio?: Readonly<{ emitted: number; events: number; acks: number; ack_missing: number }>
  readonly reconnect?: Readonly<{
    drops: number
    attempts: number
    restored: number
    gave_up: number
    downtime_ms?: Readonly<{ med: number; p95: number }>
  }>
  readonly answer_skipped?: number
  readonly answer_unanswered?: number
  readonly tally?: Readonly<Record<string, number>>
}): string {
  const parts = [
    (socket.endings?.cancelled ?? 0) > 0
      ? `${socket.endings!.cancelled} cancelled by a failed room member (not failures)`
      : "",
    (socket.endings?.room_wait ?? 0) > 0 ? `${socket.endings!.room_wait} gave up waiting for their room` : "",
    socket.send_queue === undefined
      ? ""
      : `send queue up to ${kib(socket.send_queue.max_bytes)}, ${kib(socket.send_queue.avg_bytes)} on average, ${socket.send_queue.delayed} messages waited for the socket`,
    (socket.endings?.send_backlog ?? 0) > 0
      ? `${socket.endings!.send_backlog} sessions cut: the target stopped reading (send_backlog)`
      : "",
    ...namedSessionsTexts(socket.named),
    (socket.binary ?? 0) > 0 ? `${socket.binary} binary messages` : "",
    socket.repeats === undefined
      ? ""
      : `${socket.repeats.rounds} rounds of repeat, ${socket.repeats.late} started late, ${socket.repeats.unmet} repeats ended without their until`,
    socket.compression === undefined ? "" : compressionText(socket.compression),
    socket.socketio === undefined
      ? ""
      : `Socket.IO: ${socket.socketio.emitted} events sent, ${socket.socketio.events} received, ${socket.socketio.acks} acknowledged, ${socket.socketio.ack_missing} acknowledgements did not come`,
    socket.reconnect === undefined
      ? ""
      : `${socket.reconnect.drops} connections broke, ${socket.reconnect.restored} came back after ${socket.reconnect.attempts} attempts, ${socket.reconnect.gave_up} gave up${socket.reconnect.downtime_ms === undefined ? "" : `; downtime p50 ${Math.round(socket.reconnect.downtime_ms.med)} ms, p95 ${Math.round(socket.reconnect.downtime_ms.p95)} ms`}`,
    (socket.undecoded ?? 0) > 0 ? `${socket.undecoded} frames did not decode` : "",
    (socket.answer_unanswered ?? 0) > 0 ? `${socket.answer_unanswered} answers got no reply in time` : "",
    (socket.answer_skipped ?? 0) > 0 ? `${socket.answer_skipped} answers skipped (value did not resolve)` : "",
    ...Object.entries(socket.tally ?? {}).map(([name, count]) => `${name}: ${count}`),
  ].filter((part) => part !== "")
  return parts.length === 0 ? "" : ` ${parts.join("; ")}.`
}

function compressionText(own: {
  negotiated: number
  refused: number
  sent_raw: number
  sent_wire: number
  received_wire: number
  received_raw: number
}): string {
  if (own.negotiated === 0) return `compression offered, the server took it in none of ${own.refused} sessions`
  const share = (wire: number, raw: number) => (raw === 0 ? "0%" : `${Math.round((wire / raw) * 100)}%`)
  return `compressed ${own.negotiated} sessions of ${own.negotiated + own.refused}: sent ${share(own.sent_wire, own.sent_raw)} and received ${share(own.received_wire, own.received_raw)} of the size of the messages`
}
