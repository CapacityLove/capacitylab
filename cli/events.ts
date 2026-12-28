// `run --events FILE|-` (extensions.run-events): the course of a followed run as JSON Lines. The transitions are found
// in neighbouring snapshots of the service, so a stage starts and ends at the first snapshot that shows it.
import { closeSync, openSync, writeSync } from "node:fs"
import { Result, Schema } from "effect"
import type { Summary } from "../shared/analysis/summary.js"
import { limitText, type VerdictFile } from "../shared/analysis/verdict-file.js"
import type { LivePlan, LiveInput } from "./live-view.js"

export const EVENTS_SCHEMA = "capacitylab.run-events/1"
/** Lines waiting for a slow reader; past it only `progress` is dropped. */
const QUEUE_MAX = 1000
/** How long the end of the command waits for a reader that takes nothing. */
const FLUSH_MS = 60_000

const { Array: List, Finite: Num, Literal, String: Str, Struct, optionalKey } = Schema
const Stage = { stage: Num, id: Str }
const head = { seq: Num, at: Str, run_id: optionalKey(Str) }
/** One line of the stream. `stage` counts from 1. */
export const RunEvent = Schema.Union([
  Struct({ ...head, type: Literal("stream"), schema: Literal(EVENTS_SCHEMA) }),
  Struct({ ...head, type: Literal("accepted"), report_url: Schema.NullOr(Str), price_micros: Num }),
  Struct({
    ...head,
    type: Literal("run_started"),
    stages: List(Struct({ ...Stage, start_rate: Num, rate: Num, duration_s: Num })),
  }),
  Struct({ ...head, type: Literal("stage_started"), ...Stage, rate: Num }),
  Struct({
    ...head,
    type: Literal("stage_finished"),
    ...Stage,
    sent: Num,
    failed: Num,
    p50_ms: optionalKey(Num),
    p95_ms: optionalKey(Num),
    p99_ms: optionalKey(Num),
    slo: optionalKey(Str),
  }),
  Struct({
    ...head,
    type: Literal("progress"),
    from_s: Num,
    seconds: Num,
    sent: Num,
    failed: Num,
    p99_ms: optionalKey(Num),
    in_flight: Num,
  }),
  Struct({ ...head, type: Literal("slo_breached"), message: Str, condition: Schema.Record(Str, Schema.Unknown) }),
  Struct({ ...head, type: Literal("run_stopping"), reason: Str }),
  Struct({ ...head, type: Literal("notice"), level: Literal("warning"), code: Str, message: Str }),
  Struct({
    ...head,
    type: Literal("run_finished"),
    result: Schema.Record(Str, Schema.Unknown),
    dropped_progress: Num,
  }),
])
export type RunEvent = typeof RunEvent.Type
type Bare<E> = E extends unknown ? Omit<E, "seq" | "at" | "run_id"> : never
export type NewEvent = Bare<RunEvent>

type Seen = Readonly<{
  elapsed: number
  sent: number
  failed: number
  started: boolean
  stopping: boolean
  /** Stages of the plan, or closed stages of a search, already begun and ended. */
  begun: number
  ended: number
  /** The totals when the open stage began. */
  from: Readonly<{ sent: number; failed: number }>
}>
export const NOTHING_SEEN: Seen = {
  elapsed: 0,
  sent: 0,
  failed: 0,
  started: false,
  stopping: false,
  begun: 0,
  ended: 0,
  from: { sent: 0, failed: 0 },
}

