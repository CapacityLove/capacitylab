// Секунды частей → общий ход прогона и замеры для ведущей части; её решения о ступенях → команды всем частям.
import type { CoordinatorCommand, PartSecondBucket, StageOrder } from "../../shared/bucket"
import { addHistograms, histogramQuantile } from "../../shared/analysis/histogram"
import { mergeLiveStages, type LiveStage } from "../../shared/analysis/progress"
import { compactLivePoints, mergeSecondBuckets, type MergedBucket } from "../../shared/coordinator"
import { CONTROL_LEAD_MS, type ControlOrder } from "../../shared/live-control"
import { CONTROLS_MAX } from "../../shared/run-limits"
import { addEvidence, withMissing } from "../../shared/evidence"
import { countsOf, GAPS_KEPT, type OpenSecond, queue, working, type Meta, type Stored } from "./state"

/** Команд ступеней на повтор: связь части рвётся на секунды, а решение по ступени — не чаще раза в пять секунд. */
const STEPS_KEPT = 8

/** Дольше этого после конца секунды отставшую машину не ждут: решение ведущей не позже двух секунд. */
const LATE_FRAME_MS = 1_000

/** Прибавляет секунду части к тому, что уже прислали остальные. */
export function addToSecond(state: Stored, part: number, { evidence, ...bucket }: PartSecondBucket): void {
  const known = state.open[bucket.k]
  if (known?.parts.includes(part)) return
  const sum = evidence === undefined ? known?.evidence : addEvidence(known?.evidence, evidence)
  state.open[bucket.k] = {
    k: bucket.k,
    parts: [...(known?.parts ?? []), part],
    sum: known === undefined ? bucket : bucketOf(mergeSecondBuckets([known.sum, bucket])),
    ...(sum === undefined ? {} : { evidence: sum }),
  }
}

const bucketOf = (merged: MergedBucket): PartSecondBucket => ({
  k: merged.k,
  stage_id: merged.stageId,
  sent: merged.sent,
  failed: merged.failed,
  in_flight_avg: merged.inFlightAvg,
  ...(merged.latencyHist === undefined ? {} : { latency_hist: merged.latencyHist }),
  ops: merged.ops,
  media_failed: merged.mediaFailed,
})

/** Закрывает секунды, которые прислали все живые части, и те, чей срок вышел: опоздавшее останется только в итоге. */
export function sealBuckets(state: Stored, now: number): void {
  const { meta } = state
  const live = Object.entries(state.parts).filter(
    ([, { status }]) => !["lost", "submitted", "drained"].includes(status),
  )
  if (meta.t0Ms === undefined || live.length === 0) return
  const marks = live.map(([, { watermark }]) => watermark)
  const [all, any] = [Math.min(...marks), Math.max(...marks)]
  const overdue = Math.floor((now - meta.t0Ms - LATE_FRAME_MS) / 1000) - 1
  const upTo = Math.max(all, Math.min(any, overdue))
  for (let k = meta.sealedK + 1; k <= upTo; k++) {
    const second = state.open[k]
    delete state.open[k]
    const missing = live.filter(([key]) => second?.parts.includes(Number(key)) !== true).length
    if (missing > 0) {
      const counts = countsOf(meta)
      counts.gapsTotal += 1
      if (counts.gaps.length < GAPS_KEPT) counts.gaps.push(k)
    }
    if (second !== undefined) seal(state, second, missing)
    meta.sealedK = k
  }
}

function seal(state: Stored, { k, sum, evidence }: OpenSecond, missing: number): void {
  const { meta } = state
  const merged = mergeSecondBuckets([sum])
  countStage(meta, k, merged)
  state.timeline = compactLivePoints([
    ...state.timeline,
    {
      t_s: k,
      seconds: 1,
      sent: merged.sent,
      failed: merged.failed,
      p99_ms: merged.latencyHist === undefined ? 0 : (histogramQuantile(merged.latencyHist, 0.99) ?? 0),
      in_flight_avg: merged.inFlightAvg,
      ...(merged.latencyHist === undefined ? {} : { latency_hist: merged.latencyHist }),
    },
  ])
  // Ведущая закончила или пропала: судить некому.
  const judging = state.parts[String(meta.leaderPart)]?.status === "running"
  if (evidence !== undefined && judging)
    state.evidence.push({ k, parts: [withMissing(evidence as Record<string, unknown>, missing)] })
  for (const [reason, n] of Object.entries(merged.mediaFailed)) {
    meta.mediaFailed ??= {}
    meta.mediaFailed[reason] = (meta.mediaFailed[reason] ?? 0) + n
  }
  for (const { operation, sent, failed } of merged.ops) {
    if (operation === undefined) continue
    const operations = (meta.operations ??= [])
    const row = operations.find((item) => item.operation === operation)
    if (row === undefined) operations.push({ operation, sent, failed })
    else Object.assign(row, { sent: row.sent + sent, failed: row.failed + failed })
  }
  // failures по операциям накапливаем в meta для live-failures
  for (const op of merged.ops) {
    if (op.failed === 0 || op.operation === undefined) continue
    const failures = (meta.failures ??= [])
    const row = failures.find((item) => item.operation === op.operation) ?? {
      operation: op.operation,
      failed: 0,
      reasons: {},
    }
    row.failed += op.failed
    for (const [reason, n] of Object.entries(op.reasons ?? {})) row.reasons[reason] = (row.reasons[reason] ?? 0) + n
    if (!failures.includes(row)) failures.push(row)
  }
}

