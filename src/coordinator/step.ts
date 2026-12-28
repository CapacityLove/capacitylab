// Переходы координатора: (состояние, событие, время) → (состояние с командами частям, эффекты). Ни D1, ни сети, ни
// часов здесь нет; сроки выводит `nextAlarm`, и других будильников у прогона не бывает.
import type { ControlOrder } from "../../shared/live-control"
import type { BucketFrame, CoordinatorCommand } from "../../shared/bucket"
import { addHistograms, histogramQuantile, histogramTotal } from "../../shared/analysis/histogram"
import { mergeLiveStages } from "../../shared/analysis/progress"
import type { RegionResult, Summary } from "../../shared/analysis/summary"
import { START_GRACE_MS, STOP_GRACE_MS, STOP_RESULT_MS, stopExtraMs, type PublicRunSpec } from "../runs"
import { signalsOf } from "./live"
import { addToSecond, giveControl, giveOrder, sealBuckets } from "./stages"
import { countsOf, queue, working, type Closing, type Disarm, type PartState, type Stored } from "./state"

const HEARTBEAT_TIMEOUT_MS = 10_000
const DRAIN_DEADLINE_MS = 8_000
const DRAIN_STOP_MS = 5_000
const TEARDOWN_STOP_MS = 3_000
/**
 * Запас до t0: `StartRun` (p99 со стенда 313 мс) вместе с одним повтором после сбоя и опрос частей (раз в 200 мс), у
 * которого потерян один ответ.
 */
const START_LEAD_MS = 3_000
/** То же после команды старта: все части уже опрашивают координатор, а человек ждёт. */
const ARMED_LEAD_MS = 2_000
/** Сколько после t0 ждать ответа модели на старт, прежде чем считать, что его не будет. */
const START_ANSWER_MS = 10_000
/** Закрытие не удалось (сбой модели, D1, R2 или Fly): пауза до повтора растёт вдвое до минуты. */
const CLOSE_RETRY_MS = 5_000
const CLOSE_RETRY_MAX_MS = 60_000
/** Больше частей — опрашивают реже; запас приказа (2 с) остаётся вчетверо больше паузы. */
const QUICK_POLL_PARTS = 8
const SLOW_POLL_MS = 500

export type PartEvent =
  | { type: "sync"; clientSendMs: number }
  | { type: "poll"; again: boolean }
  | { type: "frame"; frame: BucketFrame }
  | { type: "setup_done"; ok: true; outputs: Record<string, Record<string, unknown>> }
  | { type: "setup_done"; ok: false; summary: Summary | undefined }
  | { type: "drained"; selfStop: boolean }
  | { type: "teardown_done" }
  /** Битый кадр или незнакомое сообщение: часть на связи, больше ничего. */
  | { type: "heard" }

export type CoordinatorEvent =
  | { type: "part"; part: number; message: PartEvent }
  /** Сводка части уже записана. */
  | { type: "submitted"; part: number }
  /** Ответ модели на старт с этим t0. */
  | { type: "started"; t0: number; spec: PublicRunSpec }
  | { type: "not_started"; t0: number; refused: boolean }
  | { type: "stop"; grace_ms?: number }
  /** Команда старта; повтор ничего не меняет. */
  | { type: "start" }
  /** Команда на ходу; планом уже проверена. */
  | { type: "control"; command: ControlOrder }
  | { type: "alarm" }

export type CoordinatorEffect =
  | { type: "ask_start"; t0: number }
  /** Все готовы: ждём команду старта. */
  | { type: "await_start"; at: number }
  | { type: "end_part"; part: number; outcome: "done" | "lost" }
  | Closing

export function step(
  stored: Stored,
  event: CoordinatorEvent,
  now: number,
): { state: Stored; effects: CoordinatorEffect[] } {
  const state = copyOf(stored)
  const effects = apply(state, event, now)
  // Намерение закрыть записано вместе с состоянием: упавшее закрытие повторит будильник.
  const closing = effects.find(
    (effect): effect is Closing =>
      effect.type !== "ask_start" && effect.type !== "await_start" && effect.type !== "end_part",
  )
  if (closing !== undefined) state.meta.closing ??= { effect: closing, at: now + CLOSE_RETRY_MS, tries: 0 }
  return { state, effects }
}

