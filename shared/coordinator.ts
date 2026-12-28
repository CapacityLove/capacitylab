// Чистые функции координатора multi-part прогона: склейка секундных бакетов и live-точек.
import { addHistograms, histogramQuantile, histogramTotal, type Histogram } from "./analysis/histogram"
import type { PartSecondBucket } from "./bucket"

export type MergedBucket = {
  readonly stageId: string
  readonly k: number
  readonly sent: number
  readonly failed: number
  readonly inFlightAvg: number
  readonly latencyHist?: Histogram
  /** Провалы медиаучастников за секунду по причине. */
  readonly mediaFailed: Readonly<Record<string, number>>
  readonly ops: ReadonlyArray<{
    readonly i: number
    readonly operation?: string
    readonly sent: number
    readonly failed: number
    readonly reasons?: Readonly<Record<string, number>>
  }>
}

export function mergeSecondBuckets(buckets: ReadonlyArray<PartSecondBucket>): MergedBucket {
  const first = buckets[0]!
  const hists = buckets.map((bucket) => bucket.latency_hist).filter((hist): hist is Histogram => hist !== undefined)
  const mergedHist = hists.length > 0 ? addHistograms(hists) : undefined
  const ops = new Map<
    number,
    { i: number; operation?: string; sent: number; failed: number; reasons: Record<string, number> }
  >()
  for (const bucket of buckets) {
    for (const op of bucket.ops ?? []) {
      const row = ops.get(op.i) ?? {
        i: op.i,
        ...(op.operation === undefined ? {} : { operation: op.operation }),
        sent: 0,
        failed: 0,
        reasons: {},
      }
      row.sent += op.sent
      row.failed += op.failed
      for (const [reason, n] of Object.entries(op.reasons ?? {})) row.reasons[reason] = (row.reasons[reason] ?? 0) + n
      ops.set(op.i, row)
    }
  }
  const mediaFailed: Record<string, number> = {}
  for (const bucket of buckets)
    for (const [reason, n] of Object.entries(bucket.media_failed ?? {}))
      mediaFailed[reason] = (mediaFailed[reason] ?? 0) + n
  return {
    stageId: first.stage_id,
    mediaFailed,
    k: first.k,
    sent: buckets.reduce((n, bucket) => n + bucket.sent, 0),
    failed: buckets.reduce((n, bucket) => n + bucket.failed, 0),
    inFlightAvg: buckets.reduce((n, bucket) => n + (bucket.in_flight_avg ?? 0), 0),
    ...(mergedHist === undefined || histogramTotal(mergedHist) === 0 ? {} : { latencyHist: mergedHist }),
    ops: [...ops.values()]
      .sort((a, b) => a.i - b.i)
      .map((row) => ({
        i: row.i,
        ...(row.operation === undefined ? {} : { operation: row.operation }),
        sent: row.sent,
        failed: row.failed,
        ...(Object.keys(row.reasons).length === 0 ? {} : { reasons: row.reasons }),
      })),
  }
}

export type LivePoint = {
  readonly t_s: number
  readonly seconds: number
  readonly sent: number
  readonly failed: number
  readonly p99_ms: number
  readonly in_flight_avg?: number
  readonly latency_hist?: Histogram
}

/** Слить две соседние live-точки: счётчики и гистограммы складываются, p99 — из суммы. */
export function mergeLivePoints(a: LivePoint, b: LivePoint): LivePoint {
  const merged =
    a.latency_hist !== undefined && b.latency_hist !== undefined
      ? addHistograms([a.latency_hist, b.latency_hist])
      : undefined
  const usable = merged !== undefined && histogramTotal(merged) > 0 ? merged : undefined
  const sent = a.sent + b.sent
  const seconds = a.seconds + b.seconds
  const p99 =
    usable === undefined
      ? Math.max(a.p99_ms, b.p99_ms)
      : (histogramQuantile(usable, 0.99) ?? Math.max(a.p99_ms, b.p99_ms))
  const inFlightAvg =
    a.in_flight_avg === undefined || b.in_flight_avg === undefined
      ? (a.in_flight_avg ?? b.in_flight_avg)
      : (a.in_flight_avg * a.seconds + b.in_flight_avg * b.seconds) / seconds
  return {
    t_s: a.t_s,
    seconds,
    sent,
    failed: a.failed + b.failed,
    p99_ms: p99,
    ...(inFlightAvg === undefined ? {} : { in_flight_avg: inFlightAvg }),
    ...(usable === undefined ? {} : { latency_hist: usable }),
  }
}

export function compactLivePoints(points: ReadonlyArray<LivePoint>, limit = 300): LivePoint[] {
  let current = [...points]
  while (current.length > limit) {
    const next: LivePoint[] = []
    for (let i = 0; i < current.length; i += 2) {
      const a = current[i]!
      const b = current[i + 1]
      next.push(b === undefined ? a : mergeLivePoints(a, b))
    }
    current = next
  }
  return current
}