function countStage(meta: Meta, k: number, second: MergedBucket): void {
  if (meta.stage !== undefined && meta.stage.id !== second.stageId) {
    const { id, startS, endS, sent, failed, hist } = meta.stage
    const closed: LiveStage = {
      id,
      start_s: startS,
      duration_s: endS - startS,
      rps: sent / (endS - startS),
      requests: sent,
      failed,
      p95_ms: hist === undefined ? 0 : (histogramQuantile(hist, 0.95) ?? 0),
      end: "done",
    }
    if (!meta.stages.some((stage) => stage.id === id))
      meta.stages = mergeLiveStages(meta.stages, [closed]) ?? meta.stages
    delete meta.stage
  }
  const stage = (meta.stage ??= { id: second.stageId, startS: k, endS: k, sent: 0, failed: 0 })
  stage.endS = k + 1
  stage.sent += second.sent
  stage.failed += second.failed
  const hist = addHistograms([stage.hist, second.latencyHist].filter((part) => part !== undefined))
  if (hist !== undefined) stage.hist = hist
}

/**
 * Команды части на её сообщение. Ведущей — и все замеры, которые она не подтвердила, по порядку секунд: дошёл ли прошлый
 * ответ, координатор не знает, а повтор она пропустит.
 */
export function takeCommands(state: Stored, part: number): CoordinatorCommand[] {
  const commands = state.parts[String(part)]?.commands.splice(0) ?? []
  if (part !== state.meta.leaderPart) return commands
  return [...commands, ...state.evidence.map((second) => ({ type: "evidence" as const, ...second }))]
}

/**
 * Запас от решения до смены ступени. Команда приходит части в ответе на кадр (раз в секунду), а потерянный ответ она
 * переспрашивает через 200 мс: оба обмена при RTT до 0,4 с укладываются в 2 с. Опоздавшая часть всё равно меняет ступень
 * тем же моментом и сразу отправляет просроченные тики.
 */
const COMMAND_LEAD_MS = 2_000

/** Граница ступени: целая секунда от t0 не раньше запаса. */
const boundaryAfter = (now: number, t0: number): number =>
  t0 + Math.max(0, Math.ceil((now + COMMAND_LEAD_MS - t0) / 1000)) * 1000

/** Решение ведущей части — всем частям с одним моментом. */
export function giveOrder(state: Stored, order: StageOrder, now: number): void {
  const effective_at_ms = boundaryAfter(now, state.meta.t0Ms!)
  if (order.cut !== undefined)
    queueStep(state, {
      type: "cut_stage",
      stage_id: order.cut,
      effective_at_ms,
      ...(order.end === undefined ? {} : { end: order.end }),
      ...(order.cancel_streams === true ? { cancel_streams: true } : {}),
      ...(order.last === true ? { last: true } : {}),
    })
  if (order.next !== undefined)
    queueStep(state, {
      type: "stage",
      index: order.next.index,
      total_rate_milli: order.next.rate_milli,
      effective_at_ms,
    })
}

/** Команда человека — всем частям с одним моментом; повтор с тем же `id` ничего не меняет. */
export function giveControl(state: Stored, command: ControlOrder, now: number): void {
  const { meta } = state
  const given = meta.controls ?? []
  if (meta.status !== "running" || meta.t0Ms === undefined || given.length >= CONTROLS_MAX) return
  if (given.some(({ id }) => id === command.id)) return
  const ahead = Math.max(1, Math.ceil((now + CONTROL_LEAD_MS - meta.t0Ms) / 1000)) * 1000
  const at = Math.max(meta.t0Ms + ahead, (given.at(-1)?.at ?? 0) + 1000)
  meta.controls = [...given, { id: command.id, at }]
  queueStep(state, { type: "control", ...command, effective_at_ms: at })
}

function queueStep(state: Stored, command: CoordinatorCommand): void {
  state.meta.steps = [...(state.meta.steps ?? []), command].slice(-STEPS_KEPT)
  for (const [key] of working(state)) queue(state, key, command)
}