/**
 * Копия, которую переход меняет: гистограммы, секунды и история заменяются целиком, поэтому делить их с прежним
 * состоянием можно. Полная копия на каждое сообщение пятидесяти машин заняла бы весь поток объекта.
 */
const copyOf = ({ meta, parts, open, timeline, evidence }: Stored): Stored => ({
  meta: structuredClone(meta),
  parts: Object.fromEntries(
    Object.entries(parts).map(([key, part]) => [
      key,
      {
        ...part,
        commands: [...part.commands],
        ...(part.tally === undefined
          ? {}
          : { tally: { ...part.tally, stages: part.tally.stages.map((stage) => ({ ...stage })) } }),
      },
    ]),
  ),
  open: { ...open },
  timeline,
  evidence: [...evidence],
})

function apply(state: Stored, event: CoordinatorEvent, now: number): CoordinatorEffect[] {
  const { meta } = state
  switch (event.type) {
    case "part": {
      const p = state.parts[String(event.part)]
      if (p === undefined) return []
      p.lastSeen = now
      // Прогон решил без неё: остальные уже остановлены, и её нагрузка больше не нужна. Сводку от неё ещё примут.
      if (p.status === "lost") {
        p.commands = [{ type: "refused", reason: "part_lost" }]
        return []
      }
      return hear(state, event.part, p, event.message, now)
    }
    case "submitted": {
      const p = state.parts[String(event.part)]
      if (p === undefined) return []
      // Потерянная платит до потери: её конец модель уже знает.
      const ended: CoordinatorEffect[] =
        p.status === "lost" ? [] : [{ type: "end_part", part: event.part, outcome: "done" }]
      p.status = "submitted"
      const all = Object.values(state.parts).every((part) => part.status === "submitted" || part.status === "lost")
      return [...ended, ...(all ? finalize(state) : maybeEnd(state, now))]
    }
    case "started":
      return open(state, event.t0, event.spec, now)
    case "not_started":
      // Модель отказала (остановка до старта) — прогон закрывается сразу; молчит — по сроку.
      return event.refused && meta.closing === undefined && meta.status === "starting" && meta.startingAt === event.t0
        ? closeUnstarted(state)
        : []
    case "control":
      giveControl(state, event.command, now)
      return []
    case "stop":
      if (meta.closing === undefined && meta.status === "draining" && meta.drainReason === "stop")
        return hurry(state, event.grace_ms, now)
      if (meta.stoppedAt === undefined) {
        meta.stoppedAt = now
        if (event.grace_ms !== undefined) meta.stopGraceMs = event.grace_ms
      }
      if (meta.closing !== undefined) return []
      // Модель старт могла дать, а части его не получили: нагрузки не было, останавливать и оплачивать нечего.
      if (meta.status === "starting") return awaiting(state) ? disarm(state, "stop", now) : closeUnstarted(state)
      if (meta.status === "draining") return hasten(state, now)
      return drain(state, "stop", now)
    case "start":
      return awaiting(state) ? askStart(state, now + ARMED_LEAD_MS) : []
    case "alarm":
      return onAlarm(state, now)
  }
}