/** What a snapshot adds to the ones before it. */
export function eventsOf(plan: LivePlan, before: Seen, state: LiveInput): Readonly<{ seen: Seen; events: NewEvent[] }> {
  const events: NewEvent[] = []
  let seen = before
  const { live } = state
  if (live !== undefined) {
    if (!seen.started) {
      seen = { ...seen, started: true }
      events.push({
        type: "run_started",
        stages: (plan.stages ?? []).map(({ id, startRate, rate, seconds }, at) => ({
          stage: at + 1,
          id,
          start_rate: startRate,
          rate,
          duration_s: seconds,
        })),
      })
    }
    if (live.elapsed_s > seen.elapsed)
      events.push({
        type: "progress",
        from_s: seen.elapsed,
        seconds: live.elapsed_s - seen.elapsed,
        sent: Math.max(0, live.sent - seen.sent),
        failed: Math.max(0, live.failed - seen.failed),
        ...(live.p99_ms === undefined ? {} : { p99_ms: live.p99_ms }),
        in_flight: live.in_flight,
      })
    const totals = { sent: Math.max(seen.sent, live.sent), failed: Math.max(seen.failed, live.failed) }
    for (const [at, stage] of (plan.stages ?? []).entries()) {
      if (at < seen.ended || live.elapsed_s < stage.from) continue
      if (at >= seen.begun) {
        seen = { ...seen, begun: at + 1, from: totals }
        events.push({ type: "stage_started", stage: at + 1, id: stage.id, rate: stage.rate })
      }
      if (live.elapsed_s < stage.from + stage.seconds) continue
      events.push({
        type: "stage_finished",
        stage: at + 1,
        id: stage.id,
        sent: totals.sent - seen.from.sent,
        failed: totals.failed - seen.from.failed,
      })
      seen = { ...seen, ended: at + 1, from: totals }
    }
    seen = { ...seen, elapsed: Math.max(seen.elapsed, live.elapsed_s), ...totals }
  }
  // A search chooses its stages as it goes: the service names one when it is over.
  if (plan.stages === undefined)
    for (const stage of (state.stages ?? []).slice(seen.ended)) {
      const place = { stage: seen.ended + 1, id: stage.id }
      events.push(
        { type: "stage_started", ...place, rate: stage.rps },
        {
          type: "stage_finished",
          ...place,
          sent: stage.requests,
          failed: stage.failed,
          p95_ms: stage.p95_ms,
          ...(stage.verdict === undefined ? {} : { slo: stage.verdict }),
        },
      )
      seen = { ...seen, begun: place.stage, ended: place.stage }
    }
  if (state.status === "stopping" && !seen.stopping) {
    seen = { ...seen, stopping: true }
    events.push({ type: "run_stopping", reason: "stopping" })
  }
  return { seen, events }
}

/** The end of the run: the rest of the requests, the stages still open and the conditions the target did not hold. */
export function lastEventsOf(
  plan: LivePlan,
  before: Seen,
  summary: Pick<Summary, "requests" | "failed_rate" | "duration_s" | "stages"> | undefined,
  verdict: Pick<VerdictFile, "conditions"> | undefined,
): NewEvent[] {
  const events: NewEvent[] = []
  if (summary !== undefined) {
    const failed = Math.round(summary.requests * summary.failed_rate)
    if (summary.requests > before.sent)
      events.push({
        type: "progress",
        from_s: before.elapsed,
        seconds: Math.max(0, summary.duration_s - before.elapsed),
        sent: summary.requests - before.sent,
        failed: Math.max(0, failed - before.failed),
        in_flight: 0,
      })
    for (const [at, stage] of (summary.stages ?? []).entries()) {
      if (at < before.ended) continue
      if (at >= before.begun)
        events.push({ type: "stage_started", stage: at + 1, id: stage.id, rate: stage.target_rps })
      const outcome = verdict?.conditions.filter((row) => row.stage === stage.id && row.level === "fail")
      events.push({
        type: "stage_finished",
        stage: at + 1,
        id: stage.id,
        sent: stage.requests,
        failed: Math.round(stage.requests * stage.failed_rate),
        p50_ms: stage.latency_ms.med,
        p95_ms: stage.latency_ms.p95,
        p99_ms: stage.latency_ms.p99,
        ...(outcome === undefined || outcome.length === 0
          ? {}
          : { slo: outcome.find((row) => row.outcome !== "pass")?.outcome ?? "pass" }),
      })
    }
  }
  for (const row of verdict?.conditions ?? [])
    if (row.outcome === "fail" && row.level === "fail")
      events.push({ type: "slo_breached", message: `${row.stage}: ${row.name}: ${limitText(row)}`, condition: row })
  return events
}