function hear(state: Stored, part: number, p: PartState, message: PartEvent, now: number): CoordinatorEffect[] {
  const { meta } = state
  switch (message.type) {
    case "heard":
      return []
    case "sync":
      p.syncCount += 1
      if (p.status === "starting") p.status = "connected"
      p.commands = [
        { type: "sync_ack", client_send_ms: message.clientSendMs, server_ms: now },
        ...p.commands.filter((c) => c.type !== "sync_ack"),
      ]
      return maybeStart(state, now)
    case "poll": {
      if (message.again) {
        const missed = outstanding(state, part, now)
        p.commands = [
          ...missed,
          ...p.commands.filter((queued) => !missed.some((command) => command.type === queued.type)),
        ]
      }
      sealBuckets(state, now)
      return []
    }
    case "frame":
      return onFrame(state, p, part, message.frame, now)
    case "setup_done":
      if (meta.status !== "starting") return []
      if (!message.ok) {
        for (const key of Object.keys(state.parts))
          if (Number(key) !== part) queue(state, key, { type: "refused", reason: "setup_failed" })
        return [{ type: "close_failed_setup", summary: message.summary }]
      }
      meta.setupDone = true
      meta.setupOutputs = message.outputs
      return maybeStart(state, now)
    case "teardown_done":
      if (meta.status === "submitting") return resubmit(state, part, p, now)
      if (meta.disarm !== undefined && meta.closing === undefined) return disarmed(state)
      if (meta.status !== "draining") return []
      return teardownOver(state, now)
    case "drained": {
      if (p.status === "submitted") return []
      if (meta.status === "submitting") return resubmit(state, part, p, now)
      p.status = "drained"
      if (part === meta.leaderPart) state.evidence = [] // судить больше некому, а подтвердить их ей нечем
      p.commands = p.commands.filter((c) => c.type !== "drain")
      // Остальные дорабатывают итерации до своего срока, и только потом их останавливают.
      if (meta.status === "running")
        meta.pendingDrain ??= { at: Math.max(now + DRAIN_DEADLINE_MS, meta.planEndMs ?? 0), reason: "end_of_plan" }
      // Часть судит SLO и молчание цели по своей доле нагрузки и остановила себя сама: без неё нагрузка уже не та, что
      // заявлена, и остальные останавливаются вслед за ней.
      const effects = [...(message.selfStop ? drain(state, "self_stop", now) : []), ...maybeEnd(state, now)]
      // Остальные ещё работают. Teardown — дело лидера: этой части ждать нечего, и минуты ожидания она не платит.
      if (state.meta.status === "running" && part !== (meta.leaderPart ?? 0))
        queue(state, part, { type: "submit_result", deadline_ms: STOP_RESULT_MS })
      return effects
    }
  }
}

/** Повтор после обрыва: `submit_result` ушёл, но до части мог не дойти. */
function resubmit(state: Stored, part: number, p: PartState, now: number): CoordinatorEffect[] {
  if (!p.commands.some((command) => command.type === "submit_result"))
    queue(state, part, { type: "submit_result", deadline_ms: left(state.meta.submitDeadline, now) })
  return []
}

const left = (deadline: number | undefined, now: number) => Math.max(0, (deadline ?? now) - now)

function onFrame(state: Stored, p: PartState, part: number, frame: BucketFrame, now: number): CoordinatorEffect[] {
  const { meta } = state
  // Повтор: ответ на кадр потерялся, а секунда уже посчитана.
  if (frame.seq <= p.ackSeq) return []
  const counts = countsOf(meta)
  counts.framesDropped += frame.seq - p.ackSeq - 1
  if (frame.buckets.some(({ k }) => k <= meta.sealedK)) counts.framesLate += 1
  p.ackSeq = frame.seq
  p.watermark = Math.max(p.watermark, frame.watermark)
  if (p.status === "connected" || p.status === "starting") p.status = "running"
  p.healthHistory = [...p.healthHistory, { at: now, ...frame.health }].slice(-8)
  for (const second of frame.buckets) {
    if (second.k > meta.sealedK) addToSecond(state, part, second)
    const { evidence: _judged, ops: _ops, media_failed: _media, ...bucket } = second
    p.history = [...p.history, bucket].slice(-16)
    baseline(p, bucket)
    tally(p, bucket)
  }
  if (part === meta.leaderPart) {
    const { judged, order, stages } = frame
    if (judged !== undefined) state.evidence = state.evidence.filter(({ k }) => k > judged)
    meta.stages = mergeLiveStages(meta.stages, stages) ?? meta.stages
    if (order !== undefined && meta.status === "running") giveOrder(state, order, now)
  }
  sealBuckets(state, now)
  return []
}

/** Ступеней в счёте части; у поиска их бывает больше, лишние входят только в сумму. */
const TALLY_STAGES = 64

function tally(p: PartState, bucket: PartState["history"][number]): void {
  const sum = (p.tally ??= { requests: 0, failed: 0, stages: [] })
  sum.requests += bucket.sent
  sum.failed += bucket.failed
  const hist = addHistograms([sum.hist, bucket.latency_hist].filter((part) => part !== undefined))
  if (hist !== undefined) sum.hist = hist
  let stage = sum.stages.find(({ id }) => id === bucket.stage_id)
  if (stage === undefined && sum.stages.length < TALLY_STAGES)
    sum.stages.push((stage = { id: bucket.stage_id, requests: 0, failed: 0 }))
  if (stage === undefined) return
  stage.requests += bucket.sent
  stage.failed += bucket.failed
}

/** Что известно о каждой части без её сводки: счёт кадров до последней полной секунды. */
export const partialsOf = (state: Stored): ReadonlyMap<number, NonNullable<RegionResult["partial"]>> =>
  new Map(
    Object.entries(state.parts).flatMap(([key, { tally: sum, watermark }]) => {
      if (sum === undefined) return []
      const at = (q: number) => (sum.hist === undefined ? 0 : (histogramQuantile(sum.hist, q) ?? 0))
      const latency_ms = { med: at(0.5), p95: at(0.95), p99: at(0.99) }
      const { requests, failed, stages } = sum
      // `watermark` — номер последней закрытой секунды с нуля: данные есть до её конца.
      return [[Number(key), { until_s: watermark + 1, requests, failed, latency_ms, stages }] as const]
    }),
  )

/** Обычный p95 части: первые 30 ответов после пятой секунды, пока ошибок меньше процента. */
function baseline(p: PartState, bucket: PartState["history"][number]): void {
  if (bucket.k < 5 || bucket.latency_hist === undefined || p.baselineP95 !== undefined) return
  const hist = addHistograms(
    p.baselineHist === undefined ? [bucket.latency_hist] : [p.baselineHist, bucket.latency_hist],
  )
  p.baselineHist = hist
  p.baselineRequests = (p.baselineRequests ?? 0) + bucket.sent
  p.baselineFailed = (p.baselineFailed ?? 0) + bucket.failed
  if (hist !== undefined && histogramTotal(hist) >= 30 && p.baselineFailed / Math.max(1, p.baselineRequests) < 0.01)
    p.baselineP95 = histogramQuantile(hist, 0.95)
}

const synced = (p: PartState) => p.syncCount >= 2

/** Все на связи: сначала setup у лидера, затем старт просят у модели. */
function maybeStart(state: Stored, now: number): CoordinatorEffect[] {
  const { meta } = state
  const parts = Object.entries(state.parts)
  if (meta.status !== "starting" || meta.closing !== undefined) return []
  if (parts.length === 0 || !parts.every(([, p]) => synced(p))) return []
  if (meta.setupDone !== true) {
    if (meta.setupStartedAt !== undefined) return []
    // Лидер — наибольший вес, при равенстве — меньший номер.
    const [leader] = parts.sort(([a, x], [b, y]) => y.weight - x.weight || Number(a) - Number(b))[0]!
    meta.leaderPart = Number(leader)
    meta.setupStartedAt = now
    queue(state, leader, { type: "run_setup" })
    return []
  }
  if (meta.startingAt !== undefined || meta.armedAt !== undefined) return []
  if (meta.armedWaitMs === undefined) return askStart(state, now + START_LEAD_MS)
  meta.armedAt = now
  return [{ type: "await_start", at: now }]
}

function askStart({ meta }: Stored, t0: number): CoordinatorEffect[] {
  meta.startingAt = t0
  return [{ type: "ask_start", t0 }]
}

/** Все готовы, а команды старта ещё нет. */
const awaiting = ({ meta }: Stored) =>
  meta.status === "starting" &&
  meta.armedAt !== undefined &&
  meta.startingAt === undefined &&
  meta.disarm === undefined &&
  meta.closing === undefined

/** Нагрузки не будет: setup уже прошёл, поэтому живой лидер выполняет teardown, и только потом прогон закрывают. */
function disarm(state: Stored, reason: Disarm, now: number): CoordinatorEffect[] {
  const { meta } = state
  meta.disarm = reason
  const leader = String(meta.leaderPart ?? 0)
  if (state.parts[leader]?.status === "lost") return disarmed(state)
  const budget = reason === "stop" ? TEARDOWN_STOP_MS : 60_000
  meta.teardownDeadline = now + budget
  queue(state, leader, { type: "run_teardown", ...setupOutputsOf(state), budget_ms: budget })
  return []
}