/** Takes one line; false means the reader is gone. */
export type Sink = Readonly<{ write: (line: string) => Promise<boolean>; close?: () => void }>

const encodeLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** The stream of one run: numbers the lines as they leave, so a dropped one leaves no gap. */
export function eventStream(sink: Sink, now: () => Date = () => new Date()) {
  type Waiting = { event: NewEvent; at: string; run_id: string | undefined }
  const queue: Waiting[] = []
  let runId: string | undefined
  let seq = 0
  let dropped = 0
  let open = true
  let draining: Promise<void> | undefined
  let plan: LivePlan = {}
  let seen = NOTHING_SEEN

  const drain = async () => {
    while (open && queue.length > 0) {
      const { event, at, run_id } = queue.shift()!
      const { type, ...fields } = event
      const line = {
        type,
        seq: seq++,
        at,
        ...(run_id === undefined ? {} : { run_id }),
        ...fields,
        ...(type === "run_finished" ? { dropped_progress: dropped } : {}),
      }
      open = await sink.write(`${encodeLine(line)}\n`)
    }
    draining = undefined
  }
  const emit = (event: NewEvent) => {
    if (!open) return
    if (queue.length >= QUEUE_MAX) {
      const at = event.type === "progress" ? -1 : queue.findIndex((waiting) => waiting.event.type === "progress")
      if (event.type === "progress" || at !== -1) dropped += 1
      if (event.type === "progress") return
      if (at !== -1) queue.splice(at, 1)
    }
    queue.push({ event, at: now().toISOString(), run_id: runId })
    draining ??= drain()
  }
  emit({ type: "stream", schema: EVENTS_SCHEMA })
  return {
    emit,
    follow: (next: LivePlan) => {
      plan = next
    },
    accepted: (id: string, event: Extract<NewEvent, { type: "accepted" }>) => {
      if (runId !== undefined) return
      runId = id
      emit(event)
    },
    update: (state: LiveInput) => {
      const step = eventsOf(plan, seen, state)
      seen = step.seen
      for (const event of step.events) emit(event)
    },
    finish: async (
      result: Readonly<Record<string, unknown>>,
      summary: Parameters<typeof lastEventsOf>[2],
      verdict: Parameters<typeof lastEventsOf>[3],
    ) => {
      for (const event of lastEventsOf(plan, seen, summary, verdict)) emit(event)
      emit({ type: "run_finished", result, dropped_progress: 0 })
      const waited = Bun.sleep(FLUSH_MS)
      await Promise.race([draining, waited])
      open = false
      sink.close?.()
    },
  }
}
export type EventStream = ReturnType<typeof eventStream>

export const stdoutSink = (): Sink => {
  let gone = false
  process.stdout.once("error", () => {
    gone = true
  })
  return {
    write: (line) => {
      const taken = Promise.withResolvers<boolean>()
      const lost = () => taken.resolve(false)
      process.stdout.once("error", lost)
      process.stdout.write(line, (error) => {
        process.stdout.off("error", lost)
        taken.resolve(!gone && (error === undefined || error === null))
      })
      return taken.promise
    },
  }
}

/** A new file; an existing one is replaced only with `force`. */
export function fileSink(path: string, force: boolean): Result.Result<Sink, string> {
  let file: number
  try {
    file = openSync(path, force ? "w" : "wx")
  } catch (error) {
    return Result.fail(
      (error as NodeJS.ErrnoException).code === "EEXIST"
        ? `--events ${path}: the file exists; --force replaces it`
        : `--events ${path}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return Result.succeed({
    write: async (line) => {
      try {
        writeSync(file, line)
        return true
      } catch (error) {
        console.error(`  warning: ${path} is incomplete: ${error instanceof Error ? error.message : String(error)}`)
        return false
      }
    },
    close: () => closeSync(file),
  })
}