function disarmed(state: Stored): CoordinatorEffect[] {
  const reason = state.meta.disarm!
  for (const key of Object.keys(state.parts)) queue(state, key, { type: "refused", reason })
  const missing = Object.values(state.parts).flatMap((p) => (p.status === "lost" ? [p.label] : []))
  return [{ type: "close_disarmed", reason, missing }]
}

/** Модель дала старт: `running`, `claimed_at`, `t0_ms` и статусы частей уже записала её проекция. */
function open(state: Stored, t0: number, spec: PublicRunSpec, now: number): CoordinatorEffect[] {
  const { meta } = state
  if (meta.status !== "starting" || meta.startingAt !== t0 || meta.closing !== undefined) return []
  meta.status = "running"
  meta.t0Ms = t0
  meta.planEndMs = t0 + (spec.duration_s + (spec.drain_s ?? 0)) * 1000 + DRAIN_DEADLINE_MS
  for (const [key, p] of Object.entries(state.parts)) {
    p.status = "running"
    p.lastSeen = now
    queue(state, key, startCommand(state, Number(key), t0))
  }
  return []
}

const setupOutputsOf = ({ meta }: Stored) =>
  meta.setupOutputs === undefined ? {} : { setup_outputs: meta.setupOutputs }

const startCommand = (state: Stored, part: number, t0: number): CoordinatorCommand => ({
  type: "start",
  t0_ms: t0,
  leads: part === state.meta.leaderPart,
  ...setupOutputsOf(state),
  ...(Object.keys(state.parts).length > QUICK_POLL_PARTS ? { poll_ms: SLOW_POLL_MS } : {}),
})

function closeUnstarted(state: Stored): CoordinatorEffect[] {
  for (const key of Object.keys(state.parts)) queue(state, key, { type: "refused", reason: "barrier_timeout" })
  const missing = Object.values(state.parts).flatMap((p) => (synced(p) ? [] : [p.label]))
  return [{ type: "close_unstarted", missing }]
}

function drain(state: Stored, reason: string, now: number): CoordinatorEffect[] {
  const { meta } = state
  if (meta.status !== "running") return []
  meta.status = "draining"
  meta.drainReason = reason
  delete meta.pendingDrain
  meta.drainDeadline = now + (reason === "stop" ? DRAIN_STOP_MS + stopExtraMs(meta.stopGraceMs) : DRAIN_DEADLINE_MS)
  for (const [key, p] of working(state)) if (p.status !== "drained") queue(state, key, drainCommand(state, reason, now))
  return []
}

/** `grace_ms` — остаток срока, названного в остановке: повтор команды его не продлевает. */
function drainCommand({ meta }: Stored, reason: string, now: number): CoordinatorCommand {
  const deadline_ms = left(meta.drainDeadline, now)
  return reason === "stop" && meta.stopGraceMs !== undefined
    ? { type: "drain", reason, deadline_ms, grace_ms: left((meta.stoppedAt ?? now) + meta.stopGraceMs, now) }
    : { type: "drain", reason, deadline_ms }
}

/** Нагрузка кончилась сама, а прогон просят остановить: сводок ждут от просьбы, и долгий teardown их бы потерял. */
function hasten(state: Stored, now: number): CoordinatorEffect[] {
  const { meta } = state
  meta.drainDeadline = Math.min(meta.drainDeadline ?? now, now + DRAIN_STOP_MS + stopExtraMs(meta.stopGraceMs))
  if (meta.teardownDeadline === undefined || meta.teardownDeadline <= now + TEARDOWN_STOP_MS) return []
  meta.teardownDeadline = now + TEARDOWN_STOP_MS
  const command = { type: "run_teardown", ...setupOutputsOf(state), budget_ms: TEARDOWN_STOP_MS } as const
  queue(state, String(meta.leaderPart ?? 0), command)
  return []
}

/** Остановка во время доработки: меньший срок сокращает её, больший и тот же ничего не меняют. */
function hurry(state: Stored, graceMs: number | undefined, now: number): CoordinatorEffect[] {
  const { meta } = state
  const grace = graceMs ?? STOP_GRACE_MS
  if (meta.teardownDeadline !== undefined) return []
  if (now + grace >= (meta.stoppedAt ?? now) + (meta.stopGraceMs ?? STOP_GRACE_MS)) return []
  meta.stoppedAt = now
  meta.stopGraceMs = grace
  meta.drainDeadline = Math.min(
    meta.drainDeadline ?? Number.POSITIVE_INFINITY,
    now + DRAIN_STOP_MS + stopExtraMs(grace),
  )
  for (const [key, p] of working(state)) {
    if (p.status === "drained") continue
    p.commands = p.commands.filter((queued) => queued.type !== "drain")
    queue(state, key, drainCommand(state, "stop", now))
  }
  return []
}

/** Все живые части закончили сами: останавливать некого, дальше — teardown и сводки. */
function maybeEnd(state: Stored, now: number): CoordinatorEffect[] {
  const { meta } = state
  if (meta.status === "running") {
    const live = working(state)
    if (live.length === 0 || !live.every(([, p]) => p.status === "drained")) return []
    meta.status = "draining"
    meta.drainReason = "end_of_plan"
    delete meta.pendingDrain
  }
  return maybeSubmit(state, now)
}

/** Нагрузки больше нет ни у кого: teardown у живого лидера, затем сводки. */
function maybeSubmit(state: Stored, now: number): CoordinatorEffect[] {
  const { meta } = state
  const live = working(state)
  if (meta.status !== "draining" || !live.every(([, p]) => p.status === "drained")) return []
  const leader = String(meta.leaderPart ?? 0)
  if (meta.teardownDone !== true && live.some(([key]) => key === leader)) {
    // Teardown уже у лидера: второй команды он не получает, дальше — `teardown_done` или его срок.
    if (meta.teardownDeadline !== undefined) return []
    const budget = meta.stoppedAt === undefined ? 60_000 : TEARDOWN_STOP_MS
    meta.teardownDeadline = now + budget
    queue(state, leader, { type: "run_teardown", ...setupOutputsOf(state), budget_ms: budget })
    return []
  }
  return submit(state, now)
}

function teardownOver(state: Stored, now: number): CoordinatorEffect[] {
  state.meta.teardownDone = true
  delete state.meta.teardownDeadline
  delete state.meta.setupOutputs
  return submit(state, now)
}

function submit(state: Stored, now: number): CoordinatorEffect[] {
  const { meta } = state
  meta.status = "submitting"
  meta.submitDeadline = Math.min(now, meta.stoppedAt ?? now) + STOP_RESULT_MS + stopExtraMs(meta.stopGraceMs)
  for (const [key] of working(state))
    queue(state, key, { type: "submit_result", deadline_ms: left(meta.submitDeadline, now) })
  return []
}

function finalize(state: Stored): CoordinatorEffect[] {
  observe(state)
  return [{ type: "finalize" }]
}

/** Регион-виновник остаётся в сводке, даже если к концу прогона деградация прошла. */
function observe(state: Stored): void {
  const attribution = signalsOf(state)?.attribution
  if (attribution !== undefined) state.meta.attribution = attribution
}

function onAlarm(state: Stored, now: number): CoordinatorEffect[] {
  const { meta } = state
  if (meta.closing !== undefined) {
    if (now < meta.closing.at) return []
    const tries = meta.closing.tries + 1
    meta.closing = { ...meta.closing, tries, at: now + Math.min(CLOSE_RETRY_MAX_MS, CLOSE_RETRY_MS * 2 ** tries) }
    return [meta.closing.effect]
  }
  switch (meta.status) {
    case "starting": {
      const due = nextAlarm(state)
      if (meta.disarm !== undefined) return due !== undefined && now >= due ? disarmed(state) : []
      if (awaiting(state)) {
        const lost = Object.values(state.parts).filter((p) => now >= silentAt(p))
        for (const p of lost) p.status = "lost"
        if (lost.length > 0) return disarm(state, "part_lost", now)
        return now >= meta.armedAt! + meta.armedWaitMs! ? disarm(state, "armed_expired", now) : []
      }
      return due !== undefined && now >= due ? closeUnstarted(state) : []
    }
    case "running": {
      if (meta.pendingDrain !== undefined && now >= meta.pendingDrain.at)
        return drain(state, meta.pendingDrain.reason, now)
      const lost = Object.entries(state.parts).filter(([, p]) => p.status === "running" && now >= silentAt(p))
      for (const [, p] of lost) p.status = "lost"
      observe(state)
      if (lost.length === 0) return []
      // Потерянная часть платит до потери.
      const ended = lost.map(([key]): CoordinatorEffect => ({ type: "end_part", part: Number(key), outcome: "lost" }))
      if (!canGoOn(state)) return [...ended, ...drain(state, "part_lost", now)]
      // Секунды, которых ждали только от неё.
      sealBuckets(state, now)
      return [...ended, ...maybeEnd(state, now)]
    }
    case "draining":
      if (now < nextAlarm(state)!) return []
      if (meta.teardownDeadline !== undefined) return teardownOver(state, now)
      for (const [, p] of working(state)) p.status = "drained"
      return maybeSubmit(state, now)
    case "submitting":
      return now >= nextAlarm(state)! ? finalize(state) : []
  }
}

function canGoOn({ meta, parts }: Stored): boolean {
  const weightOf = (rows: ReadonlyArray<PartState>) => rows.reduce((sum, { weight }) => sum + weight, 0)
  const all = Object.values(parts)
  const leader = parts[String(meta.leaderPart ?? 0)]
  return (
    meta.keepGoing === true &&
    leader !== undefined &&
    leader.status !== "lost" &&
    weightOf(all.filter(({ status }) => status !== "lost")) * 2 >= weightOf(all)
  )
}

const silentAt = (p: PartState) => p.lastSeen + HEARTBEAT_TIMEOUT_MS

/** Ближайший срок состояния; undefined — ждать нечего: лидер выполняет setup, и такой прогон закрывает сверка. */
export function nextAlarm({ meta, parts }: Stored): number | undefined {
  if (meta.closing !== undefined) return meta.closing.at
  switch (meta.status) {
    case "starting":
      if (meta.disarm !== undefined) return meta.teardownDeadline
      if (meta.startingAt !== undefined) return meta.startingAt + START_ANSWER_MS
      if (meta.armedAt !== undefined)
        return Math.min(meta.armedAt + (meta.armedWaitMs ?? 0), ...Object.values(parts).map(silentAt))
      return meta.setupStartedAt !== undefined ? undefined : meta.createdAt + START_GRACE_MS
    case "running": {
      const due = Object.values(parts).flatMap((p) => (p.status === "running" ? [silentAt(p)] : []))
      if (meta.pendingDrain !== undefined) due.push(meta.pendingDrain.at)
      return due.length === 0 ? undefined : Math.min(...due)
    }
    case "draining":
      return meta.teardownDeadline ?? meta.drainDeadline
    case "submitting":
      return meta.submitDeadline
  }
}

/**
 * Команды, которые часть получила или должна была получить, но ещё не выполнила. Обмен оборвался — часть просит их
 * заново (`poll.again`): дошла ли отправленная команда, координатор не знает. Повтор части безвреден.
 */
function outstanding(state: Stored, part: number, now: number): CoordinatorCommand[] {
  const { meta } = state
  const p = state.parts[String(part)]!
  if (p.status === "lost" || p.status === "submitted") return []
  const leader = part === (meta.leaderPart ?? 0)
  if (meta.status === "starting" && meta.disarm !== undefined)
    return leader
      ? [{ type: "run_teardown", ...setupOutputsOf(state), budget_ms: left(meta.teardownDeadline, now) }]
      : []
  if (meta.status === "starting")
    return leader && meta.setupStartedAt !== undefined && meta.setupDone !== true ? [{ type: "run_setup" }] : []
  if (meta.status === "submitting") return [{ type: "submit_result", deadline_ms: left(meta.submitDeadline, now) }]
  if (p.status === "drained") {
    if (meta.status === "running") return leader ? [] : [{ type: "submit_result", deadline_ms: STOP_RESULT_MS }]
    return leader && meta.teardownDeadline !== undefined
      ? [{ type: "run_teardown", ...setupOutputsOf(state), budget_ms: left(meta.teardownDeadline, now) }]
      : []
  }
  // Кадров ещё не было — часть могла не получить и сам старт.
  const start = p.ackSeq === 0 && meta.t0Ms !== undefined ? [startCommand(state, part, meta.t0Ms)] : []
  const commands = [...start, ...(meta.steps ?? [])]
  return meta.status === "draining" ? [...commands, drainCommand(state, meta.drainReason ?? "stop", now)] : commands
}
